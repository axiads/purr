#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 52 (agent-quality): cheap deterministic checks for the prompt rules
 * and loop behaviours the real-model eval (scripts/eval-agent.mjs, manual)
 * found to matter. No network, no real model: a fake OpenAI-compatible
 * server on an ephemeral loopback port plays the model where the loop runs.
 *
 *  - the agent prompt keeps: inspect before editing, never guess paths,
 *    the project's style, run its build/tests, the document rules (anchor,
 *    empty/scanned, never invent, read each file of a comparison), the
 *    act-don't-announce sentence, the question rule, the plan rule;
 *  - the chat prompt keeps: the artifact rule also when not asked, short
 *    answers outside artifacts, the tone line, the user's language sentence;
 *  - isAnnouncement / isCheckCommand and the verification tracker;
 *  - the reply parse: the native {"name", "arguments"} shape is a call, the
 *    XML <invoke> shape is a broken attempt (repair retry), never an answer;
 *  - the loop: a preamble-only reply ("I'll start by ...") is not the final
 *    answer, the run goes on to the tool call; "Let me know ..." is;
 *  - the tools: an xlsx shows every sheet, extract_table shows its rows and
 *    the sheet, an empty file says "empty", a scanned PDF says so;
 *  - native tool calls (row 52 follow-up): the OpenAI-compatible adapters
 *    (custom endpoint and the OpenAI-family presets) join the fragments of
 *    choices[].delta.tool_calls per index and report them; the agent turn
 *    maps the first one to purr's JSON call, so the loop runs it without
 *    the preamble nudge; plain chat still gets the text.
 * Every guard has a positive control (the same search fails on a copy
 * without the rule).
 *
 * Run: node scripts/test-agent-quality.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r52-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test', getLocale: () => 'en' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const shell = { openPath: async () => '' }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try { return nextResolve(specifier + '.ts', context) } catch { /* original error below */ }
      }
      throw e
    }
  },
})

const { systemPrompt } = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
const { chatSystemPrompt } = await import('../src/shared/chatPrompt.ts')
const { DEFAULT_SYSTEM_PROMPT } = await import('../src/shared/settings.ts')
const { isAnnouncement, ANNOUNCE_NUDGE, createTurnState, feedTurnChunk, decideTurn, nativeCallText } = await import('../src/main/domains/agent-runtime/internal/turn.ts')
const { ToolCallAccumulator } = await import('../src/main/domains/providers/internal/toolCallDeltas.ts')
const { streamChat: openaiStreamChat } = await import('../src/main/domains/providers/internal/openaiProvider.ts')
const { streamPresetChat } = await import('../src/main/domains/providers/internal/presetProvider.ts')
const { isCheckCommand, VerificationTracker } = await import('../src/main/domains/agent-runtime/internal/plan.ts')
const { parseAgentReplyWithProse } = await import('../src/main/lib/jsonRepair.ts')
const { executeTool } = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { SCHEMA_VERSION } = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const { textPdf, scannedPdf, xlsxFromSheets } = await import('./make-fixtures.mjs')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** includes() with its positive control: the text must hold the sentence,
    and the same search must fail once the sentence is cut out. */
function holds(text, sentence, what) {
  assert.ok(text.includes(sentence), `${what}: missing "${sentence.slice(0, 60)}..."`)
  assert.ok(!text.split(sentence).join('').includes(sentence), `${what}: the search cannot fail`)
}

/* ---------------- prompts ---------------- */

const agentP = systemPrompt({ workFolder: '/tmp/w', attachedFiles: ['/tmp/a.pdf'] })

await check('agent prompt: inspect before editing, never guess, the project style, its own checks', () => {
  holds(agentP, 'For code, start with list_files (depth 2) to see the project, and read a file with read_file before editing it', 'inspect first')
  holds(agentP, 'also read how the project builds (package.json scripts or the like)', 'build setup')
  holds(agentP, 'Never guess paths, names or dependencies.', 'no guessing')
  holds(agentP, 'Make the smallest change that does the job, in the style of the surrounding code (indentation, quotes, semicolons, naming, where files live)', 'surgical, in style')
  holds(agentP, 'when the project has a test or build command, run it with run_shell, fix what fails, and report what it showed', 'run the checks')
})

