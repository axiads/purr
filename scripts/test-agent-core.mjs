#!/usr/bin/env node
/**
 * Unit tests for the row 48 (agent-core) modules that are pure or spawn only
 * Node children: the context-window readers (part 2), the prose-aware reply
 * parse and the turn decision (part 5), the background-process registry (part
 * 6), the changed-files summary (part 9a) and the unified plan + tool union
 * (parts 1 and 8). Same style as test-guards.mjs: direct .ts imports through
 * the Node resolve hook, a positive control for every guard.
 *
 * Run: node scripts/test-agent-core.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* lasă eroarea originală să propagate */
        }
      }
      throw e
    }
  },
})

const {
  FALLBACK_CONTEXT_WINDOW, readContextWindow, readVisionInput,
} = await import('../src/main/domains/providers/internal/contextWindow.ts')
const { parseAgentReplyWithProse, extractAllJsonObjects, diagnoseAgentReply, diagnoseNativeToolCall, correctiveMessageFor } = await import('../src/main/lib/jsonRepair.ts')
const { createRunEvents, recordRunEvent, ensureRunEvents } = await import('../src/main/domains/agent-runtime/internal/runEvents.ts')
const {
  createTurnState, feedTurnChunk, decideTurn, cutMessage, cutOffMessage,
} = await import('../src/main/domains/agent-runtime/internal/turn.ts')
const {
  ProcessRegistry, MAX_PROCESSES_PER_SESSION, LOG_MAX_LINES,
  findLoopbackUrl, isLoopbackUrl,
} = await import('../src/main/domains/agent-runtime/internal/processes.ts')
const {
  RunCheckpoint, lineDiffCounts, unifiedDiffText, diffRunFile,
} = await import('../src/main/domains/safety/internal/checkpoints.ts')
const { initialPlanUnified } = await import('../src/main/domains/agent-runtime/internal/plan.ts')
const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Polls until fn() returns true or the timeout passes; returns the last value. */
async function pollUntil(fn, timeoutMs = 5000, stepMs = 50) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeoutMs) {
    last = await fn()
    if (last === true) return true
    await sleep(stepMs)
  }
  return last
}

const TOOLS = ['list_files', 'read_file', 'write_file', 'edit_file', 'run_shell', 'remember_fact']

/* ---------------- part 2: the context-window readers ---------------- */

await check('C48-2a: readContextWindow follows the row order: context_length, meta.n_ctx, max_model_len, /props n_ctx', async () => {
  assert.equal(readContextWindow({ context_length: 16384 }, undefined), 16384)
  assert.equal(readContextWindow({ meta: { n_ctx: 8192 } }, undefined), 8192)
  assert.equal(readContextWindow({ max_model_len: 32768 }, undefined), 32768)
  assert.equal(readContextWindow(undefined, { default_generation_settings: { n_ctx: 4096 } }), 4096)
  // the order: an entry field always wins over /props
  assert.equal(readContextWindow({ context_length: 16384 }, { default_generation_settings: { n_ctx: 4096 } }), 16384)
  assert.equal(readContextWindow({ meta: { n_ctx: 8192 } }, { default_generation_settings: { n_ctx: 4096 } }), 8192)
  assert.equal(readContextWindow({ max_model_len: 32768 }, { default_generation_settings: { n_ctx: 4096 } }), 32768)
  // positive control: the same search fails on an entry that reports nothing
  assert.equal(readContextWindow({ id: 'x' }, { default_generation_settings: null }), undefined)
})

await check('C48-2b: readContextWindow accepts digits-only strings, rejects zero/negative/junk, rounds floats', async () => {
  assert.equal(readContextWindow({ context_length: '16384' }, undefined), 16384)
  assert.equal(readContextWindow({ context_length: ' 4096 ' }, undefined), 4096)
  assert.equal(readContextWindow({ context_length: 12.6 }, undefined), 13)
  assert.equal(readContextWindow({ context_length: 0 }, undefined), undefined)
  assert.equal(readContextWindow({ context_length: -5 }, undefined), undefined)
  assert.equal(readContextWindow({ context_length: 'abc' }, undefined), undefined)
  assert.equal(readContextWindow({ context_length: '' }, undefined), undefined)
  assert.equal(readContextWindow(undefined, undefined), undefined)
})

await check('C48-2c: the fallback constant is the row 8192; readVisionInput reads architecture.input_modalities', async () => {
  assert.equal(FALLBACK_CONTEXT_WINDOW, 8192)
  assert.equal(readVisionInput({ architecture: { input_modalities: ['text', 'image'] } }), true)
  assert.equal(readVisionInput({ architecture: { input_modalities: ['IMAGE'] } }), true)
  assert.equal(readVisionInput({ architecture: { input_modalities: ['text'] } }), false)
  assert.equal(readVisionInput({ architecture: null }), false)
  assert.equal(readVisionInput(undefined), false)
  // positive control: the same search finds the field in an entry that has it
  assert.equal(readVisionInput({ architecture: { input_modalities: ['image'] } }), true)
})

/* ---------------- part 5: prose-aware parse + the turn decision ---------------- */

await check('C48-5a: parseAgentReplyWithProse accepts a reply with no JSON object at all as prose', async () => {
  const p = parseAgentReplyWithProse('Sure! The answer is 42.', TOOLS)
  assert.equal(p.kind, 'prose')
  assert.equal(p.text, 'Sure! The answer is 42.')
  // the text is trimmed, never the raw whitespace
  const padded = parseAgentReplyWithProse('\n\n  hello there  \n\n', TOOLS)
  assert.equal(padded.kind, 'prose')
  assert.equal(padded.text, 'hello there')
})

await check('audit P0-1: diagnoseAgentReply names the failure so the repair retry can fix it', async () => {
  assert.match(diagnoseAgentReply('{"tool": "no_such_tool", "args": {}}', TOOLS), /no_such_tool.*not available/)
  assert.match(diagnoseAgentReply('{"tool": "read_file", "args": "a.ts"}', TOOLS), /"args" must be a JSON object/)
  assert.match(diagnoseAgentReply('{"answer": "   "}', TOOLS), /"answer" field was empty/)
  assert.match(diagnoseAgentReply('{"tool": "read_file", "args":', TOOLS), /incomplete or unbalanced/)
  assert.match(diagnoseAgentReply('{"tool": "read_file", "args": {,}}', TOOLS), /not valid JSON/)
  assert.equal(diagnoseAgentReply('{"tool": "read_file", "args": {}}', TOOLS), null)
  assert.equal(diagnoseAgentReply('A plain answer, no JSON.', TOOLS), null)
  assert.match(diagnoseAgentReply('', TOOLS), /empty/)
  assert.match(correctiveMessageFor('the tool "x" is not available'), /Why the previous reply was rejected: the tool "x" is not available/)
})