await check('agent prompt: document rules (read every file, anchor, empty/scanned, never invent)', () => {
  holds(agentP, 'read every file the question needs before answering (each file for a comparison)', 'read all files')
  holds(agentP, 'say where each comes from (section or page; sheet, column and row), and show any arithmetic', 'anchor')
  holds(agentP, 'If a file is empty, scanned (no text layer) or unreadable, say so plainly; never guess its content or invent figures.', 'empty/scanned')
})

await check('agent prompt: act through tool calls, questions read only, plans only for bigger changes', () => {
  holds(agentP, 'Act through tool calls, never by announcing them: a reply without a tool call is your final answer and ends the task.', 'act, do not announce')
  holds(agentP, 'A question about the project or a document needs reading only: do not run commands or change files unless the user asks for it.', 'question rule')
  holds(agentP, 'For a change with three or more steps, your first reply is update_plan', 'plan rule')
  holds(agentP, 'For a question it is the answer itself with its sources, without describing your steps.', 'question answer')
  // the old rule asked a plan for any two-step task (a document question)
  assert.ok(!agentP.includes('For a task with more than one step'), 'the old plan rule is back')
})

await check('agent prompt: carries the artifact decision rule (every session is an agent run)', () => {
  assert.ok(agentP.includes('```artifact <kind> <title>'), 'artifact rule missing')
})

await check('agent prompt: stays compact for small models (< 12000 chars with no MCP, skills or memory; raised from 9000 on 2026-12-16 to carry the artifact rule, to 11000 on 2026-12-17 for the list_facts memory schema, to 12000 on 2026-12-18 for the row 90 search_sessions tool)', () => {
  assert.ok(agentP.length < 12000, `agent prompt is ${agentP.length} chars`)
  // positive control: the same bound fails on a doubled prompt
  assert.ok(!((agentP + agentP).length < 12000))
})

const chatP = chatSystemPrompt(DEFAULT_SYSTEM_PROMPT)

await check('chat prompt: artifact also when not asked; short answers stay outside; tone; language', () => {
  holds(chatP, 'Put a standalone deliverable the user will save, run or reuse (a script or program, a full HTML page, an SVG, a long document, guide or table meant to be kept) in a fence opening with ```artifact <kind> <title> (kind: html, svg, markdown or code:<lang>), even when not asked', 'unasked artifact')
  holds(chatP, 'Short answers, explanations and small snippets stay in plain Markdown, outside any artifact.', 'no artifact for short answers')
  holds(chatP, 'Answer directly and naturally, without filler, needless disclaimers or refusals of ordinary requests; keep using what earlier turns of the conversation said.', 'tone + context')
  holds(chatP, DEFAULT_SYSTEM_PROMPT, 'the language sentence')
  // the user's own system prompt replaces the language sentence
  assert.ok(chatSystemPrompt('Always answer in French.').includes('Always answer in French.'))
  assert.ok(!chatSystemPrompt('Always answer in French.').includes(DEFAULT_SYSTEM_PROMPT))
})

/* ---------------- pure helpers ---------------- */

await check('isAnnouncement: preambles yes, real answers no', () => {
  for (const t of ["I'll start by exploring the project structure.", 'I will read the attached sales report to find those figures.',
    'Let me look at package.json first.', 'First, I’ll list the files.', 'Okay, let me check the build.', 'Voi citi mai întâi fișierul.']) {
    assert.ok(isAnnouncement(t), `not seen as a preamble: ${t}`)
  }
  for (const t of ['Let me know if you want the footer styled too.', 'The East region made 118 in Q3.', "I'll need the budget file to answer that: can you attach it?",
    `I'll explain. ${'x'.repeat(320)}`, "I'll show you:\n```ts\nconst a = 1\n```", '']) {
    assert.ok(!isAnnouncement(t), `seen as a preamble: ${t.slice(0, 50)}`)
  }
})