await check('audit P0-1: diagnoseNativeToolCall names unknown tools and bad native arguments', async () => {
  assert.match(diagnoseNativeToolCall({ name: 'nope', arguments: '{}' }, TOOLS), /nope.*not available/)
  assert.match(diagnoseNativeToolCall({ name: 'read_file', arguments: '{bad' }, TOOLS), /not valid JSON/)
  assert.match(diagnoseNativeToolCall({ name: 'read_file', arguments: '[1]' }, TOOLS), /not a JSON object/)
  assert.equal(diagnoseNativeToolCall({ name: 'read_file', arguments: '{"path": "a.ts"}' }, TOOLS), null)
  assert.equal(diagnoseNativeToolCall({ name: 'read_file', arguments: '' }, TOOLS), null)
})

await check('audit P2-11: runEvents counters start at zero, record amounts, and attach to stats once', async () => {
  const events = createRunEvents()
  assert.deepEqual(events, { repairRetries: 0, cutRetries: 0, cuts: 0, verificationNudges: 0, compactions: 0, guardRefusals: 0 })
  recordRunEvent(events, 'compactions', 3)
  recordRunEvent(events, 'guardRefusals')
  assert.equal(events.compactions, 3)
  assert.equal(events.guardRefusals, 1)
  const stats = {}
  assert.equal(ensureRunEvents(stats), ensureRunEvents(stats))
  assert.equal(stats.runEvents.repairRetries, 0)
})

await check('C48-5b: an empty text and a broken tool attempt stay broken (the repair retry fires)', async () => {
  assert.equal(parseAgentReplyWithProse('', TOOLS).kind, 'broken')
  assert.equal(parseAgentReplyWithProse('   ', TOOLS).kind, 'broken')
  // an object starting like a tool call but never completing: broken
  assert.equal(parseAgentReplyWithProse('{"tool": "list_files", "args":', TOOLS).kind, 'broken')
  // a tool name outside the allowed list: broken, not prose
  assert.equal(parseAgentReplyWithProse('{"tool": "no_such_tool", "args": {}}', TOOLS).kind, 'broken')
  // positive control: the attempt marker search finds the marker in a string
  assert.match('{"tool": "x"', /\{\s*"(tool|answer)"\s*:/)
})

await check('C013-dsml: DeepSeek DSML and XML invoke tool calls are read as calls, never shown as the answer', async () => {
  const B = '\uFF5C'
  // the exact reply seen live on Windows (DeepSeek, 2026-12-16)
  const dsml = `<${B}DSML${B}function_calls>\n<${B}DSML${B}invoke name="list_files">\n<${B}DSML${B}parameter name="args" string="false">{"dir": ".", "depth": 2}</${B}DSML${B}parameter>\n</${B}DSML${B}invoke>\n</${B}DSML${B}function_calls>`
  const r = parseAgentReplyWithProse(dsml, TOOLS)
  assert.equal(r.kind, 'reply')
  assert.equal(r.reply.kind, 'tool')
  assert.equal(r.reply.name, 'list_files')
  assert.deepEqual(r.reply.args, { dir: '.', depth: 2 })
  // ASCII bars and per-parameter values, string="true" kept verbatim
  const ascii = '<|DSML|invoke name="read_file"><|DSML|parameter name="path" string="true">src/a.ts</|DSML|parameter><|DSML|parameter name="maxLines" string="false">40</|DSML|parameter></|DSML|invoke>'
  const a = parseAgentReplyWithProse(ascii, TOOLS)
  assert.equal(a.kind, 'reply')
  assert.deepEqual(a.reply.args, { path: 'src/a.ts', maxLines: 40 })
  // plain XML invoke (Anthropic style)
  const x = parseAgentReplyWithProse('<function_calls><invoke name="list_files"><parameter name="dir">.</parameter></invoke></function_calls>', TOOLS)
  assert.equal(x.kind, 'reply')
  assert.deepEqual(x.reply.args, { dir: '.' })
  // a tool outside the allowed list stays broken (repair retry), never prose
  assert.equal(parseAgentReplyWithProse(`<${B}DSML${B}invoke name="no_such_tool"></${B}DSML${B}invoke>`, TOOLS).kind, 'broken')
  // the second live reply: doubled bars, the parameter never closed, a JSON
  // value with escaped newlines
  const open = `<${B}${B}DSML${B}${B}invoke name="write_file">\n<${B}${B}DSML${B}${B}parameter name="args" string="false">{"path": "names.md", "content": "# 10 names\\n\\n1. Ion Popescu\\n"}</${B}${B}DSML${B}${B}invoke>\n</${B}${B}DSML${B}${B}function_calls>`
  const o = parseAgentReplyWithProse(open, TOOLS)
  assert.equal(o.kind, 'reply')
  assert.equal(o.reply.name, 'write_file')
  assert.deepEqual(o.reply.args, { path: 'names.md', content: '# 10 names\n\n1. Ion Popescu\n' })
  // positive control: ordinary prose is still prose
  assert.equal(parseAgentReplyWithProse('Here is your PowerShell script.', TOOLS).kind, 'prose')
})

await check('C48-5c: text before/after the object and two objects: the first complete tool object wins', async () => {
  const around = parseAgentReplyWithProse('Here you go: {"tool": "list_files", "args": {"path": "."}} hope that helps', TOOLS)
  assert.equal(around.kind, 'reply')
  assert.equal(around.reply.kind === 'tool' && around.reply.name === 'list_files', true)
  const two = parseAgentReplyWithProse('{"answer": "one"}{"answer": "two"}', TOOLS)
  assert.equal(two.kind, 'reply')
  assert.equal(two.reply.kind === 'answer' && two.reply.text === 'one', true)
  // a fenced valid object still parses (the fence-stripped candidate)
  const fenced = parseAgentReplyWithProse('```json\n{"answer": "hi"}\n```', TOOLS)
  assert.equal(fenced.kind, 'reply')
  assert.equal(fenced.reply.text, 'hi')
  // positive control: extractAllJsonObjects finds both objects in the two-object text
  assert.equal(extractAllJsonObjects('{"answer": "one"}{"answer": "two"}').length, 2)
})

await check('C48-5d: decideTurn - prose ending stop is the answer; length is the cut; a write cut is cut_write', async () => {
  const prose = createTurnState()
  feedTurnChunk(prose, { requestId: 'r1', done: false, content: 'the answer in plain words' })
  feedTurnChunk(prose, { requestId: 'r1', done: false, finishReason: 'stop' })
  const pd = decideTurn(prose, TOOLS)
  assert.equal(pd.kind, 'reply')
  assert.equal(pd.reply.kind === 'answer' && pd.reply.text === 'the answer in plain words', true)

  // G18 stays: a turn ending 'length' without a complete reply is the cut
  const cut = createTurnState()
  feedTurnChunk(cut, { requestId: 'r2', done: false, content: 'partial answer without json' })
  feedTurnChunk(cut, { requestId: 'r2', done: false, finishReason: 'length' })
  const cd = decideTurn(cut, TOOLS, { evalCount: 8192, reasoningTokens: 300 })
  assert.equal(cd.kind, 'cut')
  assert.match(cd.message, /cut by the token limit \(8192 tokens, 300 of them reasoning\)/)

  // row 48 part 5: the same cut inside a write_file attempt is cut_write
  const cutWrite = createTurnState()
  feedTurnChunk(cutWrite, { requestId: 'r3', done: false, content: '{"tool": "write_file", "args": {"path": "big.ts", "content": "xxxx' })
  feedTurnChunk(cutWrite, { requestId: 'r3', done: false, finishReason: 'length' })
  const cwd2 = decideTurn(cutWrite, TOOLS, { evalCount: 4096 })
  assert.equal(cwd2.kind, 'cut_write')
  assert.match(cwd2.message, /cut off at 4096 tokens while writing a file/)
  assert.match(cwd2.message, /Retry with smaller edits \(edit_file in chunks\), or raise "Agent turn tokens"/)

  // a valid reply ending 'length' is still the reply
  const late = createTurnState()
  feedTurnChunk(late, { requestId: 'r4', done: false, content: '{"answer": "done"}' })
  feedTurnChunk(late, { requestId: 'r4', done: false, finishReason: 'length' })
  assert.equal(decideTurn(late, TOOLS).kind, 'reply')

  // an edit_file attempt cut at 'length' is cut_write too
  const cutEdit = createTurnState()
  feedTurnChunk(cutEdit, { requestId: 'r5', done: false, content: '{"tool": "edit_file", "args": {"path": "a.ts", "oldText": "x' })
  feedTurnChunk(cutEdit, { requestId: 'r5', done: false, finishReason: 'length' })
  assert.equal(decideTurn(cutEdit, TOOLS).kind, 'cut_write')

  // a broken attempt ending 'stop' stays invalid (the corrective retry)
  const broken = createTurnState()
  feedTurnChunk(broken, { requestId: 'r6', done: false, content: '{"tool": "list_files", "args":' })
  feedTurnChunk(broken, { requestId: 'r6', done: false, finishReason: 'stop' })
  assert.equal(decideTurn(broken, TOOLS).kind, 'invalid')
})

await check('C48-5g: a native write_file / edit_file cut at length is cut_write; the name decides, not the content', async () => {
  const nativeCut = (name, args, tokens = {}, finishReason = 'length') => {
    const st = createTurnState()
    feedTurnChunk(st, { requestId: 'r', done: false, toolCalls: [{ name, arguments: args }] })
    feedTurnChunk(st, { requestId: 'r', done: false, finishReason })
    return decideTurn(st, TOOLS, tokens)
  }
  // B1: the truncated native arguments never reach state.text, so the NAME of
  // the native call is what marks the cut a write cut; before the fix this
  // returned the plain 'cut' and the cut_write retry never fired
  const w = nativeCut('write_file', '{"path": "big.ts", "content": "xxxx', { evalCount: 4096 })
  assert.equal(w.kind, 'cut_write')
  assert.match(w.message, /cut off at 4096 tokens while writing a file/)
  assert.equal(nativeCut('edit_file', '{"path": "a.ts", "oldText": "x').kind, 'cut_write')
  // positive controls: a non-write native call cut at length is the plain cut
  assert.equal(nativeCut('read_file', '{"path": "a.ts').kind, 'cut')
  assert.equal(nativeCut('list_files', '{"depth": ').kind, 'cut')
  // a native write call whose arguments parse is the reply, never a cut
  assert.equal(nativeCut('write_file', '{"path": "big.ts", "content": "full"}', {}, 'stop').kind, 'reply')
})

await check('C48-5e: cutOffMessage names the tokens only when reported; cutMessage keeps its shape', async () => {
  assert.match(cutOffMessage({}), /^The reply was cut off while writing a file\. /)
  assert.match(cutOffMessage({ evalCount: 2048 }), /^The reply was cut off at 2048 tokens while writing a file\. /)
  assert.match(cutMessage({}), /^The answer was cut by the token limit\. /)
})

/* ---------------- part 6: the background-process registry ---------------- */

await check('C48-6a: findLoopbackUrl and isLoopbackUrl are loopback-only and pure', async () => {
  assert.equal(findLoopbackUrl('Local:   http://localhost:5173/'), 'http://localhost:5173/')
  assert.equal(findLoopbackUrl('up at http://127.0.0.1:3000/app ready'), 'http://127.0.0.1:3000/app')
  assert.equal(findLoopbackUrl('nothing here'), null)
  assert.equal(findLoopbackUrl('see https://example.com/x'), null)
  assert.equal(isLoopbackUrl('http://localhost:5173/'), true)
  assert.equal(isLoopbackUrl('http://127.0.0.1:3000'), true)
  assert.equal(isLoopbackUrl('http://[::1]:8080/x'), true)
  assert.equal(isLoopbackUrl('https://localhost'), true)
  assert.equal(isLoopbackUrl('http://example.com:3000'), false)
  assert.equal(isLoopbackUrl('file:///tmp/x'), false)
  assert.equal(isLoopbackUrl('not a url'), false)
  assert.equal(isLoopbackUrl(null), false)
  // positive control: the same regex finds a URL in a string that has one
  assert.match('Local: http://localhost:4321/', /https?:\/\/(?:localhost|127\.0\.0\.1)/)
})

const procTmp = mkdtempSync(join(tmpdir(), 'purr-agent-core-proc-'))
const registry = new ProcessRegistry()

/** Starts a node child that prints the given lines and keeps running. */
function startSleeper(sessionId, outLines, cwdRel) {
  const script = `console.log(${JSON.stringify(outLines.join('\n'))}); setInterval(function(){}, 1000);`
  return registry.start({
    sessionId,
    command: `"${process.execPath}" -e ${JSON.stringify(script)}`,
    workFolder: procTmp,
    cwdRel,
  })
}

await check('C48-6b: start returns the id at once, the log fills in, the loopback URL is found', async () => {
  const entry = startSleeper('s-url', ['Local:   http://localhost:4321/', 'ready'])
  assert.match(entry.id, /^proc-\d+$/)
  assert.equal(entry.exited, false)
  await pollUntil(() => entry.lines.some((l) => l.includes('http://localhost:4321/')))
  assert.ok(entry.url === 'http://localhost:4321/', `url was ${entry.url}`)
  assert.ok(entry.lines.includes('ready'))
  assert.ok(entry.lines.includes('Local:   http://localhost:4321/'))
  // the view carries the serializable fields, never the ChildProcess
  const t = registry.tail(entry.id)
  assert.equal(t.id, entry.id)
  registry.stop(entry.id)
  await pollUntil(() => entry.exited === true)
})

await check('C48-6c: an unknown id is refused by tail; stop of an unknown id is false', async () => {
  let threw = false
  try {
    registry.tail('proc-999999')
  } catch {
    threw = true
  }
  assert.equal(threw, true, 'tail accepted an unknown id')
  assert.equal(registry.stop('proc-999999'), false)
})

await check('C48-6d: the per-session cap is 5; the 6th start is refused naming the cap', async () => {
  const entries = []
  for (let i = 0; i < MAX_PROCESSES_PER_SESSION; i++) entries.push(startSleeper('s-cap', [`cap ${i}`]))
  let message = ''
  try {
    startSleeper('s-cap', ['one too many'])
  } catch (e) {
    message = e.message
  }
  assert.match(message, /already holds 5 processes; stop one first \(stop_process\)/)
  for (const e of entries) registry.stop(e.id)
  await pollUntil(() => entries.every((e) => e.exited === true))
})

await check('C48-6e: a cwd outside the work folder and a .purr argv entry are refused', async () => {
  let cwdMsg = ''
  try {
    registry.start({ sessionId: 's-cwd', command: `"${process.execPath}" -e "1"`, workFolder: procTmp, cwdRel: '../outside' })
  } catch (e) {
    cwdMsg = e.message
  }
  assert.match(cwdMsg, /cwd is outside the work folder/)
  let purrMsg = ''
  try {
    registry.start({ sessionId: 's-purr', command: `${process.execPath} .purr/undo/run-x/manifest.json`, workFolder: procTmp })
  } catch (e) {
    purrMsg = e.message
  }
  assert.ok(purrMsg.length > 0, 'the .purr argv passed')
  // a subfolder inside the work folder is fine
  mkdirSync(join(procTmp, 'sub'), { recursive: true })
  const ok = startSleeper('s-sub', ['sub ok'], 'sub')
  await pollUntil(() => ok.lines.includes('sub ok'))
  assert.equal(ok.cwd, join(procTmp, 'sub'))
  registry.stop(ok.id)
  await pollUntil(() => ok.exited === true)
})

await check('C48-6f: stopSession kills every process of the session and forgets it', async () => {
  const a = startSleeper('s-del', ['a'])
  const b = startSleeper('s-del', ['b'])
  await pollUntil(() => a.lines.includes('a') && b.lines.includes('b'))
  registry.stopSession('s-del')
  await pollUntil(() => a.exited === true && b.exited === true)
  assert.equal(registry.list('s-del').length, 0)
  // a new session can start again after the old one was deleted
  const c = startSleeper('s-del2', ['c'])
  await pollUntil(() => c.lines.includes('c'))
  registry.stop(c.id)
  await pollUntil(() => c.exited === true)
})

await check('C48-6g: the log ring drops the oldest lines past LOG_MAX_LINES', async () => {
  const many = Array.from({ length: LOG_MAX_LINES + 60 }, (_, i) => `line ${i}`)
  const entry = startSleeper('s-log', many)
  await pollUntil(() => entry.lines.includes(`line ${LOG_MAX_LINES + 59}`))
  assert.ok(entry.lines.length <= LOG_MAX_LINES, `ring holds ${entry.lines.length} lines`)
  assert.ok(!entry.lines.includes('line 0'), 'the oldest line survived the cap')
  assert.ok(entry.lines.includes(`line ${many.length - LOG_MAX_LINES}`), 'the ring lost too much')
  registry.stop(entry.id)
  await pollUntil(() => entry.exited === true)
  registry.stopAll()
})

/* ---------------- part 9a: the changed-files summary ---------------- */

await check('C48-9a: lineDiffCounts trims the common prefix and suffix, then matches the middles', async () => {
  assert.deepEqual(lineDiffCounts('a\nb\nc', 'a\nb\nc'), { added: 0, removed: 0 })
  assert.deepEqual(lineDiffCounts('a\nb\nc', 'a\nb\nc\nd'), { added: 1, removed: 0 })
  assert.deepEqual(lineDiffCounts('a\nb\nc', 'a\nc'), { added: 0, removed: 1 })
  assert.deepEqual(lineDiffCounts('a\nb\nc', 'a\nx\nc'), { added: 1, removed: 1 })
  assert.deepEqual(lineDiffCounts('', 'new file\n'), { added: 1, removed: 0 })
  assert.deepEqual(lineDiffCounts('old\n', ''), { added: 0, removed: 1 })
  // a line kept in the middle counts for both sides (multiset matching)
  assert.deepEqual(lineDiffCounts('a\nkeep\nb', 'a\nkeep\nx'), { added: 1, removed: 1 })
  // positive control: the same counts fail on a changed pair (the multiset
  // matching is display-grade: a pure reorder counts as equal by design)
  assert.notDeepEqual(lineDiffCounts('a\nb', 'a\nc'), { added: 0, removed: 0 })
})

await check('C48-9b: unifiedDiffText emits the hunk header and the -/+/ lines', async () => {
  const d = unifiedDiffText('a\nb\nc', 'a\nx\nc')
  assert.equal(d, '@@ -2,1 +2,1 @@\n-b\n+x')
  assert.equal(unifiedDiffText('same\nlines', 'same\nlines'), '')
  const created = unifiedDiffText('', 'one\ntwo')
  assert.match(created, /^@@ -1,0 \+1,2 @@\n\+one\n\+two$/)
  // positive control: the hunk header search fails on an empty diff
  assert.ok(!unifiedDiffText('a', 'a').includes('@@'))
})

await check('C48-9c: describeChanges rows from a real checkpoint, diffRunFile reads them back from disk', async () => {
  const wf = mkdtempSync(join(tmpdir(), 'purr-agent-core-ck-'))
  try {
    writeFileSync(join(wf, 'notes.md'), 'l1\nl2\nl3\n', 'utf8')
    writeFileSync(join(wf, 'keep.md'), 'untouched\n', 'utf8')
    const runId = `run-${randomUUID()}`
    const ck = new RunCheckpoint(wf, runId)
    // an edit of notes.md: l2 -> l2x, plus a new line l4
    await ck.beforeWrite(join(wf, 'notes.md'))
    writeFileSync(join(wf, 'notes.md'), 'l1\nl2x\nl3\nl4\n', 'utf8')
    await ck.afterWrite(join(wf, 'notes.md'))
    // a created file
    await ck.beforeWrite(join(wf, 'fresh.txt'))
    writeFileSync(join(wf, 'fresh.txt'), 'brand new\n', 'utf8')
    await ck.afterWrite(join(wf, 'fresh.txt'))
    await ck.commit()
    const rows = await ck.describeChanges()
    assert.equal(rows.length, 2)
    const notes = rows.find((r) => r.path === 'notes.md')
    assert.ok(notes, 'the edited file has no row')
    assert.deepEqual({ added: notes.added, removed: notes.removed }, { added: 2, removed: 1 })
    const fresh = rows.find((r) => r.path === 'fresh.txt')
    assert.ok(fresh && fresh.tag === 'new' && fresh.added === 1 && fresh.removed === 0, JSON.stringify(fresh))
    // the diff text of the edited file, from the checkpoint object...
    const diff = await ck.diffFor('notes.md')
    assert.ok(diff && diff.includes('-l2') && diff.includes('+l2x'), String(diff))
    // ...and the same after a restart: diffRunFile reads the manifest from disk
    const diff2 = await diffRunFile(wf, runId, 'notes.md')
    assert.equal(diff2, diff)
    // an unknown path gives null, never a throw
    assert.equal(await diffRunFile(wf, runId, 'nope.md'), null)
  } finally {
    rmSync(wf, { recursive: true, force: true })
  }
})

await check('C48-9d: the final-answer prompt asks the short plain-words summary, no raw commands unless asked', async () => {
  const p = prompts.systemPrompt({ workFolder: '/tmp/x', attachedFiles: [] })
  assert.ok(p.includes('a short plain-words summary of what changed and why'), 'the summary rule is missing')
  assert.ok(p.includes('Do not paste raw verification commands'), 'the raw-commands rule is missing')
  assert.ok(p.includes('the commands stay visible in the run activity list'), 'the activity-list note is missing')
  // positive control: the same searches find the sentences in a string that holds them
  assert.ok(/a short plain-words summary/.test('give a short plain-words summary of the work'))
  assert.ok(/the commands stay visible in the run activity list/.test('note: the commands stay visible in the run activity list'))
})

/* ---------------- parts 1 and 8: the unified plan and the tool union ---------------- */

await check('C48-1a: initialPlanUnified is the mode-less plan: 4 steps without files, 3 with', async () => {
  const noFiles = initialPlanUnified(false)
  assert.deepEqual(noFiles.map((s) => s.label), ['Inspect the project tree', 'Read the relevant files', 'Apply the change', 'Verify the result'])
  assert.deepEqual(noFiles.map((s) => s.status), ['running', 'pending', 'pending', 'pending'])
  const withFiles = initialPlanUnified(true)
  assert.deepEqual(withFiles.map((s) => s.label), ['Review the attached files', 'Apply the change', 'Verify the result'])
  assert.deepEqual(withFiles.map((s) => s.status), ['running', 'pending', 'pending'])
  // positive control: the ids are unique s1..sN
  assert.deepEqual(noFiles.map((s) => s.id), ['s1', 's2', 's3', 's4'])
})

await check('C48-1b: ALL_TOOLS is the union of 29 tools and the prompt offers every schema', async () => {
  // row 63: the three research helpers joined the union; row 62 added system_info (22 -> 26);
  // row 64 part 2: export_document (27); 2026-12-17: list_facts (28); row 90: search_sessions (29)
  assert.equal(prompts.ALL_TOOLS.length, 29)
  for (const name of ['start_process', 'process_output', 'stop_process', 'system_info', 'read_file', 'search_code', 'write_file', 'run_shell', 'edit_file', 'fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search', 'update_plan', 'use_skill', 'read_skill_file', 'remember_fact', 'forget_fact', 'list_facts', 'search_sessions', 'export_document']) {
    assert.ok(prompts.ALL_TOOLS.includes(name), `ALL_TOOLS lost ${name}`)
  }
  const p = prompts.systemPrompt({ workFolder: '/tmp/x', attachedFiles: [] })
  for (const name of prompts.ALL_TOOLS) {
    assert.ok(p.includes(`{"tool": "${name}"`), `the prompt lost the ${name} schema`)
  }
  // positive control: the schema search fails on a name no tool has
  assert.ok(!p.includes('{"tool": "no_such_tool"'))
})

await check('C48-1c: the one prompt carries no mode wording and names the process + reading rules', async () => {
  const p = prompts.systemPrompt({ workFolder: '/tmp/x', attachedFiles: [] })
  assert.ok(!/switch to (code|chat|docs|files|media) mode/i.test(p), 'the prompt carries a switch-mode hint')
  assert.ok(!p.includes('Code mode is needed'), 'the prompt carries the Code-mode sentence')
  assert.ok(p.includes('start_process for things that keep running'), 'the process note is missing')
  assert.ok(p.includes('Use run_shell for commands that finish'), 'the run_shell note is missing')
  assert.ok(p.includes('reading never needs approval'), 'the reading note is missing')
  assert.ok(p.includes('When you call no tool, your reply IS the final answer'), 'the no-JSON-needed line is missing')
  // positive control: the same searches find the sentences in strings that hold them
  assert.ok(/switch to code mode/i.test('you should switch to code mode now'))
})

rmSync(procTmp, { recursive: true, force: true })

/* ---------------- part 2 (R14): the budget-exhausted message ---------------- */

const { budgetExhaustedMessage } = await import('../src/main/domains/agent-runtime/internal/context.ts')

await check('C48-2d: budgetExhaustedMessage names the cause and the fix for every source shape', async () => {
  const base = { windowTokens: 8192, providerId: 'p1', model: 'qwen4', tokensAfter: 9000, usableTokens: 7168 }
  const fromCfg = budgetExhaustedMessage({ ...base, fromConfig: true, fromServer: false })
  assert.ok(fromCfg.startsWith('Context budget exhausted:'))
  assert.ok(fromCfg.includes('the context window comes from your model config (8192 tokens)'))
  assert.ok(!fromCfg.includes('Set the context window'), 'a config window needs no fix sentence')
  assert.ok(!fromCfg.includes('did not report'))
  const fromSrv = budgetExhaustedMessage({ ...base, fromConfig: false, fromServer: true })
  assert.ok(fromSrv.includes('the server reported a 8192 token context window'))
  assert.ok(!fromSrv.includes('Set the context window'))
  const none = budgetExhaustedMessage({ ...base, fromConfig: false, fromServer: false })
  assert.ok(none.includes('the server did not report a context window for p1/qwen4'))
  assert.ok(none.includes('Set the context window in Settings > Connections > qwen4.'))
  // never only 'start a new session': every shape names the cause before it
  for (const m of [fromCfg, fromSrv, none]) {
    assert.ok(!/^Context budget exhausted: start a new session/.test(m))
    assert.ok(m.includes('the conversation no longer fits'))
  }
  // positive control: the same searches find the sentences in a string that holds them
  assert.ok(/the server did not report a context window/.test('the server did not report a context window for x/y'))
})

await check('C48-2e: the per-endpoint+model cache keeps the last reported window when the server stops reporting it', async () => {
  const { listModels } = await import('../src/main/domains/providers/internal/openaiProvider.ts')
  const { createServer: srv } = await import('node:http')
  let reportWindow = true
  const server = srv((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1', ...(reportWindow ? { context_length: 262144 } : {}) }] }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const first = await listModels(base, 'p1')
    assert.equal(first[0].contextLength, 262144)
    assert.equal(first[0].contextSource, 'server')
    // the server stops reporting the window: the cache (per endpoint+model,
    // refreshed by every listModels - the Connections status probe included)
    // keeps the last known one instead of dropping the run back to 8192
    reportWindow = false
    const second = await listModels(base, 'p1')
    assert.equal(second[0].contextLength, 262144, 'the cache dropped the last known window')
    // positive control: a DIFFERENT endpoint the cache never saw gets no window
    // from it (the cache key is endpoint+model, never the provider id)
    const server2 = srv((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
    await new Promise((r) => server2.listen(0, '127.0.0.1', r))
    try {
      const third = await listModels(`http://127.0.0.1:${server2.address().port}`, 'p2')
      assert.equal(third[0].contextLength, undefined)
    } finally {
      server2.close()
    }
  } finally {
    server.close()
  }
})

await check('C48-2f: resolveParams puts the per-model config window first, the probed length is the fallback', async () => {
  const { resolveParams } = await import('../src/shared/modelConfig.ts')
  // the config override wins over the probed length (row 48 part 2, first in order)
  const overridden = resolveParams({ contextWindow: 32768 }, null, 16384, 'agent')
  assert.equal(overridden.contextWindow, 32768)
  // no config window: the probed length is the fallback
  const probed = resolveParams({}, null, 16384, 'agent')
  assert.equal(probed.contextWindow, 16384)
  // neither: undefined, and the loop falls back to the 8192 constant
  const none = resolveParams(undefined, null, undefined, 'agent')
  assert.equal(none.contextWindow, undefined)
})

/* ---------------- part 3 (R16): the fold after a failed run ---------------- */

const { applyAgentEvent: foldAgentEvent, setConfirmAnswer: setViewConfirmAnswer } = await import('../src/renderer/src/agentView.ts')

const threeSteps = [
  { id: 's1', label: 'One', status: 'running' },
  { id: 's2', label: 'Two', status: 'pending' },
  { id: 's3', label: 'Three', status: 'pending' },
]

await check('C48-3a: a failed run leaves the steps after the failure neutral, the failing step stopped', async () => {
  const r = 'row48-fail'
  let v = foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  v = foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's1', ts: 0 })
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: 10, ok: false, detail: 'boom' })
  // the failing step is stopped (rendered red); the rest are still pending
  assert.equal(v.steps[0].state, 'stopped')
  assert.equal(v.steps[1].state, 'pending')
  // done carrying endedWithError: the remaining steps stay pending, never 'done'
  v = foldAgentEvent(r, { kind: 'done', runId: r, summary: 'run failed', stats: { tokPerSec: 1, evalCount: 2 }, endedWithError: true })
  assert.equal(v.steps[0].state, 'stopped')
  assert.equal(v.steps[1].state, 'pending')
  assert.equal(v.steps[2].state, 'pending')
  assert.ok(v.steps.every((s) => s.state !== 'done'), 'a failed run marked a step done')
  assert.equal(v.endedWithError, true)
  // positive control: a done without the error finalizes the pending steps as done
  const r2 = 'row48-ok'
  foldAgentEvent(r2, { kind: 'plan', runId: r2, steps: threeSteps, source: 'initial' })
  const v2 = foldAgentEvent(r2, { kind: 'done', runId: r2, summary: 'finished', stats: { tokPerSec: 1, evalCount: 2 } })
  assert.equal(v2.steps[1].state, 'done')
})