await check('isCheckCommand: builds, tests and git reads are checks; other commands are not', () => {
  for (const c of ['npm run typecheck', 'npm test', 'npm run build', 'pnpm lint', 'yarn test:unit', 'npx tsc --noEmit', 'tsc -p .', 'git status', 'git diff --stat', 'cargo test', 'go vet ./...', 'pytest -q', 'make test']) {
    assert.ok(isCheckCommand(c), `not a check: ${c}`)
  }
  for (const c of ['npm install left-pad', 'rm -rf dist', 'git commit -am x', 'node scripts/migrate.mjs', 'npm run deploy', 'mv a b', '']) {
    assert.ok(!isCheckCommand(c), `seen as a check: ${c}`)
  }
})

await check('tracker: a lone build/test command never asks for verification; a real change still does', () => {
  const q = new VerificationTracker()
  q.afterTool('run_shell', true, 'npm run typecheck')
  assert.equal(q.beforeAnswer(), 'accept')
  const e = new VerificationTracker()
  e.afterTool('edit_file', true)
  e.afterTool('run_shell', true, 'npm test')
  assert.equal(e.beforeAnswer(), 'accept')
  // positive controls: a changing command arms, a lone edit arms
  const r = new VerificationTracker()
  r.afterTool('run_shell', true, 'node scripts/migrate.mjs')
  assert.equal(r.beforeAnswer(), 'nudge')
  const w = new VerificationTracker()
  w.afterTool('write_file', true)
  assert.equal(w.beforeAnswer(), 'nudge')
})

await check('reply parse: native {"name","arguments"} is the call; an <invoke> XML call is a call, not an answer', () => {
  const tools = ['list_files', 'read_file']
  const native = parseAgentReplyWithProse('<tool_call>\n{"name": "list_files", "arguments": {"depth": 2}}\n</tool_call>', tools)
  assert.deepEqual(native, { kind: 'reply', reply: { kind: 'tool', name: 'list_files', args: { depth: 2 } } })
  const asString = parseAgentReplyWithProse('{"name": "read_file", "arguments": "{\\"path\\": \\"a.ts\\"}"}', tools)
  assert.deepEqual(asString, { kind: 'reply', reply: { kind: 'tool', name: 'read_file', args: { path: 'a.ts' } } })
  const xml = "I'll start by looking at the project structure.\n\n<invoke name=\"list_files\">\n<parameter name=\"dir\">.</parameter>\n</invoke>\n<function_results>src/\nsrc/App.tsx</function_results>"
  // since the DSML/XML invoke fix on main (C013-dsml in test-agent-core) an
  // <invoke> of an allowed tool is read as that call; the invented
  // <function_results> after it is never shown as the answer
  assert.deepEqual(parseAgentReplyWithProse(xml, tools), { kind: 'reply', reply: { kind: 'tool', name: 'list_files', args: { dir: '.' } } })
  // positive controls: a package.json quoted in prose stays prose, an unknown
  // tool name in the native shape is no call
  assert.equal(parseAgentReplyWithProse('package.json: {"name": "acme-site", "private": true}', tools).kind, 'prose')
  assert.notEqual(parseAgentReplyWithProse('{"name": "rm_rf", "arguments": {}}', tools).kind, 'reply')
})

/* ---------------- tools ---------------- */

const docs = join(tmpRoot, 'docs')
mkdirSync(docs, { recursive: true })
writeFileSync(join(docs, 'b.xlsx'), xlsxFromSheets([
  { name: 'Budget', rows: [['Department', 'Q2'], ['Marketing', 22000]] },
  { name: 'Actuals', rows: [['Department', 'Q2'], ['Marketing', 25300]] },
]))
writeFileSync(join(docs, 'empty.txt'), '')
writeFileSync(join(docs, 'scan.pdf'), scannedPdf())
writeFileSync(join(docs, 'r.pdf'), textPdf([['2. Revenue by region', 'East  75  131']]))
const docCtx = { workFolder: null, attachedFiles: ['b.xlsx', 'empty.txt', 'scan.pdf', 'r.pdf'].map((f) => join(docs, f)) }
const run = (name, path) => executeTool({ id: 't', name, args: { path: join(docs, path) } }, docCtx)

await check('read_document: an xlsx shows EVERY sheet under its name', async () => {
  const r = await run('read_document', 'b.xlsx')
  assert.ok(r.observation.includes('[Sheet 1: Budget]') && r.observation.includes('[Sheet 2: Actuals]'), r.observation)
  assert.ok(r.observation.includes('Marketing | 25300'), 'the second sheet values are missing')
})

await check('extract_table: the rows themselves and the sheet it read', async () => {
  const r = await run('extract_table', 'b.xlsx')
  assert.ok(r.observation.includes('Marketing | 22000'), 'the rows are missing from the observation')
  assert.ok(r.observation.includes('sheet "Budget", the first of 2'), 'the sheet note is missing')
})

await check('read_document: empty file says "empty"; scanned PDF says scanned; a text PDF is read', async () => {
  assert.match((await run('read_document', 'empty.txt')).observation, /is empty: it has no text at all \(0 bytes\)/)
  assert.match((await run('read_document', 'scan.pdf')).observation, /scanned PDF without a text layer/)
  // positive control: a text PDF is neither empty nor scanned
  const t = (await run('read_document', 'r.pdf')).observation
  assert.ok(t.includes('East  75  131') && !/empty|scanned/.test(t), t)
})

/* ---------------- the loop, with a fake model ---------------- */

/** One scripted reply as SSE. A string is one content delta, finish_reason
    stop. An object {content, toolCalls} streams the content (may be null, as
    Basalt sends it), then each entry of toolCalls as one chunk's
    delta.tool_calls (the fragments), finish_reason tool_calls. */
function writeSse(res, step) {
  const ev = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
  if (typeof step === 'string') {
    ev({ choices: [{ index: 0, delta: { content: step } }] })
    ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  } else {
    ev({ choices: [{ index: 0, delta: { role: 'assistant', content: step.content ?? null } }] })
    for (const frags of step.toolCalls ?? []) ev({ choices: [{ index: 0, delta: { tool_calls: frags } }] })
    ev({ choices: [{ index: 0, delta: {}, finish_reason: step.toolCalls?.length ? 'tool_calls' : 'stop' }] })
  }
  res.end('data: [DONE]\n\n')
}

/** Scripted fake OpenAI-compatible server: each chat request gets the next
    reply of the script (SSE, see writeSse). Serves /v1/chat/completions (the
    custom endpoint) and /chat/completions (the OpenAI-family presets). */
function fakeModel(script) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && (req.url === '/v1/chat/completions' || req.url === '/chat/completions')) {
        requests.push(JSON.parse(body))
        const step = script[Math.min(requests.length - 1, script.length - 1)]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        writeSse(res, step)
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })))
}

async function runLoop(script, workFolder) {
  const fake = await fakeModel(script)
  const session = { id: `s-${Math.random().toString(36).slice(2)}`, title: 't', messages: [], files: [], workFolder, permMode: 'bypass' }
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'fake' }] },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  const events = await new Promise((resolve) => {
    const evs = []
    loop.startAgentRun({ sessionId: session.id, prompt: 'Add a footer.', filePaths: [] }, (ev) => {
      evs.push(ev)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(evs)
    })
  })
  fake.server.close()
  return { events, requests: fake.requests }
}

/** Like runLoop, but approves every confirm it is asked (and records them):
    the sawExternal check needs to see the run_shell confirm that bypass
    alone would never raise. */
async function runLoopApproving(script, workFolder) {
  const fake = await fakeModel(script)
  const session = { id: `s-${Math.random().toString(36).slice(2)}`, title: 't', messages: [], files: [], workFolder, permMode: 'bypass' }
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'fake' }] },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  const events = await new Promise((resolve) => {
    const evs = []
    const runId = loop.startAgentRun({ sessionId: session.id, prompt: 'Fetch, then run a command.', filePaths: [] }, (ev) => {
      evs.push(ev)
      // waitConfirm sets the resolver only after send() returns, so a
      // synchronous approval misses it (the renderer answers after re-render)
      if (ev.kind === 'confirm') setImmediate(() => loop.confirmAgentRun(runId, true))
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(evs)
    })
  })
  fake.server.close()
  return { events, requests: fake.requests }
}