await check('C48-8a: a recovered tool error marks its activity row failed, the step follows its plan rule', async () => {
  const r = 'row48-toolerr'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  let v = foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: 's1', call: { id: 'c1', name: 'edit_file', args: {} }, ts: 0 })
  assert.equal(v.calls.length, 1)
  assert.equal(v.calls[0].ok, null, 'the fresh row is not decided yet')
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: 10, ok: true, detail: 'edit_file executed', tool: 'edit_file', obs: 'TOOL ERROR: oldText not found in notes.md; the file is left untouched' })
  // the loop keeps ok:true for a recovered error (the run goes on); the ROW
  // still turns failed (red) because its observation is a TOOL ERROR
  assert.equal(v.calls[0].ok, false)
  // positive control: an ok step_end without a TOOL ERROR observation keeps
  // the row ok (the initial-plan step rule is unchanged: ok -> done)
  const r2 = 'row48-toolerr2'
  foldAgentEvent(r2, { kind: 'plan', runId: r2, steps: threeSteps, source: 'initial' })
  foldAgentEvent(r2, { kind: 'tool_call', runId: r2, stepId: 's1', call: { id: 'c1', name: 'read_file', args: {} }, ts: 0 })
  const v2 = foldAgentEvent(r2, { kind: 'step_end', runId: r2, stepId: 's1', ts: 10, ok: true, detail: 'read_file done', tool: 'read_file', obs: 'OBSERVATION from read_file: the content' })
  assert.equal(v2.calls[0].ok, true)
  assert.equal(v2.steps[0].state, 'done')
})