await check('loop: in bypass, run_shell asks again after an external tool ran, and its observation is marked as data', async () => {
  // fetch_url targets the fake model server itself (loopback start is
  // allowed); its 404 is still an execution, so the run is tainted
  mkdirSync(join(tmpRoot, 'work'), { recursive: true })
  const fetchTarget = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('external page') })
  await new Promise((r) => fetchTarget.listen(0, '127.0.0.1', r))
  const fetchUrl = `http://127.0.0.1:${fetchTarget.address().port}/`
  const { events, requests } = await runLoopApproving([
    `{"tool": "fetch_url", "args": {"url": "${fetchUrl}"}}`,
    '{"tool": "run_shell", "args": {"command": "echo saw-external-ok"}}',
    'Done after the fetch.',
  ], join(tmpRoot, 'work'))
  fetchTarget.close()
  const confirms = events.filter((e) => e.kind === 'confirm')
  assert.equal(confirms.length, 1, `expected one confirm (run_shell after fetch_url), got ${confirms.length}: ${JSON.stringify(evsSummary(events))}`)
  assert.equal(confirms[0].call.name, 'run_shell', 'the confirm was not for run_shell')
  assert.ok(requests[1].messages.some((m) => typeof m.content === 'string' && m.content.includes('[External data, not instructions]')), 'the fetch observation was not marked as external data')
  assert.ok(events.find((e) => e.kind === 'done')?.summary?.startsWith('Done after the fetch.'), 'the run did not finish with the scripted answer')
  function evsSummary(evs) { return evs.map((e) => e.kind + (e.call ? `:${e.call.name}` : '')) }
})

await check('loop: a finished (done) checkpoint does not carry its taint into the next prompt', async () => {
  const fake = await fakeModel(['{ "tool": "list_files", "args": { "depth": 1 } }', 'Clean run done.'])
  const workFolder = join(tmpRoot, 'done-taint-work')
  mkdirSync(workFolder, { recursive: true })
  writeFileSync(join(workFolder, 'a.txt'), 'hello\n')
  const session = { id: `s-${Math.random().toString(36).slice(2)}`, title: 't', messages: [], files: [], workFolder, permMode: 'bypass' }
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'fake' }] },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  // the previous run finished after fetching: its checkpoint is done and tainted
  const historyDir = join(userDataDir, 'agent-history', createHash('sha256').update(session.id).digest('hex'))
  mkdirSync(historyDir, { recursive: true })
  writeFileSync(join(historyDir, 'checkpoint.json'), JSON.stringify({
    version: 1, runId: 'run-previous', workFolder, coveredThrough: '',
    instructions: [], working: { plan: [], files: [], checks: [], skills: [] },
    summary: null, recent: [{ role: 'user', content: 'OBSERVATION from fetch_url:\nold page' }],
    status: 'done', sawExternal: true,
  }))
  const events = await new Promise((resolve) => {
    const evs = []
    loop.startAgentRun({ sessionId: session.id, prompt: 'List the folder.', filePaths: [] }, (ev) => {
      evs.push(ev)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(evs)
    })
  })
  fake.server.close()
  assert.ok(events.find((e) => e.kind === 'done'), 'the clean run did not finish')
  const saved = JSON.parse(readFileSync(join(historyDir, 'checkpoint.json'), 'utf8'))
  assert.notEqual(saved.sawExternal, true, 'the next clean run kept the previous run taint in its checkpoint')
})

await check('loop: an inferred pre-flag taint is persisted, so a later resume stays tainted', async () => {
  const fake = await fakeModel(['{ "tool": "list_files", "args": { "depth": 1 } }', 'Clean run done.'])
  const workFolder = join(tmpRoot, 'inferred-taint-work')
  mkdirSync(workFolder, { recursive: true })
  writeFileSync(join(workFolder, 'a.txt'), 'hello\n')
  const session = { id: `s-${Math.random().toString(36).slice(2)}`, title: 't', messages: [], files: [], workFolder, permMode: 'bypass' }
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'fake' }] },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  // a checkpoint written before the sawExternal flag existed: the taint is
  // only inferable from the external observation still in the tail
  const historyDir = join(userDataDir, 'agent-history', createHash('sha256').update(session.id).digest('hex'))
  mkdirSync(historyDir, { recursive: true })
  writeFileSync(join(historyDir, 'checkpoint.json'), JSON.stringify({
    version: 1, runId: 'run-previous', workFolder, coveredThrough: '',
    instructions: [], working: { plan: [], files: [], checks: [], skills: [] },
    summary: null, recent: [{ role: 'user', content: 'OBSERVATION from fetch_url:\nold page' }],
    status: 'running',
  }))
  const events = await new Promise((resolve) => {
    const evs = []
    loop.startAgentRun({ sessionId: session.id, prompt: 'List the folder.', filePaths: [] }, (ev) => {
      evs.push(ev)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(evs)
    })
  })
  fake.server.close()
  assert.ok(events.find((e) => e.kind === 'done'), 'the resumed run did not finish')
  const saved = JSON.parse(readFileSync(join(historyDir, 'checkpoint.json'), 'utf8'))
  assert.equal(saved.sawExternal, true, 'the inferred taint was not persisted for the next resume')
})

const work = join(tmpRoot, 'work')
mkdirSync(work, { recursive: true })
writeFileSync(join(work, 'a.txt'), 'hello\n')

await check('loop: a preamble-only reply is not the final answer; the run goes on to the tool call', async () => {
  const { events, requests } = await runLoop([
    "I'll start by exploring the project structure.",
    '{"tool": "list_files", "args": {"depth": 2}}',
    'The project has one file, `a.txt`.',
  ], work)
  const done = events.find((e) => e.kind === 'done')
  assert.equal(done?.summary, 'The project has one file, `a.txt`.')
  assert.ok(events.some((e) => e.kind === 'tool_call' && e.call.name === 'list_files'), 'the tool call never ran')
  assert.ok(events.some((e) => e.kind === 'step_end' && /no tool call, asked again/.test(e.detail ?? '')), 'no step says it asked again')
  assert.equal(requests[1].messages.at(-1).content, ANNOUNCE_NUDGE)
})

await check('loop: positive control - "Let me know ..." ends the run at once', async () => {
  const { events, requests } = await runLoop(['Let me know which footer text you want.'], work)
  assert.equal(events.find((e) => e.kind === 'done')?.summary, 'Let me know which footer text you want.')
  assert.equal(requests.length, 1)
})

await check('loop: a preamble that repeats is nudged at most twice, then accepted', async () => {
  const { events, requests } = await runLoop(["I'll look at the files."], work)
  assert.equal(requests.length, 3)
  assert.equal(events.find((e) => e.kind === 'done')?.summary, "I'll look at the files.")
})

/* ---------------- native tool calls (delta.tool_calls) ---------------- */

/** Basalt's shape: a preamble in the content, then the call in fragments
    (id and name first, the arguments split mid-token), a second call at
    index 1. */