/* ---------------- part 5 (R27): the raw failing reply stays on the card ---------------- */

await check('C48-5f: the fatal error keeps the raw failing reply on the run view', async () => {
  const r = 'row48-raw'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  const v = foldAgentEvent(r, { kind: 'error', runId: r, message: 'not a valid JSON object', fatal: true, raw: '{"tool": "wri' })
  assert.equal(v.rawError, '{"tool": "wri')
  assert.equal(v.status, 'error')
  assert.equal(v.error, 'not a valid JSON object')
  // positive control: an error without raw leaves the field empty
  const r2 = 'row48-raw2'
  foldAgentEvent(r2, { kind: 'plan', runId: r2, steps: threeSteps, source: 'initial' })
  const v2 = foldAgentEvent(r2, { kind: 'error', runId: r2, message: 'x', fatal: true })
  assert.equal(v2.rawError, undefined)
})

/* ---------------- part 7 (R37): the provider request bodies carry the images ---------------- */

const { createServer } = await import('node:http')

/** A tiny capture server: answers the endpoint the provider calls and records
    the last request body, so the test pins the body the provider sends. */
async function withCaptureServer(handler, fn) {
  let captured = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      captured = handler(req, body, res)
      if (!res.writableEnded) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}') }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(base, () => captured)
  } finally {
    server.close()
  }
}