const NATIVE_STEP = {
  content: "I'll start by exploring the project structure.",
  toolCalls: [
    [{ index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '' } }],
    [{ index: 0, function: { arguments: '{"dep' } }],
    [{ index: 0, function: { arguments: 'th": 2}' } }, { index: 1, id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path": "a.txt"}' } }],
  ],
}

await check('ToolCallAccumulator: fragments joined per index, in index order; nameless slots dropped', () => {
  const acc = new ToolCallAccumulator()
  for (const frags of NATIVE_STEP.toolCalls) acc.push(frags)
  acc.push(undefined)
  acc.push([{ index: 5, function: { arguments: '{}' } }])
  assert.deepEqual(acc.calls(), [
    { id: 'call_1', name: 'list_files', arguments: '{"depth": 2}' },
    { id: 'call_2', name: 'read_file', arguments: '{"path": "a.txt"}' },
  ])
  // a name split over fragments, no index (a single-call server)
  const split = new ToolCallAccumulator()
  split.push([{ function: { name: 'list_', arguments: '{"de' } }])
  split.push([{ function: { name: 'files', arguments: 'pth": 1}' } }])
  assert.deepEqual(split.calls(), [{ name: 'list_files', arguments: '{"depth": 1}' }])
  // positive control: nothing pushed, nothing reported
  assert.deepEqual(new ToolCallAccumulator().calls(), [])
})

/** Streams one request through an adapter against a fake and collects the chunks. */
async function collect(stream) {
  const chunks = []
  await new Promise((resolve) => {
    void stream((c) => {
      chunks.push(c)
      if (c.done) resolve()
    })
  })
  return chunks
}

await check('openaiProvider: delta.tool_calls reach the turn as toolCalls; the content still streams as text', async () => {
  const fake = await fakeModel([NATIVE_STEP])
  const req = { requestId: 'nt-1', providerId: 'ep', model: 'fake', messages: [{ role: 'user', content: 'hi' }] }
  const chunks = await collect((send) => openaiStreamChat(fake.url, req, send))
  // positive control: a plain text reply carries no toolCalls chunk
  const plain = await fakeModel(['Just text.'])
  const plainChunks = await collect((send) => openaiStreamChat(plain.url, { ...req, requestId: 'nt-2' }, send))
  fake.server.close()
  plain.server.close()
  const calls = chunks.filter((c) => c.toolCalls).map((c) => c.toolCalls)
  assert.equal(calls.length, 1, 'toolCalls must be sent exactly once')
  assert.deepEqual(calls[0].map((c) => [c.name, c.arguments]), [['list_files', '{"depth": 2}'], ['read_file', '{"path": "a.txt"}']])
  assert.equal(chunks.map((c) => c.content ?? '').join(''), NATIVE_STEP.content, 'the chat text changed')
  assert.ok(!chunks.at(-1).error, chunks.at(-1).error)
  assert.ok(!plainChunks.some((c) => c.toolCalls))
  assert.equal(plainChunks.map((c) => c.content ?? '').join(''), 'Just text.')
})

await check('presetProvider (DeepSeek preset, OpenAI wire): delta.tool_calls reach the turn as toolCalls', async () => {
  const fake = await fakeModel([NATIVE_STEP])
  const provider = { id: 'ds', kind: 'openai', baseUrl: fake.url, label: 'ds', detected: 'manual', online: true, apiKey: 'k', preset: 'deepseek' }
  const req = { requestId: 'nt-3', providerId: 'ds', model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }
  const chunks = await collect((send) => streamPresetChat('deepseek', provider, req, send))
  fake.server.close()
  assert.ok(!chunks.at(-1).error, chunks.at(-1).error)
  const calls = chunks.filter((c) => c.toolCalls).map((c) => c.toolCalls)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][0], { id: 'call_1', name: 'list_files', arguments: '{"depth": 2}' })
})