await check('C48-7a: the OpenAI body carries the image as a content part with the data URL', async () => {
  const { streamChat } = await import('../src/main/domains/providers/internal/openaiProvider.ts')
  const result = await withCaptureServer((req, body, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return JSON.parse(body)
    }
    return null
  }, async (base, getCaptured) => {
    const req = {
      requestId: 'r-img-1', providerId: 'p1', model: 'm1',
      messages: [{ role: 'user', content: 'what is this?' }],
      images: ['aGVsbG8='],
    }
    await streamChat(base, req, () => {})
    const payload = getCaptured()
    assert.ok(payload, 'the provider never posted /v1/chat/completions')
    const msg = payload.messages[payload.messages.length - 1]
    assert.equal(msg.role, 'user')
    assert.ok(Array.isArray(msg.content), 'the last user message is not a content-parts array')
    assert.deepEqual(msg.content[0], { type: 'text', text: 'what is this?' })
    assert.deepEqual(msg.content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } })
    // positive control: without images the content stays a plain string
    await streamChat(base, { ...req, requestId: 'r-img-2', images: undefined }, () => {})
    const plain = getCaptured()
    assert.equal(typeof plain.messages[plain.messages.length - 1].content, 'string')
  })
})

await check('C48-7b: the Ollama body carries the images as a base64 array on the user message', async () => {
  const { streamChat } = await import('../src/main/domains/providers/internal/ollamaProvider.ts')
  const result = await withCaptureServer((req, body, res) => {
    if (req.method === 'POST' && req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: false }) + '\n')
      res.write(JSON.stringify({ done: true, done_reason: 'stop', eval_count: 2, eval_duration: 1e9 }) + '\n')
      res.end()
      return JSON.parse(body)
    }
    return null
  }, async (base, getCaptured) => {
    await streamChat(base, {
      requestId: 'r-img-3', providerId: 'p1', model: 'm1',
      messages: [{ role: 'user', content: 'what is this?' }],
      images: ['aGVsbG8='],
    }, () => {})
    const payload = getCaptured()
    assert.ok(payload, 'the provider never posted /api/chat')
    const msg = payload.messages.find((m) => m.role === 'user')
    assert.ok(msg, 'the user message is missing from the body')
    assert.deepEqual(msg.images, ['aGVsbG8='])
    // positive control: without images the message carries no images field
    await streamChat(base, {
      requestId: 'r-img-4', providerId: 'p1', model: 'm1',
      messages: [{ role: 'user', content: 'hello' }],
    }, () => {})
    const plain = getCaptured()
    const plainMsg = plain.messages.find((m) => m.role === 'user')
    assert.equal(plainMsg.images, undefined)
  })
})

/* ---------------- review row 48: the fixes, each with the check that catches it ---------------- */

await check('R48-F2: the cap counts RUNNING processes - five started and stopped leave room for a sixth', async () => {
  const reg = new ProcessRegistry()
  const script = 'setInterval(function(){}, 1000)'
  const start = () => reg.start({ sessionId: 's-recap', command: `"${process.execPath}" -e "${script}"`, workFolder: procTmp })
  const first = []
  for (let i = 0; i < MAX_PROCESSES_PER_SESSION; i++) first.push(start())
  // positive control: with five running, the sixth is refused
  assert.throws(() => start(), /already holds 5 processes/)
  for (const e of first) reg.stop(e.id)
  const deadline = Date.now() + 5000
  while (!first.every((e) => e.exited) && Date.now() < deadline) await sleep(50)
  assert.ok(first.every((e) => e.exited), 'the stopped processes never exited')
  const again = start()
  assert.equal(again.exited, false)
  assert.equal(reg.list('s-recap').length, MAX_PROCESSES_PER_SESSION + 1, 'the stopped entries stay listed for the strip')
  reg.stopAll()
})

await check('R48-F5: the other tool-call shapes are broken attempts (repair retry), not prose answers', async () => {
  const tools = ['write_file', 'read_file']
  for (const t of [
    '{"args": {"path": "a.md", "content": "x"}, "tool": "write_fi',
    '{"name": "write_file", "arguments": {"path": "a.md", "content": "unterminated',
    '<tool_call>\n{"name": "write_file", "arguments": {"path": "a.md"',
    '<function=write_file>\n<parameter=path>a.md',
  ]) {
    assert.equal(parseAgentReplyWithProse(t, tools).kind, 'broken', t)
  }
  // positive controls: prose quoting a package.json is still an answer, and
  // plain prose too
  assert.equal(parseAgentReplyWithProse('Your package.json says {"name": "purr", "version": "0.5.0"} - all good.', tools).kind, 'prose')
  assert.equal(parseAgentReplyWithProse('Done: I changed two files.', tools).kind, 'prose')
})