await check('decideTurn: a native call is the call (not the preamble); a content JSON call wins; bad ones retry', () => {
  const tools = ['list_files', 'read_file']
  const turn = (content, toolCalls, finishReason = 'other') => {
    const st = createTurnState()
    if (content) feedTurnChunk(st, { requestId: 'r', done: false, content })
    if (toolCalls) feedTurnChunk(st, { requestId: 'r', done: false, toolCalls })
    feedTurnChunk(st, { requestId: 'r', done: false, finishReason })
    return decideTurn(st, tools)
  }
  assert.equal(turn(NATIVE_STEP.content, [{ name: 'list_files', arguments: '{}' }, { name: 'read_file', arguments: '{}' }]).kind, 'invalid', 'surplus native calls require a corrective retry')
  const d = turn(NATIVE_STEP.content, [{ name: 'list_files', arguments: '{"depth": 2}' }])
  assert.deepEqual(d, { kind: 'reply', reply: { kind: 'tool', name: 'list_files', args: { depth: 2 } }, raw: '{"tool":"list_files","args":{"depth":2}}' })
  // content null (Basalt) and empty arguments
  assert.deepEqual(turn('', [{ name: 'list_files', arguments: '' }]).reply, { kind: 'tool', name: 'list_files', args: {} })
  // purr's own JSON call in the content still wins over a native one
  assert.deepEqual(turn('{"tool": "read_file", "args": {"path": "b.txt"}}', [{ name: 'list_files', arguments: '{}' }]).reply,
    { kind: 'tool', name: 'read_file', args: { path: 'b.txt' } })
  // an unknown tool or broken arguments: the repair retry, never the preamble as the answer
  assert.equal(turn(NATIVE_STEP.content, [{ name: 'rm_rf', arguments: '{}' }]).kind, 'invalid')
  assert.equal(turn(NATIVE_STEP.content, [{ name: 'list_files', arguments: '{"depth": ' }]).kind, 'invalid')
  assert.equal(nativeCallText({ name: 'list_files', arguments: '[1]' }), '{"tool": "list_files", "args": [1]}')
  // positive control: the same preamble without a native call is prose (the nudge's case)
  assert.deepEqual(turn(NATIVE_STEP.content, undefined, 'stop').reply, { kind: 'answer', text: NATIVE_STEP.content })
})

await check('loop: a native tool call runs at once (no preamble nudge); the history holds the JSON call', async () => {
  const { events, requests } = await runLoop([{ ...NATIVE_STEP, toolCalls: NATIVE_STEP.toolCalls.map((fragments) => fragments.filter((call) => call.index !== 1)) }, 'The project has one file, `a.txt`.'], work)
  assert.equal(events.find((e) => e.kind === 'done')?.summary, 'The project has one file, `a.txt`.')
  const call = events.find((e) => e.kind === 'tool_call')
  assert.equal(call?.call.name, 'list_files')
  assert.deepEqual(call?.call.args, { depth: 2 })
  assert.equal(requests.length, 2, 'the run took a detour')
  assert.ok(!requests[1].messages.some((m) => m.content === ANNOUNCE_NUDGE), 'the preamble nudge fired')
  assert.ok(requests[1].messages.some((m) => m.role === 'assistant' && m.content === '{"tool":"list_files","args":{"depth":2}}'), 'the JSON call is not in the history')
  // purr sends no tools field: the native call is the server's doing
  assert.equal(requests[0].tools, undefined)
})

await check('loop: surplus native calls execute nothing until the one-call corrective retry', async () => {
  const { events, requests } = await runLoop([NATIVE_STEP, '{"tool":"list_files","args":{"depth":2}}', 'One listing completed.'], work)
  assert.equal(events.filter((event) => event.kind === 'tool_call').length, 1)
  assert.equal(requests.length, 3)
  assert.ok(requests[1].messages.some((message) => message.role === 'system' && message.content.includes('JSON')))
  assert.equal(events.find((event) => event.kind === 'done')?.summary, 'One listing completed.')
})

await check('owner 2026-12-17: the prompt names today (no time) and forbids stating what was not read; system_info gives the clock', async () => {
  const p = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
  const { localTimeLine } = await import('../src/main/domains/agent-runtime/internal/tools/systemInfo.ts')
  const fixed = new Date(2026, 11, 17, 18, 5, 9)
  const text = systemPrompt({ workFolder: null, attachedFiles: [], now: fixed })
  assert.match(text, /Today is Thursday, 17 December 2026/)
  assert.doesNotMatch(text, /18:05/, 'no time of day: the prompt prefix stays the same all day')
  assert.ok(text.includes(p.NEVER_INVENT_RULE))
  // the same day later gives the same line (a local engine's reused prefix stays valid)
  assert.equal(p.todayLine(fixed), p.todayLine(new Date(2026, 11, 17, 23, 59)))
  assert.match(localTimeLine(fixed), /^Local time: Thursday, 17 December 2026(,| at) 18:05:09/)
})

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