await check('R48-R1/R3: under the initial plan a turn past the last step folds into it - no tool-named stepper rows, a late failure is red', async () => {
  const r = 'row48-late'
  const four = [
    { id: 's1', label: 'Inspect', status: 'running' }, { id: 's2', label: 'Read', status: 'pending' },
    { id: 's3', label: 'Apply', status: 'pending' }, { id: 's4', label: 'Verify', status: 'pending' },
  ]
  let v = foldAgentEvent(r, { kind: 'plan', runId: r, steps: four, source: 'initial' })
  for (let t = 1; t <= 6; t++) {
    const sid = `s${t}`
    foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: sid, ts: t * 10 })
    foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: sid, call: { id: `c${t}`, name: 'list_files', args: {} }, ts: t * 10 })
    v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: sid, ts: t * 10 + 5, ok: true, detail: 'list_files executed', tool: 'list_files', obs: 'OBSERVATION' })
  }
  assert.equal(v.steps.length, 4, `the stepper grew: ${v.steps.map((s) => s.label).join(',')}`)
  assert.ok(!v.steps.some((s) => s.label === 'list_files'), 'a tool name became a stepper item')
  assert.equal(v.calls.length, 6, 'the calls stay in the activity list')
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's7', ts: 100 })
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's7', ts: 110, ok: false, detail: 'context budget exhausted' })
  v = foldAgentEvent(r, { kind: 'done', runId: r, summary: 'budget', stats: { tokPerSec: 1, evalCount: 2 }, endedWithError: true })
  assert.equal(v.steps[3].state, 'stopped', 'the late failure has no visible red step')
  // positive control: under a MODEL plan an unknown id still creates nothing
  const r2 = 'row48-late-model'
  foldAgentEvent(r2, { kind: 'plan', runId: r2, steps: four, source: 'model' })
  const v2 = foldAgentEvent(r2, { kind: 'step_end', runId: r2, stepId: 's9', ts: 1, ok: true, tool: 'list_files' })
  assert.equal(v2.steps.length, 4)
})

await check('R48-R4: an answered confirm leaves the view with its call outcome and never comes back', async () => {
  const r = 'row48-confirm'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  let v = foldAgentEvent(r, { kind: 'confirm', runId: r, stepId: 's1', call: { id: 'c1', name: 'run_shell', args: {} }, preview: 'Run command' })
  // positive control: an UNANSWERED confirm survives an unrelated event
  v = foldAgentEvent(r, { kind: 'token', runId: r, text: '' })
  assert.ok(v.confirm, 'the pending confirm vanished before any answer')
  setViewConfirmAnswer(r, 'approved')
  assert.ok(v.confirm, 'the answered box must stay until the outcome (Approved - running...)')
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: 5, ok: true, tool: 'run_shell', obs: 'OBSERVATION' })
  assert.equal(v.confirm, null)
  v = foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: 's2', call: { id: 'c2', name: 'read_file', args: {} }, ts: 6 })
  assert.equal(v.confirm, null, 'the answered box came back')
})

await check('R48-R5: a call that never ran (rejected, stopped, guard) closes its row as failed; a run-ending error never lands on an earlier ok row', async () => {
  const r = 'row48-unran'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: 's1', call: { id: 'c1', name: 'read_file', args: { path: 'a' } }, ts: 0 })
  foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: 5, ok: true, tool: 'read_file', obs: 'OBSERVATION: a' })
  foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: 's2', call: { id: 'c2', name: 'run_shell', args: { command: 'rm x' } }, ts: 10 })
  let v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's2', ts: 20, ok: true, detail: 'user rejected the action' })
  assert.equal(v.calls[1].ok, false, 'the rejected call stayed open')
  assert.equal(v.calls[1].obs, 'user rejected the action')
  assert.equal(v.calls[0].ok, true, 'positive control: the earlier call kept its outcome')
  v = foldAgentEvent(r, { kind: 'error', runId: r, message: 'Context budget exhausted', fatal: false })
  assert.equal(v.calls[0].error, undefined, 'the run-ending error landed on a call that succeeded')
  assert.equal(v.calls[1].error, undefined)
  // positive control: a tool's own error arrives while its row is open
  foldAgentEvent(r, { kind: 'tool_call', runId: r, stepId: 's3', call: { id: 'c3', name: 'edit_file', args: {} }, ts: 30 })
  v = foldAgentEvent(r, { kind: 'error', runId: r, message: 'edit_file: oldText not found', fatal: false })
  assert.equal(v.calls[2].error, 'edit_file: oldText not found')
})

await check('R48-F7: a fatal error carries the files the run changed before it died', async () => {
  const r = 'row48-fatal-files'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: threeSteps, source: 'initial' })
  const v = foldAgentEvent(r, { kind: 'error', runId: r, message: 'engine died', fatal: true, canUndo: true, filesChanged: [{ path: 'a.md', added: 2, removed: 1 }, { path: 'b.md', added: 3, removed: 0, tag: 'new' }] })
  assert.equal(v.filesChanged.length, 2)
  assert.deepEqual(v.filesChanged[1], { path: 'b.md', added: 3, removed: 0, tag: 'new' })
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('AGENT_CORE_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_AGENT_CORE_TESTS_PASSED')
process.exit(0)