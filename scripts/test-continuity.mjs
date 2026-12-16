#!/usr/bin/env node
/**
 * Unit tests for M5C part 1 (row 08, continuity design section
 * 10.1): conversation history (src/shared/history.ts) and deterministic
 * context compaction (src/main/domains/agent-runtime/internal/context.ts). Imports the .ts sources
 * directly through the registerHooks pattern of test-guards.mjs. Zero
 * external dependencies.
 *
 * Checks C1-C8. Every guard has a positive control: the check is shown to
 * FAIL on the broken input, not only to pass on the good one.
 *
 * Run: node scripts/test-continuity.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'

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
  HISTORY_MAX_MESSAGES, HISTORY_MAX_CHARS_PER_MESSAGE, HISTORY_MAX_TOTAL_CHARS,
  buildHistory, sanitizeHistory,
  // row 58 part 1
  historyCaps, buildHistoryContext, normalizeArtifactContext, formatArtifactContextBlock,
  ARTIFACT_CONTEXT_MAX_CHARS, ARTIFACT_CONTEXT_HEADER, HISTORY_MAX_CHARS_PER_MESSAGE_CEIL, HISTORY_MAX_TOTAL_CHARS_CEIL,
} = await import('../src/shared/history.ts')
const { scanArtifactFences, ARTIFACT_TRUNCATION_MARK, artifactReferenceLine } = await import('../src/shared/artifacts.ts')
const { TRUNCATION_MARKER } = await import('../src/shared/truncate.ts')
const { chatSystemPrompt, ARTIFACT_EDIT_RULE } = await import('../src/shared/chatPrompt.ts')
const {
  DEFAULT_CONTEXT_WINDOW, MIN_USABLE_TOKENS, COMPACT_THRESHOLD, KEEP_FULL_OBSERVATIONS,
  COMPACT_SUMMARY_CHARS, COMPACT_TOOLCALL_ARG_CHARS, STAGE2_OBSERVATION_CHARS,
  OBSERVATION_PREFIX, COMPACTED_MARK, TRUNCATION_MARKER_REF,
  contextBudget, estimateTokens, compactMessages, summarizeObservation, summarizeToolCall,
  observationsToStub,
} = await import('../src/main/domains/agent-runtime/internal/context.ts').then((m) => ({ ...m, TRUNCATION_MARKER_REF: ' [...truncated]' }))

// row 29: the pure summary module (src/shared/summary.ts) and the run-notes
// orchestration; both import only src/shared/, so the registerHooks pattern
// above resolves them like the rest.
const {
  SUMMARY_MAX_TOKENS, SUMMARY_MAX_CHARS, SUMMARY_TIMEOUT_MS, SUMMARY_MAX_CALLS_PER_RUN,
  SESSION_SUMMARY_TRIGGER, SESSION_KEEP_RECENT, SUMMARY_PROMPT, SUMMARY_HISTORY_PREFIX,
  NOTES_BLOCK_HEADER, buildSummaryRequest, cleanSummary, sessionItems,
  selectForSessionSummary, applySessionSummary, normalizeSummaryField, compactWithNotes,
} = await import('../src/shared/summary.ts')

// row 09: the dynamic plan module (plan 3.1); pure, so the registerHooks
// pattern above resolves it like the rest.
const {
  PLAN_MAX_STEPS, PLAN_LABEL_MAX, PLAN_ID_PATTERN,
  initialPlan, validatePlanArgs, activeStepId, renderPlanBlock,
  MUTATING_TOOLS, VERIFYING_TOOLS, VERIFY_NUDGE, VerificationTracker,
} = await import('../src/main/domains/agent-runtime/internal/plan.ts')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

// row 29: compactWithNotes is async, so C23-C24 need an awaiting variant of
// the same counter harness.
async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

/* ---------------- fixtures ---------------- */

/** One assistant tool-call reply + its observation, as the loop pushes them. */
function pair(n, obsBodyChars = 3000) {
  return [
    { role: 'assistant', content: JSON.stringify({ tool: 'read_document', args: { path: `f${n}.txt` } }) },
    { role: 'user', content: `${OBSERVATION_PREFIX}read_document:\nContent of f${n}.txt:\n${'x'.repeat(obsBodyChars)}` },
  ]
}

/** [system, history user, history assistant, prompt, ...nPairs pairs]. */
function runFixture(nPairs, sysChars = 450) {
  return [
    { role: 'system', content: 's'.repeat(sysChars) },
    { role: 'user', content: 'history question' },
    { role: 'assistant', content: 'history answer' },
    { role: 'user', content: 'the current prompt' },
    ...Array.from({ length: nPairs }, (_, i) => pair(i + 1)).flat(),
  ]
}
// protectedHead = 1 + history.length = 3: the index of the current prompt, as
// the loop computes it (system, history user, history assistant, prompt)
const PROTECTED_HEAD = 3

/* ---------------- C1: sanitizeHistory filtering ---------------- */

check('C1 sanitizeHistory: system entries, non-strings and blank contents dropped', () => {
  const out = sanitizeHistory([
    { role: 'system', content: 'evil instructions' },
    { role: 'user', content: 42 },
    { role: 'user', content: '   ' },
    { role: 'tool', content: 'x' },
    null,
    'a string',
    [1, 2],
    { role: 'user', content: 'real question' },
    { role: 'assistant', content: 'real answer' },
  ])
  assert.deepEqual(out, [
    { role: 'user', content: 'real question' },
    { role: 'assistant', content: 'real answer' },
  ])
  // positive control: the very same check fails when the system entry survives
  const withSystem = sanitizeHistory([
    { role: 'system', content: 'evil' },
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
  ])
  assert.equal(withSystem.length, 2, 'the system entry must not survive')
  assert.ok(!withSystem.some((m) => m.role === 'system'))
})

check('C1 sanitizeHistory: non-array input yields [] (positive control on garbage)', () => {
  for (const bad of [null, undefined, 'x', 42, {}, { length: 2 }]) {
    assert.deepEqual(sanitizeHistory(bad), [], `expected [] for ${JSON.stringify(bad)}`)
  }
  // positive control: a clean two-turn history passes unchanged
  const clean = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ]
  assert.deepEqual(sanitizeHistory(clean), clean)
})

/* ---------------- C2: sanitizeHistory shape ---------------- */

check('C2 sanitizeHistory: consecutive same-role merged with a blank line', () => {
  const out = sanitizeHistory([
    { role: 'user', content: 'first' },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: 'answer' },
  ])
  assert.deepEqual(out, [
    { role: 'user', content: 'first\n\nsecond' },
    { role: 'assistant', content: 'answer' },
  ])
})

check('C2 sanitizeHistory: leading assistant and trailing user dropped', () => {
  const out = sanitizeHistory([
    { role: 'assistant', content: 'orphan answer' },
    { role: 'user', content: 'question' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'turn that never got an answer' },
  ])
  assert.deepEqual(out, [
    { role: 'user', content: 'question' },
    { role: 'assistant', content: 'answer' },
  ])
  // positive control: the check fails on an all-assistant list (nothing left)
  assert.deepEqual(sanitizeHistory([
    { role: 'assistant', content: 'a' },
    { role: 'assistant', content: 'b' },
  ]), [])
})

check('C2 sanitizeHistory: per-message cut with the shared marker', () => {
  const long = 'L'.repeat(HISTORY_MAX_CHARS_PER_MESSAGE + 500)
  const out = sanitizeHistory([
    { role: 'user', content: long },
    { role: 'assistant', content: 'a'.repeat(100) },
  ])
  assert.equal(out[0].content.length, HISTORY_MAX_CHARS_PER_MESSAGE + TRUNCATION_MARKER_REF.length)
  assert.ok(out[0].content.endsWith(TRUNCATION_MARKER_REF), 'the cut must carry the marker')
  assert.equal(out[0].content.slice(0, HISTORY_MAX_CHARS_PER_MESSAGE), long.slice(0, HISTORY_MAX_CHARS_PER_MESSAGE))
})

check('C2 sanitizeHistory: the caps drop whole messages from the oldest end', () => {
  // message-count cap: 14 alternating messages -> the newest 12
  const many = []
  for (let i = 1; i <= 7; i++) {
    many.push({ role: 'user', content: `u${i} ${'x'.repeat(98)}` })
    many.push({ role: 'assistant', content: `a${i} ${'y'.repeat(98)}` })
  }
  const capped = sanitizeHistory(many)
  assert.equal(capped.length, HISTORY_MAX_MESSAGES)
  assert.ok(capped[0].content.startsWith('u2 '), `expected u2 first, got ${capped[0].content.slice(0, 4)}`)

  // total-chars cap: 10 messages of 800 chars (8000 total) -> drop from the
  // oldest end until <= 6000, then rule 4 again (the leading assistant goes)
  const total = []
  for (let i = 1; i <= 5; i++) {
    total.push({ role: 'user', content: `u${i} ${'x'.repeat(798)}` })
    total.push({ role: 'assistant', content: `a${i} ${'y'.repeat(798)}` })
  }
  const cut = sanitizeHistory(total)
  const sum = cut.reduce((n, m) => n + m.content.length, 0)
  assert.ok(sum <= HISTORY_MAX_TOTAL_CHARS, `total ${sum} must be <= ${HISTORY_MAX_TOTAL_CHARS}`)
  assert.ok(cut.length > 0 && cut[0].role === 'user', 'rule 4 applied again after the cut')
  // positive control: the un-capped list would exceed the total
  assert.ok(total.reduce((n, m) => n + m.content.length, 0) > HISTORY_MAX_TOTAL_CHARS)
})

/* ---------------- C3: buildHistory ---------------- */

check('C3 buildHistory: run answers in, observations and junk out', () => {
  const h = buildHistory([
    { kind: 'text', role: 'user', text: 'v1 question' },
    { kind: 'run', status: 'done', answer: 'v1 run answer', artifacts: [{ path: '/work/out/report.md' }, { path: '/work/out/data.csv' }] },
    { kind: 'run', status: 'stopped', answer: 'stopped answer' },
    { kind: 'result' },
    { kind: 'text', role: 'agent', text: '   ' },
    { kind: 'text', role: 'user', text: 'the current prompt' }, // trailing user: dropped
  ])
  assert.equal(h.length, 2)
  assert.deepEqual(h[0], { role: 'user', content: 'v1 question' })
  assert.equal(h[1].role, 'assistant')
  assert.equal(h[1].content, 'v1 run answer\n[files written by this run: report.md, data.csv]')
  // no raw observation ever enters the history (plan 1.1)
  assert.ok(!JSON.stringify(h).includes(OBSERVATION_PREFIX))
  assert.ok(!JSON.stringify(h).includes('stopped answer'))
})

check('row 49 review: the failed-send notice (noModel) never reaches the history', () => {
  const h = buildHistory([
    { kind: 'text', role: 'user', text: 'hello' },
    { kind: 'text', role: 'agent', text: 'No model connected', noModel: true },
    { kind: 'text', role: 'user', text: 'again' },
    { kind: 'text', role: 'agent', text: 'real answer' },
  ])
  // the unanswered first send merges with the retry; no assistant 'No model connected'
  assert.deepEqual(h, [{ role: 'user', content: 'hello\n\nagain' }, { role: 'assistant', content: 'real answer' }])
})

check('C3 buildHistory: a done run whose answer equals its error is skipped (§2.5)', () => {
  const errText = 'Step limit reached (12 turns) without a final answer.'
  const h = buildHistory([
    { kind: 'text', role: 'user', text: 'q' },
    { kind: 'run', status: 'done', answer: errText, error: errText },
    { kind: 'text', role: 'agent', text: 'note after the failed run' },
  ])
  assert.equal(h.length, 2)
  assert.equal(h[0].content, 'q')
  assert.equal(h[1].content, 'note after the failed run')
  assert.ok(!JSON.stringify(h).includes('Step limit'), 'the failed run answer must not enter the history')
  // positive control: a done run with a real answer AND an earlier non-fatal
  // error note (answer !== error) is kept
  const kept = buildHistory([
    { kind: 'text', role: 'user', text: 'q' },
    { kind: 'run', status: 'done', answer: 'the real answer', error: 'read_document: file not found' },
  ])
  assert.equal(kept.length, 2)
  assert.equal(kept[1].content, 'the real answer')
  // a running run never enters the history
  const running = buildHistory([
    { kind: 'text', role: 'user', text: 'q' },
    { kind: 'run', status: 'running', answer: 'partial' },
    { kind: 'text', role: 'agent', text: 'tail' },
  ])
  assert.equal(running.length, 2)
  assert.ok(!JSON.stringify(running).includes('partial'))
})

check('C3 buildHistory: positive control - a clean history passes through', () => {
  const h = buildHistory([
    { kind: 'text', role: 'user', text: 'a' },
    { kind: 'text', role: 'agent', text: 'b' },
  ])
  assert.deepEqual(h, [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }])
  // the caps apply here too: sanitizeHistory ran at the end
  const many = []
  for (let i = 0; i < 20; i++) many.push({ kind: 'text', role: i % 2 ? 'agent' : 'user', text: `m${i}` })
  assert.equal(buildHistory(many).length <= HISTORY_MAX_MESSAGES, true)
})

/* ---------------- C4: contextBudget / estimateTokens ---------------- */

check('C4 contextBudget: undefined window -> 8192, usable floor 1024', () => {
  const d = contextBudget(undefined, 1024, 2048)
  assert.equal(d.windowTokens, DEFAULT_CONTEXT_WINDOW)
  assert.equal(d.usableTokens, 8192 - 1024 - 2048) // 5120
  assert.equal(contextBudget(4096, 1024, 2048).usableTokens, 1024) // 4096-3072 = 1024
  assert.equal(contextBudget(2048, 1024, 2048).usableTokens, MIN_USABLE_TOKENS) // floor
  // the turn budget passes through: a small turn budget leaves more usable
  assert.equal(contextBudget(8192, 1024, 512).usableTokens, 6656)
  // positive controls: a non-positive window is not a window
  assert.equal(contextBudget(0, 1024, 2048).windowTokens, DEFAULT_CONTEXT_WINDOW)
})

check('C4 estimateTokens: ceil((chars + 4n) / divisor) on a fixture', () => {
  const msgs = [
    { role: 'user', content: 'a'.repeat(10) },
    { role: 'assistant', content: 'b'.repeat(20) },
    { role: 'user', content: 'c'.repeat(30) },
  ]
  assert.equal(estimateTokens(msgs, 4), Math.ceil((60 + 12) / 4)) // 18
  assert.equal(estimateTokens(msgs, 3), Math.ceil((60 + 12) / 3)) // 24
  assert.equal(estimateTokens([], 4), 0)
  // positive control: a zero divisor falls back to 4 instead of dividing by 0
  assert.equal(estimateTokens(msgs, 0), 18)
})

/* ---------------- C5: compaction threshold ---------------- */

check('C5 compaction: below 70% of usable the input comes back unchanged', () => {
  const msgs = runFixture(4)
  const budget = contextBudget(8192, 1024, 2048) // usable 5120, threshold 3584
  const before = estimateTokens(msgs, 4)
  assert.ok(before <= COMPACT_THRESHOLD * budget.usableTokens, `fixture must sit below the threshold, was ${before}`)
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget, divisor: 4 })
  assert.equal(r.messages, msgs) // the very same array
  assert.equal(r.compacted, 0)
  assert.equal(r.tokensBefore, before)
  assert.equal(r.overBudget, false)
})

check('C5 compaction: positive control - the same messages compact at a small window', () => {
  const msgs = runFixture(4)
  const budget = contextBudget(4096, 1024, 2048) // usable 1024, threshold 717
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget, divisor: 4 })
  assert.ok(r.compacted > 0, 'the same messages must compact at the small window')
  assert.notEqual(r.messages, msgs)
  // stage 2 fit it: the kept observations were cut, the run is not over budget
  assert.equal(r.overBudget, false)
  assert.ok(r.tokensAfter <= budget.usableTokens, `tokensAfter ${r.tokensAfter} must fit ${budget.usableTokens}`)
  const kept = r.messages.slice(-2).map((m) => m.content)
  assert.ok(kept.every((c) => c.length <= STAGE2_OBSERVATION_CHARS + TRUNCATION_MARKER_REF.length))
})

/* ---------------- C6: compaction preserves ---------------- */

check('C6 compaction: protected head and last two observations stay byte-identical', () => {
  const msgs = runFixture(8)
  const budget = contextBudget(8192, 1024, 2048) // usable 5120, threshold 3584
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget, divisor: 4 })
  assert.ok(r.compacted > 0, 'the fixture must trigger stage 1')
  // the protected head: system, history and prompt are byte-identical
  assert.equal(r.messages[0].content, msgs[0].content)
  assert.equal(r.messages[1].content, msgs[1].content)
  assert.equal(r.messages[2].content, msgs[2].content)
  assert.equal(r.messages[3].content, msgs[3].content)
  // the last two observations (indices n-2 and n-4, with their assistant pair) stay
  const n = msgs.length
  assert.equal(r.messages[n - 1].content, msgs[n - 1].content)
  assert.equal(r.messages[n - 3].content, msgs[n - 3].content) // the kept observation before them
  // the older observations are stubs with the tool name and the mark
  for (let i = PROTECTED_HEAD + 2; i <= n - 5; i += 2) {
    const c = r.messages[i].content
    if (!c.startsWith(OBSERVATION_PREFIX)) continue
    assert.ok(c.startsWith(`${OBSERVATION_PREFIX}read_document ${COMPACTED_MARK}:`), `stub header wrong: ${c.slice(0, 60)}`)
    // the plan says "at most ~220 chars": header 45 + line 160 + omission marker
    assert.ok(c.length <= 240, `stub too long: ${c.length}`)
    // the assistant before it keeps the tool name and the short path
    const a = r.messages[i - 1].content
    assert.ok(a.includes('"tool":"read_document"') && a.includes('"path":"f'), `tool call lost: ${a.slice(0, 60)}`)
  }
  // positive control: the input array was never mutated (the first stubbed
  // observation still carries its full body)
  assert.ok(msgs[PROTECTED_HEAD + 2].content.length > 1000)
  assert.ok(msgs[PROTECTED_HEAD + 2].content.startsWith(OBSERVATION_PREFIX) && !msgs[PROTECTED_HEAD + 2].content.includes(COMPACTED_MARK))
})

check('C6 compaction: a history entry that looks like an observation is never touched (review-1 R3)', () => {
  // the head is protected by index, not by content: a prior user turn that
  // starts with the observation prefix stays byte-identical
  const msgs = runFixture(6)
  msgs[1] = { role: 'user', content: `${OBSERVATION_PREFIX}read_document:\nprior turn text ${'h'.repeat(1200)}` }
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 })
  assert.ok(r.compacted > 0, 'the fixture must trigger stage 1')
  assert.equal(r.messages[1].content, msgs[1].content)
  // positive control: without the protected head the same entry is stubbed
  const bare = compactMessages(msgs, { protectedHead: 0, budget: contextBudget(8192, 1024, 2048), divisor: 4 })
  assert.ok(bare.messages[1].content.includes(COMPACTED_MARK), 'protectedHead 0 must expose the entry')
})

/* ---------------- C7: tool-call summary ---------------- */

check('C7 summarizeToolCall: long string args cut with the omitted count', () => {
  const raw = '{"tool": "write_report", "args": {"path": "r.md", "content": "' + 'R'.repeat(3900) + '"}}'
  const s = summarizeToolCall(raw)
  assert.ok(s.includes('"tool":"write_report"'), `tool name lost: ${s.slice(0, 60)}`)
  assert.ok(s.includes('"path":"r.md"'), `short arg lost: ${s.slice(0, 80)}`)
  assert.ok(s.includes(`... [${3900 - COMPACT_TOOLCALL_ARG_CHARS} chars omitted]`), `omitted count missing: ${s.slice(-40)}`)
  assert.ok(!s.includes('R'.repeat(COMPACT_TOOLCALL_ARG_CHARS + 1)), 'the long arg must be cut')
  // positive control: an unparsable reply is cut to 300 chars
  const prose = 'Sure! ' + 'I will write the report now, with a long prose explanation that never closes any brace. '.repeat(8)
  const cut = summarizeToolCall(prose)
  assert.equal(cut.length, 300)
  assert.equal(cut, prose.slice(0, 300))
  // a call with only short args keeps everything (re-serialized)
  const short = summarizeToolCall('{"tool": "list_files", "args": {"dir": "sub"}}')
  assert.equal(short, '{"tool":"list_files","args":{"dir":"sub"}}')
})

check('C7 summarizeObservation: the plan example format', () => {
  const content = `${OBSERVATION_PREFIX}read_document:\nContent of a.txt: first line\n${'z'.repeat(5421)}`
  const s = summarizeObservation(content)
  assert.ok(s.startsWith(`${OBSERVATION_PREFIX}read_document ${COMPACTED_MARK}: Content of a.txt: first line`), s.slice(0, 80))
  assert.ok(/\[\d+ chars omitted\]$/.test(s), s.slice(-30))
  // positive control: a content without the observation prefix still summarizes
  const plain = summarizeObservation('just some text\nsecond line')
  assert.ok(plain.startsWith(`${OBSERVATION_PREFIX}tool ${COMPACTED_MARK}: just some text`), plain)
})

/* ---------------- C8: idempotence + stage 2 ---------------- */

check('C8 compaction: compacting the output again changes nothing', () => {
  const msgs = runFixture(8)
  const opts = { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 }
  const r1 = compactMessages(msgs, opts)
  const r2 = compactMessages(r1.messages, opts)
  assert.deepEqual(r2.messages, r1.messages)
  assert.equal(r2.compacted, 0)
  assert.equal(r2.overBudget, false)
})

check('C8 compaction: a case that only fits after stage 2', () => {
  const msgs = runFixture(2)
  const budget = contextBudget(4096, 1024, 2048) // usable 1024: stage 1 keeps both (only 2)
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget, divisor: 4 })
  assert.equal(r.compacted, 2, 'stage 2 must cut the two kept observations')
  assert.equal(r.overBudget, false)
  assert.ok(r.tokensAfter <= budget.usableTokens, `tokensAfter ${r.tokensAfter}`)
  const obs = r.messages.filter((m) => m.role === 'user' && m.content.startsWith(OBSERVATION_PREFIX)).map((m) => m.content)
  assert.equal(obs.length, 2)
  assert.ok(obs.every((c) => c.length === STAGE2_OBSERVATION_CHARS + TRUNCATION_MARKER_REF.length && c.endsWith(TRUNCATION_MARKER_REF)), 'both kept observations must be cut with the shared marker')
})

check('C8 compaction: an impossible case returns overBudget true', () => {
  const msgs = [
    { role: 'system', content: 's'.repeat(5000) },
    { role: 'user', content: 'the prompt' },
    ...pair(1),
  ]
  const budget = contextBudget(4096, 1024, 2048) // usable 1024
  const r = compactMessages(msgs, { protectedHead: 1, budget, divisor: 4 })
  assert.equal(r.overBudget, true)
  assert.ok(r.tokensAfter > budget.usableTokens)
  // positive control: the same messages at the default window are not over budget
  const ok = compactMessages(msgs, { protectedHead: 1, budget: contextBudget(8192, 1024, 2048), divisor: 4 })
  assert.equal(ok.overBudget, false)
})

check('C8 compaction: an observation whose BODY contains the mark is still compacted (review-1 R1)', () => {
  // a log or a source file can contain the text '(compacted)'; only the stub
  // header marks an observation as already compacted
  const msgs = runFixture(5)
  const target = 5 // the first observation, after [system, h-user, h-assistant, prompt, assistant]
  msgs[target] = { role: 'user', content: `${OBSERVATION_PREFIX}read_document:\nContent of log.txt:\nline (compacted) ok\n${'y'.repeat(3000)}` }
  const r = compactMessages(msgs, { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 })
  assert.ok(r.messages[target].content.startsWith(`${OBSERVATION_PREFIX}read_document ${COMPACTED_MARK}:`), `not stubbed: ${r.messages[target].content.slice(0, 60)}`)
  assert.ok(r.messages[target].content.length < 300)
  // positive control: a real stub is left as it is
  const r2 = compactMessages(r.messages, { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 })
  assert.equal(r2.messages[target].content, r.messages[target].content)
})

check('C8 compaction: a stage-2 result compacted again counts nothing (review-1 R2)', () => {
  const msgs = runFixture(2)
  const opts = { protectedHead: PROTECTED_HEAD, budget: contextBudget(4096, 1024, 2048), divisor: 4 }
  const r1 = compactMessages(msgs, opts)
  assert.equal(r1.compacted, 2, 'positive control: the first call cuts the two kept observations')
  // a later turn still above usable (here: a longer protected head) enters
  // stage 2 again; the observations it already cut are not shortened twice
  const again = r1.messages.map((m, i) => (i === 0 ? { role: 'system', content: 's'.repeat(1500) } : m))
  const r2 = compactMessages(again, opts)
  assert.ok(estimateTokens(again, 4) > opts.budget.usableTokens, 'the fixture must enter stage 2')
  assert.deepEqual(r2.messages, again)
  assert.equal(r2.compacted, 0, 'an already cut observation is not a newly shortened message')
})

/* ================= row 29: summary compaction (plan §2.4 + §2.6) ================= */

check('C21a buildSummaryRequest: SUMMARY_PROMPT as system, one user message, previous block and items', () => {
  const items = ['user: goal', 'assistant: decided X', 'user: next step']
  // no previous summary: the block is omitted entirely
  const noPrev = buildSummaryRequest(null, items, 100000)
  assert.equal(noPrev.length, 2)
  assert.equal(noPrev[0].role, 'system')
  assert.equal(noPrev[0].content, SUMMARY_PROMPT, 'system message is SUMMARY_PROMPT verbatim')
  assert.equal(noPrev[1].role, 'user')
  assert.equal(noPrev[1].content, 'New material:\n' + items.join('\n'))
  assert.ok(!noPrev[1].content.includes('Previous summary:'), 'no previous block when there is none')
  // with a previous summary: kept whole, in front of the new material
  const prev = 'P'.repeat(200)
  const withPrev = buildSummaryRequest(prev, items, 100000)
  assert.equal(withPrev.length, 2)
  assert.equal(withPrev[1].content, `Previous summary:\n${prev}\n\nNew material:\n${items.join('\n')}`)
  // blank items and a blank previous are dropped
  const blank = buildSummaryRequest('   ', ['a', '  ', ''], 100000)
  assert.equal(blank[1].content, 'New material:\na')
})

check('C21b buildSummaryRequest: the whole request stays within maxChars, oldest item cut first', () => {
  const prev = 'P'.repeat(200)
  const items = ['A'.repeat(500), 'B'.repeat(100)]
  const prevBlock = `Previous summary:\n${prev}\n\n`
  const head = 'New material:\n'
  const overhead = SUMMARY_PROMPT.length + prevBlock.length + head.length
  const maxChars = overhead + 150 // room for 150 chars of items (601 before the cut)
  const req = buildSummaryRequest(prev, items, maxChars)
  const user = req[1].content
  // the previous summary is kept whole, in front
  assert.ok(user.startsWith(prevBlock + head), 'previous summary kept whole')
  const fitted = user.slice((prevBlock + head).length).split('\n')
  assert.equal(fitted.length, 2)
  // the oldest item gave up the excess and carries the truncation marker
  assert.equal(fitted[0].length, 49, 'oldest item cut to the budget')
  assert.ok(fitted[0].endsWith(TRUNCATION_MARKER_REF), 'cut item carries the shared marker')
  // the newest item is untouched
  assert.equal(fitted[1], 'B'.repeat(100))
  // the whole request (system + user) is within maxChars
  assert.ok(SUMMARY_PROMPT.length + user.length <= maxChars, `request ${SUMMARY_PROMPT.length + user.length} > ${maxChars}`)
  // an invalid maxChars cuts nothing (plan §2.6 item 4 edge)
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const full = buildSummaryRequest(null, items, bad)
    assert.equal(full[1].content, head + items.join('\n'), `maxChars ${bad} must cut nothing`)
  }
})

check('C21c cleanSummary: fences and a leading "Summary:" go, empty or non-text is null, cut at 3000', () => {
  // a leading "Summary:" label goes; the rest of the line stays
  assert.equal(cleanSummary('Summary: the goal is X'), 'the goal is X')
  assert.equal(cleanSummary('summary:  rest'), 'rest')
  // a label-only first line goes with the line
  assert.equal(cleanSummary('Summary:\n- a\n- b'), '- a\n- b')
  // fence marker lines go, the content inside stays
  assert.equal(cleanSummary('```\n- a\n- b\n```'), '- a\n- b')
  assert.equal(cleanSummary('```text\nkeep\n```'), 'keep')
  // empty, whitespace-only and non-text answers are null
  assert.equal(cleanSummary(''), null)
  assert.equal(cleanSummary('   \n  '), null)
  assert.equal(cleanSummary('Summary:\n'), null, 'positive control: a label-only answer leaves nothing')
  assert.equal(cleanSummary(null), null)
  assert.equal(cleanSummary(42), null)
  assert.equal(cleanSummary({}), null)
  // a JSON answer or a refusal is kept as text when non-empty (plan §2.4 edge)
  assert.equal(cleanSummary('{"a":1}'), '{"a":1}')
  // cut at SUMMARY_MAX_CHARS with the shared marker
  const long = 'x'.repeat(SUMMARY_MAX_CHARS + 500)
  const cut = cleanSummary(long)
  assert.equal(cut.length, SUMMARY_MAX_CHARS + TRUNCATION_MARKER_REF.length)
  assert.ok(cut.endsWith(TRUNCATION_MARKER_REF))
  // a text exactly at the cap is not cut
  assert.equal(cleanSummary('y'.repeat(SUMMARY_MAX_CHARS)).length, SUMMARY_MAX_CHARS)
})

check('C22a selectForSessionSummary: last SESSION_KEEP_RECENT kept out, items under buildHistory rules', () => {
  const msgs = [
    { kind: 'text', role: 'user', text: 'first question' },
    { kind: 'text', role: 'agent', text: 'first answer' },
    { kind: 'run', status: 'done', answer: 'run answer', artifacts: [{ path: '/tmp/a/b/report.txt' }] },
    { kind: 'run', status: 'stopped' },
    { kind: 'result' },
    { kind: 'text', role: 'user', text: 'recent one' },
    { kind: 'text', role: 'agent', text: 'recent two' },
    { kind: 'text', role: 'user', text: 'recent three' },
    { kind: 'text', role: 'agent', text: 'recent four' },
  ]
  const sel = selectForSessionSummary(msgs, null)
  // upTo = length - SESSION_KEEP_RECENT: the last 4 messages are never covered
  assert.equal(sel.upTo, msgs.length - SESSION_KEEP_RECENT)
  assert.deepEqual(sel.items, [
    'user: first question',
    'assistant: first answer',
    'assistant: run answer\n[files written by this run: report.txt]',
  ], 'stopped run and demo result are covered but give no item')
  // a previous coverage starts the items after it, upTo never goes back
  const sel2 = selectForSessionSummary(msgs, { text: 'old', coveredCount: 2, createdAt: 0, source: 'auto' })
  assert.equal(sel2.upTo, msgs.length - SESSION_KEEP_RECENT)
  assert.deepEqual(sel2.items, ['assistant: run answer\n[files written by this run: report.txt]'])
  // a summary that already covers everything leaves nothing new to cover
  const sel3 = selectForSessionSummary(msgs, { text: 'old', coveredCount: msgs.length, createdAt: 0, source: 'auto' })
  assert.equal(sel3.upTo, msgs.length)
  assert.deepEqual(sel3.items, [])
  // fewer messages than SESSION_KEEP_RECENT: nothing to cover (caller answers 'nothing')
  const short = msgs.slice(0, 3)
  const sel4 = selectForSessionSummary(short, null)
  assert.equal(sel4.upTo, 0)
  assert.deepEqual(sel4.items, [])
  // positive control: a corrupted coveredCount (larger than the list) clears
  // the summary, coverage restarts from 0 (plan §2.6 item 1)
  const sel5 = selectForSessionSummary(msgs, { text: 'old', coveredCount: msgs.length + 1, createdAt: 0, source: 'auto' })
  assert.equal(sel5.upTo, msgs.length - SESSION_KEEP_RECENT)
  assert.equal(sel5.items.length, 3, 'coverage restarted from 0')
  // sessionItems alone: the run answer with its files line, done runs only
  assert.deepEqual(sessionItems(msgs, 2, 5), [
    'assistant: run answer\n[files written by this run: report.txt]',
  ])
  // a done run whose answer equals its error carries no knowledge
  const errRun = [{ kind: 'run', status: 'done', answer: 'boom', error: 'boom' }]
  assert.deepEqual(sessionItems(errRun, 0, 1), [])
})

check('C22c selectForSessionSummary: the first uncovered message is a user message (review 1)', () => {
  const u = (t) => ({ kind: 'text', role: 'user', text: t })
  const a = (t) => ({ kind: 'text', role: 'agent', text: t })
  // 7 messages: length - 4 = 3 would leave the answer a2 first among the
  // uncovered ones, and sanitizeHistory would drop it: the boundary moves back
  const msgs = [u('q1'), a('a1'), u('q2'), a('a2'), u('q3'), a('a3'), u('q4')]
  const sel = selectForSessionSummary(msgs, null)
  assert.equal(sel.upTo, 2)
  assert.deepEqual(sel.items, ['user: q1', 'assistant: a1'])
  // nothing but answers after the previous coverage: nothing to cover
  const sel2 = selectForSessionSummary([u('q'), a('x'), a('y'), a('z'), a('w'), a('v')], { text: 'p', coveredCount: 1, createdAt: 0, source: 'auto' })
  assert.equal(sel2.upTo, 1)
  assert.deepEqual(sel2.items, [])
})

check('C22b applySessionSummary: block in front of the first entry, never two users adjacent', () => {
  const history = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
  ]
  // non-empty history: merged into the first (user) entry, prompt appended
  const region = applySessionSummary(history, 'the text', 'current prompt')
  assert.equal(region.length, 3)
  assert.equal(region[0].role, 'user')
  assert.equal(region[0].content, `${SUMMARY_HISTORY_PREFIX}\nthe text\n\nq1`)
  assert.equal(region[1].content, 'a1')
  assert.equal(region[2].role, 'user')
  assert.equal(region[2].content, 'current prompt')
  // no two adjacent user messages anywhere in the region
  for (let i = 1; i < region.length; i++) {
    assert.ok(!(region[i - 1].role === 'user' && region[i].role === 'user'), 'two user messages adjacent')
  }
  // empty history: the block goes in front of the prompt, in ONE user message
  const solo = applySessionSummary([], 'the text', 'current prompt')
  assert.equal(solo.length, 1)
  assert.equal(solo[0].role, 'user')
  assert.equal(solo[0].content, `${SUMMARY_HISTORY_PREFIX}\nthe text\n\ncurrent prompt`)
  // a blank summary leaves the region as [history, prompt]
  const blank = applySessionSummary(history, '   ', 'current prompt')
  assert.equal(blank.length, 3)
  assert.equal(blank[0].content, 'q1')
  // no prompt given: the merged history alone
  const noPrompt = applySessionSummary(history, 'the text')
  assert.equal(noPrompt.length, 2)
  assert.equal(noPrompt[0].content, `${SUMMARY_HISTORY_PREFIX}\nthe text\n\nq1`)
  // positive control: a first entry that is not user gets the block as its own
  // entry in front (sanitizeHistory normally makes the first entry user)
  const odd = applySessionSummary([{ role: 'assistant', content: 'a1' }], 'the text')
  assert.equal(odd[0].role, 'user')
  assert.equal(odd[0].content, `${SUMMARY_HISTORY_PREFIX}\nthe text`)
  assert.equal(odd[1].content, 'a1')
  // normalizeSummaryField: string, trimmed, cut at SUMMARY_MAX_CHARS, blank -> null
  assert.equal(normalizeSummaryField('  hi  '), 'hi')
  assert.equal(normalizeSummaryField('   '), null)
  assert.equal(normalizeSummaryField(null), null)
  assert.equal(normalizeSummaryField(42), null)
  const norm = normalizeSummaryField('z'.repeat(SUMMARY_MAX_CHARS + 10))
  assert.equal(norm.length, SUMMARY_MAX_CHARS + TRUNCATION_MARKER_REF.length)
})

await checkAsync('C23 compactWithNotes: one call with the stubbed observations, notes in the system message', async () => {
  const msgs = runFixture(5)
  const opts = { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 }
  const deps = { observationsToStub, compactMessages }
  // positive control first: the stub set is what observationsToStub reports
  const stubSet = observationsToStub(msgs, opts)
  assert.ok(stubSet.length > 0, 'the fixture must produce a stub set')
  assert.deepEqual(stubSet, [5, 7, 9], 'the last KEEP_FULL_OBSERVATIONS stay full')

  const notesState = { baseSystem: msgs[0].content, notes: null, calls: 0 }
  const requests = []
  const summarize = async (req) => { requests.push(req); return 'notes bullet one\nnotes bullet two' }
  const r = await compactWithNotes(msgs, opts, notesState, summarize, deps)

  // summarize called exactly once, with the summary request shape
  assert.equal(requests.length, 1)
  assert.equal(requests[0].length, 2)
  assert.equal(requests[0][0].role, 'system')
  assert.equal(requests[0][0].content, SUMMARY_PROMPT)
  assert.equal(requests[0][1].role, 'user')
  // the request carries the stubbed observations and the tool calls before them
  const userMsg = requests[0][1].content
  assert.ok(userMsg.startsWith('New material:\n'))
  assert.ok(userMsg.includes('user: ' + OBSERVATION_PREFIX), 'stubbed observations are in the items')
  assert.ok(userMsg.includes('Content of f3.txt'), 'the last stubbed observation is in')
  assert.ok(!userMsg.includes('Content of f4.txt'), 'the kept-full observations are NOT summarized')
  assert.ok(userMsg.includes('"path":"f1.txt"'), 'the tool call before a stubbed observation is in')
  // the notes land in the state and in the system message, replaced not appended
  assert.equal(notesState.notes, 'notes bullet one\nnotes bullet two')
  assert.equal(notesState.calls, 1)
  assert.equal(r.summaryFailed, false)
  assert.ok(r.messages[0].content.startsWith(msgs[0].content + '\n\n' + NOTES_BLOCK_HEADER + '\n'), 'notes block in the system message')
  assert.ok(r.messages[0].content.endsWith('notes bullet one\nnotes bullet two'))
  assert.equal(r.messages[0].content.split(NOTES_BLOCK_HEADER).length, 2, 'the block is replaced, never appended twice')
  // deterministic compaction still ran: the stubbed observations are stubs
  assert.ok(r.compacted > 0)
  for (const i of stubSet) {
    assert.ok(r.messages[i].content.includes(COMPACTED_MARK), `observation ${i} stubbed`)
  }
  // a second compaction on the result makes no new call (the stub set is gone)
  const r2 = await compactWithNotes(r.messages, opts, notesState, summarize, deps)
  assert.equal(requests.length, 1, 'no second summary call')
  assert.ok(r2.messages[0].content.includes(NOTES_BLOCK_HEADER), 'notes persist in the system message')

  // a mid-run round with existing notes passes them as the previous summary
  const mid = { baseSystem: msgs[0].content, notes: 'old notes', calls: 1 }
  const reqs2 = []
  const r3 = await compactWithNotes(runFixture(5), opts, mid, async (req) => { reqs2.push(req); return 'new notes' }, deps)
  assert.equal(reqs2.length, 1)
  assert.ok(reqs2[0][1].content.startsWith('Previous summary:\nold notes\n\nNew material:\n'), 'previous notes passed whole')
  assert.equal(mid.notes, 'new notes')
  assert.equal(r3.summaryFailed, false)
})

await checkAsync('C23b compactWithNotes positive control: a failing summarizer keeps the stubs and the previous notes', async () => {
  const msgs = runFixture(5)
  const opts = { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 }
  const deps = { observationsToStub, compactMessages }
  const stubSet = observationsToStub(msgs, opts)

  // a throwing summarizer: summaryFailed, no notes, stubs still in place
  const st1 = { baseSystem: msgs[0].content, notes: null, calls: 0 }
  const r1 = await compactWithNotes(msgs, opts, st1, async () => { throw new Error('engine down') }, deps)
  assert.equal(r1.summaryFailed, true)
  assert.equal(st1.notes, null, 'no notes written from a failure')
  assert.equal(st1.calls, 1, 'the call was made (and counted)')
  for (const i of stubSet) assert.ok(r1.messages[i].content.includes(COMPACTED_MARK), 'stub kept')
  assert.equal(r1.messages[0].content, msgs[0].content, 'no notes block without notes')

  // an empty / whitespace / null answer is a failure too
  for (const bad of ['', '   ', null]) {
    const st = { baseSystem: msgs[0].content, notes: null, calls: 0 }
    const r = await compactWithNotes(msgs, opts, st, async () => bad, deps)
    assert.equal(r.summaryFailed, true, `answer ${JSON.stringify(bad)} must fail`)
  }

  // previous notes survive a failure and stay in the system message
  const st2 = { baseSystem: msgs[0].content, notes: 'keep me', calls: 0 }
  const r2 = await compactWithNotes(msgs, opts, st2, async () => null, deps)
  assert.equal(r2.summaryFailed, true)
  assert.equal(st2.notes, 'keep me', 'previous notes kept')
  assert.ok(r2.messages[0].content.includes(NOTES_BLOCK_HEADER + '\nkeep me'))
})

await checkAsync('C24 the run makes at most SUMMARY_MAX_CALLS_PER_RUN summary calls, the rest deterministic', async () => {
  const opts = { protectedHead: PROTECTED_HEAD, budget: contextBudget(8192, 1024, 2048), divisor: 4 }
  const deps = { observationsToStub, compactMessages }
  const notesState = { baseSystem: 's'.repeat(450), notes: null, calls: 0 }
  let callCount = 0
  const summarize = async () => { callCount += 1; return `summary ${callCount}` }

  // five rounds, each with a fresh fixture (so every round has a stub set)
  const results = []
  for (let round = 0; round < 5; round++) {
    results.push(await compactWithNotes(runFixture(5), opts, notesState, summarize, deps))
  }
  // exactly the cap was reached, no more
  assert.equal(callCount, SUMMARY_MAX_CALLS_PER_RUN, `expected ${SUMMARY_MAX_CALLS_PER_RUN} calls, got ${callCount}`)
  assert.equal(notesState.calls, SUMMARY_MAX_CALLS_PER_RUN)
  // the first rounds got their notes; the rounds past the cap are deterministic
  assert.equal(results[0].summaryFailed, false)
  assert.equal(results[1].summaryFailed, false)
  assert.equal(results[2].summaryFailed, false)
  assert.equal(results[3].summaryFailed, false, 'a round past the cap is not a failure')
  assert.equal(results[4].summaryFailed, false)
  for (const r of results) {
    assert.ok(r.compacted > 0, 'deterministic compaction ran in every round')
    for (const i of observationsToStub(runFixture(5), opts)) {
      assert.ok(r.messages[i].content.includes(COMPACTED_MARK), 'stub in place')
    }
  }
  // the system message carries the last notes, once
  assert.ok(results[4].messages[0].content.includes(NOTES_BLOCK_HEADER + '\nsummary 3'))
  assert.ok(!results[4].messages[0].content.includes('summary 1'), 'replaced, not appended')
  // a sixth round makes no further call
  const before = callCount
  await compactWithNotes(runFixture(5), opts, notesState, summarize, deps)
  assert.equal(callCount, before, 'no call past the cap')
})

/* ================= row 09: dynamic plan and self-verification (plan §3.1) ================= */

check('C9 validatePlanArgs: a valid 3-step plan passes, statuses normalized', () => {
  const r = validatePlanArgs({ steps: [
    { id: 's1', label: 'Read the files', status: 'done' },
    { id: 's2', label: 'Extract', status: 'running' },
    { id: 's3', label: 'Write' },
  ] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.steps, [
    { id: 's1', label: 'Read the files', status: 'done' },
    { id: 's2', label: 'Extract', status: 'running' },
    // missing status -> pending (plan 3.1)
    { id: 's3', label: 'Write', status: 'pending' },
  ])
  // the label is trimmed and cut at PLAN_LABEL_MAX, the id accepts the pattern
  assert.equal(PLAN_ID_PATTERN.test('a-b_C9'), true)
  assert.equal(PLAN_ID_PATTERN.test('a b'), false)
  const long = validatePlanArgs({ steps: [{ id: 'x', label: `  ${'L'.repeat(PLAN_LABEL_MAX + 30)}  ` }] })
  assert.equal(long.ok, true)
  assert.equal(long.steps[0].label, 'L'.repeat(PLAN_LABEL_MAX))
  // exactly PLAN_MAX_STEPS steps pass, one fewer than the cap is not rejected
  const atCap = validatePlanArgs({ steps: Array.from({ length: PLAN_MAX_STEPS }, (_, i) => ({ id: `s${i}`, label: `step ${i}` })) })
  assert.equal(atCap.ok, true)
})

check('C9 validatePlanArgs: every rule violation is ok:false naming the first problem (positive controls)', () => {
  const bad = (args, re) => {
    const r = validatePlanArgs(args)
    assert.equal(r.ok, false, `expected ok:false for ${JSON.stringify(args)}`)
    assert.ok(re.test(r.error), `error "${r.error}" does not name the problem`)
    return r
  }
  // 0 steps and 11 steps
  bad({ steps: [] }, /at least 1 step/)
  bad({ steps: Array.from({ length: PLAN_MAX_STEPS + 1 }, (_, i) => ({ id: `s${i}`, label: 'x' })) }, /at most 10 steps/)
  bad({}, /steps must be an array/)
  bad({ steps: 'nope' }, /steps must be an array/)
  // duplicate ids
  bad({ steps: [{ id: 's1', label: 'a' }, { id: 's1', label: 'b' }] }, /duplicate id "s1"/)
  // id with a space (and other pattern violations)
  bad({ steps: [{ id: 'my step', label: 'a' }] }, /id must be/)
  bad({ steps: [{ id: `${'x'.repeat(25)}`, label: 'a' }] }, /id must be/)
  bad({ steps: [{ label: 'no id' }] }, /id must be/)
  // blank label
  bad({ steps: [{ id: 's1', label: '   ' }] }, /label must be a non-blank string/)
  bad({ steps: [{ id: 's1', label: 42 }] }, /label must be a non-blank string/)
  // unknown status
  bad({ steps: [{ id: 's1', label: 'a', status: 'skipped' }] }, /status must be one of pending, running, done, failed/)
  // two running
  bad({ steps: [{ id: 's1', label: 'a', status: 'running' }, { id: 's2', label: 'b', status: 'running' }] }, /at most one step may be running/)
  // a non-object step
  bad({ steps: ['s1'] }, /must be an object/)
  // the FIRST problem is named, not a later one
  const first = bad({ steps: [{ id: 's1', label: '' }, { id: 's1', label: 'b' }] }, /label must be a non-blank string/)
  assert.ok(!first.error.includes('duplicate'))
})

check('C10 plan helpers: initialPlan labels, activeStepId order, renderPlanBlock markers', () => {
  // initialPlan('files') equals today's four labels, the first one running
  const files = initialPlan('files', false)
  assert.deepEqual(files.map((s) => s.label), ['Scan the folder', 'Plan the changes', 'Apply the changes', 'Report the result'])
  assert.deepEqual(files.map((s) => s.id), ['s1', 's2', 's3', 's4'])
  assert.deepEqual(files.map((s) => s.status), ['running', 'pending', 'pending', 'pending'])
  // the chat labels follow the attached files like planSteps did
  assert.deepEqual(initialPlan('chat', true).map((s) => s.label), ['Review the attached files', 'Compose the answer'])
  assert.deepEqual(initialPlan('chat', false).map((s) => s.label), ['Understand the request', 'Compose the answer'])
  assert.deepEqual(initialPlan('docs', false).map((s) => s.label), ['Read the documents', 'Extract the information', 'Write the summary'])
  assert.deepEqual(initialPlan('media', false).map((s) => s.label), ['Inspect the media files', 'Prepare the output'])
  // row 40: the code mode - inspect, read, change, verify
  assert.deepEqual(initialPlan('code', false).map((s) => s.label), ['Inspect the project tree', 'Read the relevant files', 'Apply the change', 'Verify the result'])
  // activeStepId: first running > first pending > the last
  const plan = [
    { id: 'a', label: 'done one', status: 'done' },
    { id: 'b', label: 'running one', status: 'running' },
    { id: 'c', label: 'pending one', status: 'pending' },
  ]
  assert.equal(activeStepId(plan), 'b')
  assert.equal(activeStepId([
    { id: 'a', label: 'x', status: 'done' },
    { id: 'c', label: 'y', status: 'pending' },
  ]), 'c')
  assert.equal(activeStepId([
    { id: 'a', label: 'x', status: 'done' },
    { id: 'b', label: 'y', status: 'failed' },
  ]), 'b', 'all terminal: the last step')
  // a missing status reads as pending for the attribution
  assert.equal(activeStepId([{ id: 'a', label: 'x' }]), 'a')
  // renderPlanBlock: the exact format of plan 3.1 with all four markers
  const block = renderPlanBlock([
    { id: 's1', label: 'Read the files', status: 'done' },
    { id: 's2', label: 'Extract it', status: 'running' },
    { id: 's3', label: 'Write it', status: 'pending' },
    { id: 's4', label: 'Give up', status: 'failed' },
  ])
  assert.equal(block, [
    'Current plan (keep it updated with update_plan):',
    '[x] s1 Read the files',
    '[>] s2 Extract it',
    '[ ] s3 Write it',
    '[!] s4 Give up',
  ].join('\n'))
  // positive control: the markers are not decorative - each maps to a state
  assert.ok(block.includes('[x]') && block.includes('[>]') && block.includes('[ ]') && block.includes('[!]'))
  assert.ok(!block.includes('[x] s2'), 'a running step never renders as done')
  // the tool lists the tracker and the nudge live on
  // row 40: write_file joins MUTATING_TOOLS, read_file and search_code join
  // VERIFYING_TOOLS (README.md row 40)
  // row 64: export_document creates a file, so it is mutating too
  assert.deepEqual(MUTATING_TOOLS, ['edit_file', 'write_file', 'write_report', 'export_document', 'move_file', 'rename_file', 'run_shell'])
  assert.deepEqual(VERIFYING_TOOLS, ['read_document', 'list_files', 'search_in_documents', 'extract_table', 'read_file', 'search_code'])
  assert.ok(VERIFY_NUDGE.startsWith('VERIFY FIRST:'))
})

check('C11 VerificationTracker: the plan 3.1 table, every row', () => {
  // write -> answer: nudge, then accept (the nudge happens at most once)
  const t1 = new VerificationTracker()
  t1.afterTool('write_report', true)
  assert.equal(t1.beforeAnswer(), 'nudge')
  assert.equal(t1.beforeAnswer(), 'accept')
  // write -> read -> answer: accept (the read verified it)
  const t2 = new VerificationTracker()
  t2.afterTool('write_report', true)
  t2.afterTool('read_document', true)
  assert.equal(t2.beforeAnswer(), 'accept')
  // rejected write -> answer: accept (executed false changes nothing)
  const t3 = new VerificationTracker()
  t3.afterTool('edit_file', false)
  assert.equal(t3.beforeAnswer(), 'accept')
  // a FAILED write (ok false) also arms nothing
  const t3b = new VerificationTracker()
  t3b.afterTool('move_file', false)
  assert.equal(t3b.beforeAnswer(), 'accept')
  // edit -> run_shell -> answer: accept (a shell call over another tool's
  // change is the test command: cleared, not re-armed)
  const t4 = new VerificationTracker()
  t4.afterTool('edit_file', true)
  t4.afterTool('run_shell', true)
  assert.equal(t4.beforeAnswer(), 'accept')
  // run_shell -> answer: nudge (with nothing unverified it arms like any
  // mutating tool)
  const t5 = new VerificationTracker()
  t5.afterTool('run_shell', true)
  assert.equal(t5.beforeAnswer(), 'nudge')
  // read-only run: accept
  const t6 = new VerificationTracker()
  t6.afterTool('read_document', true)
  t6.afterTool('list_files', true)
  t6.afterTool('search_in_documents', true)
  t6.afterTool('extract_table', true)
  assert.equal(t6.beforeAnswer(), 'accept')
  // update_plan, fetch_url and the memory tools never change the state
  const t7 = new VerificationTracker()
  for (const name of ['update_plan', 'fetch_url', 'remember_fact', 'forget_fact']) t7.afterTool(name, true)
  assert.equal(t7.beforeAnswer(), 'accept')
  t7.afterTool('write_report', true)
  for (const name of ['update_plan', 'fetch_url', 'remember_fact', 'forget_fact']) t7.afterTool(name, true)
  assert.equal(t7.beforeAnswer(), 'nudge', 'a neutral tool does not clear an unverified change')
  // a verifying tool over nothing changes nothing either
  const t8 = new VerificationTracker()
  t8.afterTool('read_document', true)
  assert.equal(t8.beforeAnswer(), 'accept')
  // positive control: the tracker is per run - a fresh instance starts clean,
  // and the nudge of one run never suppresses the arming of another
  const a = new VerificationTracker()
  a.afterTool('write_report', true)
  assert.equal(a.beforeAnswer(), 'nudge')
  const b = new VerificationTracker()
  b.afterTool('write_report', true)
  assert.equal(b.beforeAnswer(), 'nudge')
})

// review 1 of row 09: the renderer folding of plan 3.2 + 3.4 items 3-4,
// which V19 covers only through the real app. agentView.ts imports types
// only, so it loads here like the pure modules above.
const { applyAgentEvent: foldAgentEvent } = await import('../src/renderer/src/agentView.ts')

check('C11b agentView under a model plan: unknown ids, ok/failed step_end, plan updates keep timing, finalize', () => {
  const r = 'review09-model'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: initialPlan('files', false), source: 'initial' })
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's1', ts: 0 })
  let v = foldAgentEvent(r, { kind: 'plan', runId: r, source: 'model', steps: [
    { id: 'p1', label: 'Read', status: 'running' },
    { id: 'p2', label: 'Write', status: 'pending' },
    { id: 'p3', label: 'Check', status: 'failed' },
  ] })
  assert.equal(v.planSource, 'model')
  assert.deepEqual(v.steps.map((s) => s.state), ['active', 'pending', 'stopped'], 'running/pending/failed map to active/pending/stopped')
  // an id the model plan does not know creates no row (plan 3.4 item 3)
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's2', ts: 10 })
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's2', ts: 20, ok: true, detail: 'x' })
  assert.equal(v.steps.length, 3, 'an unknown step id added a row')
  // an ok step_end changes only timing and detail (plan 3.4 item 4)
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 1000 })
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p1', ts: 3000, ok: true, detail: 'read_document done' })
  assert.equal(v.steps[0].state, 'active', 'an ok step_end finalized a step under a model plan')
  assert.equal(v.steps[0].durS, '2.0s')
  // a plan update keeps the timing and detail of the steps it keeps
  v = foldAgentEvent(r, { kind: 'plan', runId: r, source: 'model', steps: [
    { id: 'p1', label: 'Read', status: 'running' },
    { id: 'p2', label: 'Write', status: 'pending' },
    { id: 'p3', label: 'Check', status: 'failed' },
  ] })
  assert.equal(v.steps[0].durS, '2.0s', 'the plan update wiped the step duration')
  assert.equal(v.steps[0].detail, 'read_document done', 'the plan update wiped the step detail')
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 4000 })
  v = foldAgentEvent(r, { kind: 'plan', runId: r, source: 'model', steps: [
    { id: 'p1', label: 'Read', status: 'done' },
    { id: 'p2', label: 'Write', status: 'running' },
    { id: 'p3', label: 'Check', status: 'failed' },
  ] })
  assert.equal(v.steps[0].state, 'done')
  assert.equal(v.steps[0].durS, '2.0s', 'the plan update wiped the step duration')
  // the update_plan turn's step_start set the transient 'running...'; a step
  // the plan marks done never keeps it
  assert.notEqual(v.steps[0].detail, 'running...', 'a done step kept the transient running...')
  assert.equal(v.steps[2].state, 'stopped')
  // a failed step_end still marks the step stopped (plan 3.4 item 4)
  v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p2', ts: 5000, ok: false, detail: 'step timeout' })
  assert.equal(v.steps[1].state, 'stopped')
  // done: failed steps stay stopped, nothing pending/active is left
  v = foldAgentEvent(r, { kind: 'done', runId: r, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Step timeout' })
  assert.deepEqual(v.steps.map((s) => s.state), ['done', 'stopped', 'stopped'])
  // positive control: under the initial plan an ok step_end still decides the
  // state and an unknown id still gets its row, as before row 09
  const q = 'review09-initial'
  foldAgentEvent(q, { kind: 'plan', runId: q, steps: initialPlan('docs', false), source: 'initial' })
  foldAgentEvent(q, { kind: 'step_start', runId: q, stepId: 's1', ts: 0 })
  let w = foldAgentEvent(q, { kind: 'step_end', runId: q, stepId: 's1', ts: 1, ok: true })
  assert.equal(w.steps[0].state, 'done')
  // row 48 part 8 (review 1, R1): tool turns are never stepper items - an
  // unknown id under the initial plan folds into the plan's LAST step (it
  // turns active) instead of growing a row
  const before = w.steps.length
  w = foldAgentEvent(q, { kind: 'step_start', runId: q, stepId: 's9', ts: 2 })
  assert.equal(w.steps.length, before)
  assert.equal(w.steps[before - 1].state, 'active')
})

check('C11c agentView: the undo state folds in on every terminal done, on stopped and on fatal error (row 10 §4.5 item 3)', () => {
  // a terminal done carries canUndo/shellRan
  const r = 'row10-fold'
  foldAgentEvent(r, { kind: 'plan', runId: r, steps: initialPlan('files', false), source: 'initial' })
  let v = foldAgentEvent(r, { kind: 'done', runId: r, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Done.', canUndo: true, shellRan: true })
  assert.equal(v.status, 'done')
  assert.equal(v.canUndo, true)
  assert.equal(v.shellRan, true)
  // a stopped run (done with the stopped note) carries it too
  const t = 'row10-fold-stopped'
  foldAgentEvent(t, { kind: 'plan', runId: t, steps: initialPlan('files', false), source: 'initial' })
  let s = foldAgentEvent(t, { kind: 'done', runId: t, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Stopped by user.', canUndo: true, shellRan: false })
  assert.equal(s.status, 'stopped')
  assert.equal(s.canUndo, true)
  // a fatal error carries it too
  const q = 'row10-fold-err'
  foldAgentEvent(q, { kind: 'plan', runId: q, steps: initialPlan('files', false), source: 'initial' })
  let w = foldAgentEvent(q, { kind: 'error', runId: q, message: 'Agent loop crashed: x', fatal: true, canUndo: true, shellRan: false })
  assert.equal(w.status, 'error')
  assert.equal(w.canUndo, true)
  assert.equal(w.shellRan, false)
  // positive controls: events WITHOUT the fields fold in false, and a
  // non-fatal error never finalizes the run nor touches the undo state
  const z = 'row10-fold-nf'
  foldAgentEvent(z, { kind: 'plan', runId: z, steps: initialPlan('files', false), source: 'initial' })
  let u = foldAgentEvent(z, { kind: 'error', runId: z, message: 'transient', fatal: false })
  assert.equal(u.status, 'running', 'a non-fatal error finalized the run')
  assert.equal(u.canUndo, false)
  u = foldAgentEvent(z, { kind: 'done', runId: z, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Done.' })
  assert.equal(u.canUndo, false)
  assert.equal(u.shellRan, false)
})

/* ---------------- row 10: C12-C17, checkpoints and undo (§4 + §4.5) ---------------- */

// checkpoints.ts imports only node builtins and a type from src/shared/, so
// the registerHooks pattern above resolves it like the rest.
const {
  UNDO_DIR, UNDO_KEEP_RUNS, UNDO_MAX_FILE_BYTES, RUN_ID_PATTERN,
  RunCheckpoint, undoDir, isInternalPath, undoRun, pruneUndo,
} = await import('../src/main/domains/safety/internal/checkpoints.ts')
const nodeFs = await import('node:fs')
const nodeFsPromises = await import('node:fs/promises')
const nodeOs = await import('node:os')
const nodePath = await import('node:path')
const { randomUUID } = await import('node:crypto')

const newRunId = () => `run-${randomUUID()}`
const existsAsync = async (p) => {
  try { await nodeFsPromises.access(p); return true } catch { return false }
}
const readManifest = async (wf, rid) =>
  JSON.parse(await nodeFsPromises.readFile(nodePath.join(wf, '.purr', 'undo', rid, 'manifest.json'), 'utf8'))

/** A fresh temporary work folder, removed by the caller. */
async function tmpWork(tag) {
  return nodeFsPromises.mkdtemp(nodePath.join(nodeOs.tmpdir(), `purr-c10-${tag}-`))
}

await checkAsync('C12 checkpoint edit round trip: beforeWrite + write + afterWrite, undoRun restores the original bytes', async () => {
  const wf = await tmpWork('c12')
  try {
    const a = nodePath.join(wf, 'a.txt')
    await nodeFsPromises.writeFile(a, 'original\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf, rid)
    await c.beforeWrite(a)
    await nodeFsPromises.writeFile(a, 'edited\n')
    await c.afterWrite(a)
    await c.commit()
    // the manifest lives under <workFolder>/.purr/undo/<runId>/ (§4.1)
    const manifest = await readManifest(wf, rid)
    assert.equal(manifest.version, 1)
    assert.equal(manifest.runId, rid)
    assert.equal(manifest.entries.length, 1)
    assert.equal(manifest.entries[0].op, 'edit')
    assert.equal(manifest.entries[0].path, 'a.txt')
    assert.equal(manifest.entries[0].backup, 'files/1.bak')
    assert.equal(manifest.shellRan, false)
    assert.equal(await nodeFsPromises.readFile(nodePath.join(undoDir(wf, rid), 'files', '1.bak'), 'utf8'), 'original\n')
    const res = await undoRun(wf, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 1)
    assert.deepEqual(res.skipped, [])
    // the original bytes are back
    assert.equal(await nodeFsPromises.readFile(a, 'utf8'), 'original\n')
    // the manifest has undoneAt
    assert.equal(typeof (await readManifest(wf, rid)).undoneAt, 'number')
    // positive control: the restore is not unconditional - a second undo of
    // the same run is refused, and an undone run cannot be re-applied
    const again = await undoRun(wf, rid)
    assert.equal(again.ok, false)
    assert.equal(again.error, 'This run was already undone.')
    assert.equal(await nodeFsPromises.readFile(a, 'utf8'), 'original\n', 'the refused undo touched the file')
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
})

await checkAsync('C13 create undo: a created report is moved to removed/, gone from the work folder, content intact there', async () => {
  const wf = await tmpWork('c13')
  try {
    const report = nodePath.join(wf, 'report.md')
    const rid = newRunId()
    const c = new RunCheckpoint(wf, rid)
    await c.beforeWrite(report) // the file does not exist yet -> create entry
    await nodeFsPromises.writeFile(report, '# report\ncreated by the run\n')
    await c.afterWrite(report)
    await c.commit()
    const manifest = await readManifest(wf, rid)
    assert.equal(manifest.entries[0].op, 'create')
    assert.equal(manifest.entries[0].path, 'report.md')
    const res = await undoRun(wf, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 1)
    // gone from the work folder, but NEVER deleted (§4.3)
    assert.equal(await existsAsync(report), false)
    const removedDir = nodePath.join(wf, '.purr', 'undo', rid, 'removed')
    assert.deepEqual(await nodeFsPromises.readdir(removedDir), ['1-report.md'])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(removedDir, '1-report.md'), 'utf8'), '# report\ncreated by the run\n')
    // positive control: a create entry whose file is missing after the run is
    // counted as done ('already removed'), not an error
    const rid2 = newRunId()
    const c2 = new RunCheckpoint(wf, rid2)
    await c2.beforeWrite(nodePath.join(wf, 'gone.md'))
    // no write at all: afterWrite drops the empty create entry (§4.5 item 2)
    await c2.afterWrite(nodePath.join(wf, 'gone.md'))
    await c2.commit()
    const m2 = await readManifest(wf, rid2)
    assert.equal(m2.entries.length, 0, 'a create entry whose file does not exist was not dropped')
    // the <n> of removed/<n>-<basename> is the order the files are moved
    // into removed/ (reverse entry order), never a gapped entry index: with
    // creates at entry positions 0 and 2 they are numbered 1 and 2
    const rid3 = newRunId()
    const c3 = new RunCheckpoint(wf, rid3)
    await nodeFsPromises.writeFile(nodePath.join(wf, 'a.txt'), 'base\n')
    await c3.beforeWrite(nodePath.join(wf, 'x.md'))
    await nodeFsPromises.writeFile(nodePath.join(wf, 'x.md'), 'x\n')
    await c3.afterWrite(nodePath.join(wf, 'x.md'))
    await c3.beforeWrite(nodePath.join(wf, 'a.txt'))
    await nodeFsPromises.writeFile(nodePath.join(wf, 'a.txt'), 'edited\n')
    await c3.afterWrite(nodePath.join(wf, 'a.txt'))
    await c3.beforeWrite(nodePath.join(wf, 'y.md'))
    await nodeFsPromises.writeFile(nodePath.join(wf, 'y.md'), 'y\n')
    await c3.afterWrite(nodePath.join(wf, 'y.md'))
    await c3.commit()
    const res3 = await undoRun(wf, rid3)
    assert.equal(res3.ok, true)
    assert.equal(res3.restored, 3)
    // reverse order: y.md moves first (1-y.md), then x.md (2-x.md)
    assert.deepEqual((await nodeFsPromises.readdir(nodePath.join(wf, '.purr', 'undo', rid3, 'removed'))).sort(), ['1-y.md', '2-x.md'])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf, 'a.txt'), 'utf8'), 'base\n')
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
})

await checkAsync('C14 move / rename undo: both return to their original paths, including a recreated parent folder', async () => {
  const wf = await tmpWork('c14')
  try {
    await nodeFsPromises.mkdir(nodePath.join(wf, 'sub', 'deep'), { recursive: true })
    await nodeFsPromises.writeFile(nodePath.join(wf, 'a.txt'), 'alpha\n')
    await nodeFsPromises.writeFile(nodePath.join(wf, 'b.txt'), 'beta\n')
    await nodeFsPromises.writeFile(nodePath.join(wf, 'sub', 'deep', 'c.txt'), 'gamma\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf, rid)
    // move_file: a.txt -> moved-a.txt (both at the work-folder root)
    await c.recordMove(nodePath.join(wf, 'a.txt'), nodePath.join(wf, 'moved-a.txt'))
    // rename_file from a subfolder to the root: sub/deep/c.txt -> c2.txt. The
    // user then deletes the whole sub folder, so the origin path is gone but
    // the destination (c2.txt, at the root) remains: undo must recreate the
    // parent folders and rename it back (§4.3)
    await c.recordMove(nodePath.join(wf, 'sub', 'deep', 'c.txt'), nodePath.join(wf, 'c2.txt'))
    await c.commit()
    // apply the moves for real (the tools did fs.rename after recordMove)
    await nodeFsPromises.rename(nodePath.join(wf, 'a.txt'), nodePath.join(wf, 'moved-a.txt'))
    await nodeFsPromises.rename(nodePath.join(wf, 'sub', 'deep', 'c.txt'), nodePath.join(wf, 'c2.txt'))
    // the user deletes the whole sub folder: its parent folders are gone
    await nodeFsPromises.rm(nodePath.join(wf, 'sub'), { recursive: true })
    const res = await undoRun(wf, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 2)
    assert.deepEqual(res.skipped, [])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf, 'a.txt'), 'utf8'), 'alpha\n')
    assert.equal(await existsAsync(nodePath.join(wf, 'moved-a.txt')), false)
    // the parent folders of the renamed file were recreated by the undo
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf, 'sub', 'deep', 'c.txt'), 'utf8'), 'gamma\n')
    assert.equal(await existsAsync(nodePath.join(wf, 'c2.txt')), false)
    // b.txt was never touched
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf, 'b.txt'), 'utf8'), 'beta\n')
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
  // positive control for the REVERSE order (§4.3): a chain a.txt -> b.txt ->
  // c.txt undone forward would skip the first entry and leave b.txt; undone
  // in reverse it walks the chain back to a.txt
  const wf2 = await tmpWork('c14-chain')
  try {
    await nodeFsPromises.writeFile(nodePath.join(wf2, 'a.txt'), 'chain\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf2, rid)
    await c.recordMove(nodePath.join(wf2, 'a.txt'), nodePath.join(wf2, 'b.txt'))
    await c.recordMove(nodePath.join(wf2, 'b.txt'), nodePath.join(wf2, 'c.txt'))
    await c.commit()
    await nodeFsPromises.rename(nodePath.join(wf2, 'a.txt'), nodePath.join(wf2, 'b.txt'))
    await nodeFsPromises.rename(nodePath.join(wf2, 'b.txt'), nodePath.join(wf2, 'c.txt'))
    const res = await undoRun(wf2, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 2, 'a forward-ordered undo would restore only 1')
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf2, 'a.txt'), 'utf8'), 'chain\n')
    assert.equal(await existsAsync(nodePath.join(wf2, 'b.txt')), false)
    assert.equal(await existsAsync(nodePath.join(wf2, 'c.txt')), false)
  } finally {
    await nodeFsPromises.rm(wf2, { recursive: true, force: true })
  }
})

await checkAsync('C15 undo conflicts: changed after the run skipped, deleted recreated, move conflicts skipped, second undo refused', async () => {
  // edited after the run -> skipped 'changed after the run', content stays
  const wf1 = await tmpWork('c15a')
  try {
    const a = nodePath.join(wf1, 'a.txt')
    await nodeFsPromises.writeFile(a, 'pre-run\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf1, rid)
    await c.beforeWrite(a)
    await nodeFsPromises.writeFile(a, 'by-the-run\n')
    await c.afterWrite(a)
    await c.commit()
    await nodeFsPromises.writeFile(a, 'external edit\n') // the user changes it
    const res = await undoRun(wf1, rid)
    assert.equal(res.ok, true, 'ok is true when the request was processed, even with skipped entries')
    assert.equal(res.restored, 0)
    assert.deepEqual(res.skipped, [{ path: 'a.txt', reason: 'changed after the run' }])
    assert.equal(await nodeFsPromises.readFile(a, 'utf8'), 'external edit\n', 'the external content must stay')
  } finally {
    await nodeFsPromises.rm(wf1, { recursive: true, force: true })
  }
  // deleted after an edit -> the backup recreates the pre-run file
  const wf2 = await tmpWork('c15b')
  try {
    const b = nodePath.join(wf2, 'b.txt')
    await nodeFsPromises.writeFile(b, 'pre-run-b\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf2, rid)
    await c.beforeWrite(b)
    await nodeFsPromises.writeFile(b, 'by-the-run\n')
    await c.afterWrite(b)
    await c.commit()
    await nodeFsPromises.rm(b)
    const res = await undoRun(wf2, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 1)
    assert.equal(await nodeFsPromises.readFile(b, 'utf8'), 'pre-run-b\n')
  } finally {
    await nodeFsPromises.rm(wf2, { recursive: true, force: true })
  }
  // move destination gone -> skipped 'moved or deleted after the run'
  const wf3 = await tmpWork('c15c')
  try {
    await nodeFsPromises.writeFile(nodePath.join(wf3, 'd.txt'), 'd\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf3, rid)
    await c.recordMove(nodePath.join(wf3, 'd.txt'), nodePath.join(wf3, 'e.txt'))
    await c.commit()
    await nodeFsPromises.rename(nodePath.join(wf3, 'd.txt'), nodePath.join(wf3, 'e.txt'))
    await nodeFsPromises.rm(nodePath.join(wf3, 'e.txt')) // the user deleted it
    const res = await undoRun(wf3, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 0)
    assert.deepEqual(res.skipped, [{ path: 'e.txt', reason: 'moved or deleted after the run' }])
    assert.equal(await existsAsync(nodePath.join(wf3, 'd.txt')), false)
  } finally {
    await nodeFsPromises.rm(wf3, { recursive: true, force: true })
  }
  // move origin taken -> skipped 'original path is taken'
  const wf4 = await tmpWork('c15d')
  try {
    await nodeFsPromises.writeFile(nodePath.join(wf4, 'd.txt'), 'd\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf4, rid)
    await c.recordMove(nodePath.join(wf4, 'd.txt'), nodePath.join(wf4, 'e.txt'))
    await c.commit()
    await nodeFsPromises.rename(nodePath.join(wf4, 'd.txt'), nodePath.join(wf4, 'e.txt'))
    await nodeFsPromises.writeFile(nodePath.join(wf4, 'd.txt'), 'taken again\n') // the origin is taken
    const res = await undoRun(wf4, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 0)
    assert.deepEqual(res.skipped, [{ path: 'd.txt', reason: 'original path is taken' }])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(wf4, 'd.txt'), 'utf8'), 'taken again\n')
    assert.equal(await existsAsync(nodePath.join(wf4, 'e.txt')), true)
  } finally {
    await nodeFsPromises.rm(wf4, { recursive: true, force: true })
  }
  // a create entry deleted after the run: counted as done, not an error
  const wf5 = await tmpWork('c15e')
  try {
    const n = nodePath.join(wf5, 'new.txt')
    const rid = newRunId()
    const c = new RunCheckpoint(wf5, rid)
    await c.beforeWrite(n)
    await nodeFsPromises.writeFile(n, 'created\n')
    await c.afterWrite(n)
    await c.commit()
    await nodeFsPromises.rm(n) // the user deleted the created file
    const res = await undoRun(wf5, rid)
    assert.equal(res.ok, true)
    assert.equal(res.restored, 1, "§4.3: a missing create file counts as done ('already removed')")
    assert.deepEqual(res.skipped, [])
  } finally {
    await nodeFsPromises.rm(wf5, { recursive: true, force: true })
  }
})

await checkAsync('C16 undo hardening: manifest paths outside the work folder or into .purr/ are skipped, an invalid runId is refused before any fs access', async () => {
  const wf = await tmpWork('c16')
  const outside = await tmpWork('c16-out')
  try {
    const rid = newRunId()
    const dir = undoDir(wf, rid)
    await nodeFsPromises.mkdir(dir, { recursive: true })
    await nodeFsPromises.writeFile(nodePath.join(outside, 'evil.txt'), 'keep me\n')
    // a hand-written manifest (the file on disk may have been edited, §4.3):
    // an escaping edit path, a .purr/ create path and an escaping move target
    await nodeFsPromises.writeFile(nodePath.join(dir, 'manifest.json'), JSON.stringify({
      version: 1,
      runId: rid,
      createdAt: Date.now(),
      entries: [
        { op: 'edit', path: '../evil.txt', backup: 'files/1.bak', sha256After: '' },
        { op: 'create', path: '.purr/x.txt', sha256After: '' },
        { op: 'move', from: 'a.txt', to: '../../elsewhere.txt' },
      ],
      shellRan: false,
    }))
    const res = await undoRun(wf, rid)
    assert.equal(res.ok, true, 'the request was processed even though every entry was refused')
    assert.equal(res.restored, 0)
    assert.equal(res.skipped.length, 3)
    assert.ok(res.skipped.every((s) => s.reason === 'outside the work folder'), JSON.stringify(res.skipped))
    // nothing outside the work folder was touched
    assert.equal(await nodeFsPromises.readFile(nodePath.join(outside, 'evil.txt'), 'utf8'), 'keep me\n')
    // an invalid runId is refused BEFORE any fs access (§4.5 item 4, C16)
    await assert.rejects(() => undoRun(wf, 'run-NOPE'), /Invalid run id/)
    await assert.rejects(() => undoRun(wf, '../../etc/passwd'), /Invalid run id/)
    await assert.rejects(() => undoRun(wf, 'run-00000000-0000-0000-0000-00000000000X'), /Invalid run id/, 'not lowercase hex')
    // the checkpoint constructor refuses the same ids (they name a folder)
    assert.throws(() => new RunCheckpoint(wf, 'bad-id'), /Invalid run id/)
    // isInternalPath positive control: .purr itself and its children are
    // internal; similar names are not
    assert.equal(isInternalPath(wf, nodePath.join(wf, '.purr')), true)
    assert.equal(isInternalPath(wf, nodePath.join(wf, '.purr', 'undo', 'x')), true)
    assert.equal(isInternalPath(wf, nodePath.join(wf, '.purrx', 'a')), false)
    assert.equal(isInternalPath(wf, nodePath.join(wf, 'notes', 'purr.md')), false)
    assert.equal(isInternalPath(wf, nodePath.join(wf, 'a.txt')), false)
    // a backup that points outside the run's undo folder is refused too
    const rid2 = newRunId()
    const dir2 = undoDir(wf, rid2)
    await nodeFsPromises.mkdir(dir2, { recursive: true })
    await nodeFsPromises.writeFile(nodePath.join(outside, 'foreign.bak'), 'foreign\n')
    await nodeFsPromises.writeFile(nodePath.join(wf, 'a.txt'), 'run content\n')
    await nodeFsPromises.writeFile(nodePath.join(dir2, 'manifest.json'), JSON.stringify({
      version: 1,
      runId: rid2,
      createdAt: Date.now(),
      entries: [{ op: 'edit', path: 'a.txt', backup: '../foreign.bak', sha256After: '' }],
      shellRan: false,
    }))
    const res2 = await undoRun(wf, rid2)
    assert.equal(res2.ok, true)
    assert.deepEqual(res2.skipped, [{ path: 'a.txt', reason: 'backup outside the undo folder' }])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(outside, 'foreign.bak'), 'utf8'), 'foreign\n', 'the foreign backup was restored over a.txt')
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
    await nodeFsPromises.rm(outside, { recursive: true, force: true })
  }
})

await checkAsync('C17 snapshot rules: a second write keeps the first backup, a read-only run creates no .purr/ folder, pruneUndo keeps the newest 20 of 25', async () => {
  // a second write to the same file in one run keeps the first backup (§4.2)
  const wf = await tmpWork('c17a')
  try {
    const a = nodePath.join(wf, 'a.txt')
    await nodeFsPromises.writeFile(a, 'v1\n')
    const rid = newRunId()
    const c = new RunCheckpoint(wf, rid)
    await c.beforeWrite(a)
    await nodeFsPromises.writeFile(a, 'v2\n')
    await c.afterWrite(a)
    await c.commit()
    await c.beforeWrite(a) // already snapshotted: no second backup
    await nodeFsPromises.writeFile(a, 'v3\n')
    await c.afterWrite(a)
    await c.commit()
    const manifest = await readManifest(wf, rid)
    assert.equal(manifest.entries.length, 1)
    assert.deepEqual(await nodeFsPromises.readdir(nodePath.join(undoDir(wf, rid), 'files')), ['1.bak'])
    assert.equal(await nodeFsPromises.readFile(nodePath.join(undoDir(wf, rid), 'files', '1.bak'), 'utf8'), 'v1\n', 'the backup must hold the state before the RUN')
    const res = await undoRun(wf, rid)
    assert.equal(res.restored, 1)
    assert.equal(await nodeFsPromises.readFile(a, 'utf8'), 'v1\n', 'undo returns the file to its state before the run')
    // an edit after a create updates the create entry, never adds a backup
    const ridB = newRunId()
    const cB = new RunCheckpoint(wf, ridB)
    await cB.beforeWrite(nodePath.join(wf, 'brand-new.md'))
    await nodeFsPromises.writeFile(nodePath.join(wf, 'brand-new.md'), 'first\n')
    await cB.afterWrite(nodePath.join(wf, 'brand-new.md'))
    await cB.commit()
    await cB.beforeWrite(nodePath.join(wf, 'brand-new.md'))
    await nodeFsPromises.writeFile(nodePath.join(wf, 'brand-new.md'), 'second\n')
    await cB.afterWrite(nodePath.join(wf, 'brand-new.md'))
    await cB.commit()
    const mB = await readManifest(wf, ridB)
    assert.equal(mB.entries.length, 1)
    assert.equal(mB.entries[0].op, 'create')
    await nodeFsPromises.rm(nodePath.join(wf, 'brand-new.md'))
    // a read-only run creates no .purr/ folder (§8 edge case): even a
    // checkpoint that only ran markShell writes nothing until a commit
    const wf2 = await tmpWork('c17b')
    try {
      const c2 = new RunCheckpoint(wf2, newRunId())
      c2.markShell()
      assert.equal(c2.hasEntries, false)
      assert.equal(c2.didRunShell, true)
      assert.equal(nodeFs.existsSync(nodePath.join(wf2, '.purr')), false, 'a read-only run wrote a .purr/ folder')
      // shellNotReverted (§4.4): a run that spawned a shell command reports it
      // on undo, so the renderer toast can say the shell effects are not
      // reverted; a run with no shell reports false (positive control)
      const a2 = nodePath.join(wf2, 'a.txt')
      await nodeFsPromises.writeFile(a2, 'orig\n')
      const ridShell = newRunId()
      const c3 = new RunCheckpoint(wf2, ridShell)
      await c3.beforeWrite(a2)
      await nodeFsPromises.writeFile(a2, 'edited\n')
      await c3.afterWrite(a2)
      c3.markShell()
      await c3.commit()
      const resShell = await undoRun(wf2, ridShell)
      assert.equal(resShell.ok, true)
      assert.equal(resShell.shellNotReverted, true, 'a run that spawned a shell must report shellNotReverted')
      const ridNoShell = newRunId()
      const c4 = new RunCheckpoint(wf2, ridNoShell)
      await c4.beforeWrite(a2) // a2 holds 'orig' again after the restore above
      await nodeFsPromises.writeFile(a2, 'edited2\n')
      await c4.afterWrite(a2)
      await c4.commit()
      const resNoShell = await undoRun(wf2, ridNoShell)
      assert.equal(resNoShell.ok, true)
      assert.equal(resNoShell.shellNotReverted, false, 'a run with no shell must not report shellNotReverted')
    } finally {
      await nodeFsPromises.rm(wf2, { recursive: true, force: true })
    }
    // pruneUndo keeps the newest UNDO_KEEP_RUNS run folders by createdAt
    const wf3 = await tmpWork('c17c')
    try {
      const root = nodePath.join(wf3, '.purr', 'undo')
      await nodeFsPromises.mkdir(root, { recursive: true })
      const total = UNDO_KEEP_RUNS + 5 // 25
      for (let i = 0; i < total; i++) {
        const rid = newRunId()
        await nodeFsPromises.mkdir(nodePath.join(root, rid), { recursive: true })
        await nodeFsPromises.writeFile(nodePath.join(root, rid, 'manifest.json'),
          JSON.stringify({ version: 1, runId: rid, createdAt: 1000 + i, entries: [], shellRan: false }))
      }
      // a folder that is not a run id is never touched (§4.2)
      await nodeFsPromises.mkdir(nodePath.join(root, 'random-folder'), { recursive: true })
      await pruneUndo(wf3)
      const left = await nodeFsPromises.readdir(root)
      assert.equal(left.length, UNDO_KEEP_RUNS + 1, 'pruneUndo removed the wrong folders')
      assert.ok(left.includes('random-folder'), 'a non-run folder was pruned')
      // the 5 oldest (createdAt 1000..1004) are gone, the 5 newest kept
      const keptCreated = []
      for (const name of left) {
        if (name === 'random-folder') continue
        const m = JSON.parse(await nodeFsPromises.readFile(nodePath.join(root, name, 'manifest.json'), 'utf8'))
        keptCreated.push(m.createdAt)
      }
      assert.deepEqual(keptCreated.sort((x, y) => x - y), Array.from({ length: UNDO_KEEP_RUNS }, (_, i) => 1005 + i))
      // positive control: the same folder pruned again changes nothing, and
      // a smaller keep removes more
      await pruneUndo(wf3, 2)
      const left2 = await nodeFsPromises.readdir(root)
      assert.equal(left2.length, 3) // 2 run folders + random-folder
    } finally {
      await nodeFsPromises.rm(wf3, { recursive: true, force: true })
    }
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
})

await checkAsync('C13b (row 10 review): a create undone onto a taken removed/ name gets a free name inside removed/, also without an extension', async () => {
  const wf = await tmpWork('c13b')
  try {
    const rid = newRunId()
    const cp = new RunCheckpoint(wf, rid)
    for (const name of ['README', 'notes.md']) {
      const abs = nodePath.join(wf, name)
      await cp.beforeWrite(abs)
      await nodeFsPromises.writeFile(abs, `created ${name}\n`)
      await cp.afterWrite(abs)
    }
    await cp.commit()
    // removed/ already holds the names this undo would pick (a retried undo)
    const removed = nodePath.join(undoDir(wf, rid), 'removed')
    await nodeFsPromises.mkdir(removed, { recursive: true })
    await nodeFsPromises.writeFile(nodePath.join(removed, '1-notes.md'), 'older\n')
    await nodeFsPromises.writeFile(nodePath.join(removed, '2-README'), 'older\n')
    const res = await undoRun(wf, rid)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.skipped, [], JSON.stringify(res.skipped))
    assert.equal(res.restored, 2)
    assert.equal(await existsAsync(nodePath.join(wf, 'README')), false)
    assert.equal(await nodeFsPromises.readFile(nodePath.join(removed, '1-notes-2.md'), 'utf8'), 'created notes.md\n')
    assert.equal(await nodeFsPromises.readFile(nodePath.join(removed, '2-README-2'), 'utf8'), 'created README\n')
    // the earlier files in removed/ are untouched
    assert.equal(await nodeFsPromises.readFile(nodePath.join(removed, '2-README'), 'utf8'), 'older\n')
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
})

await checkAsync('C17b (row 10 review): pruneUndo never prunes a fresh run folder that has no manifest yet', async () => {
  const wf = await tmpWork('c17b')
  try {
    const root = nodePath.join(wf, '.purr', 'undo')
    const now = Date.now()
    for (let i = 0; i < UNDO_KEEP_RUNS; i++) {
      const rid = newRunId()
      await nodeFsPromises.mkdir(nodePath.join(root, rid), { recursive: true })
      await nodeFsPromises.writeFile(nodePath.join(root, rid, 'manifest.json'),
        JSON.stringify({ version: 1, runId: rid, createdAt: now - 60_000 - i, entries: [], shellRan: false }))
    }
    // a run of another session: first backup taken, manifest not committed yet
    const fresh = newRunId()
    await nodeFsPromises.mkdir(nodePath.join(root, fresh, 'files'), { recursive: true })
    await pruneUndo(wf)
    const left = await nodeFsPromises.readdir(root)
    assert.ok(left.includes(fresh), 'the in-progress run folder was pruned')
    assert.equal(left.length, UNDO_KEEP_RUNS)
  } finally {
    await nodeFsPromises.rm(wf, { recursive: true, force: true })
  }
})

check('row 10 constants: UNDO_DIR, RUN_ID_PATTERN and the caps match the plan §4.1', () => {
  assert.equal(UNDO_DIR, nodePath.join('.purr', 'undo'))
  assert.equal(UNDO_KEEP_RUNS, 20)
  assert.equal(UNDO_MAX_FILE_BYTES, 5 * 1024 * 1024)
  assert.ok(RUN_ID_PATTERN.test('run-12345678-1234-1234-1234-123456789abc'))
  assert.ok(!RUN_ID_PATTERN.test('run-12345678-1234-1234-1234-123456789ABc'), 'uppercase hex is not a run id')
  assert.ok(!RUN_ID_PATTERN.test('../../etc'), 'an escaping id is not a run id')
})

/* ---------------- row 11 (C18-C20): web_search ---------------- */
/* The parsers and the tool body of src/main/domains/agent-runtime/internal/webSearch.ts (plan §5).
   C20 runs webSearch against a local node:http server on an ephemeral port
   (listen(0), never the 18081 of the runtime fake, §5.3.6): no check here
   touches the real network. The DuckDuckGo POST path is pinned by the C18
   fixture parser check, by the C18b stubbed-fetch request check (the URL,
   method, content-type, body, redirect and credentials of the request) and
   by the constants; a runtime check with an empty endpoint would reach
   DuckDuckGo, so V23 uses a configured endpoint only (§5.3.6). */

const nodeHttpC18 = await import('node:http')
const nodeFsC18 = await import('node:fs/promises')
const {
  WEB_SEARCH_TIMEOUT_MS, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_MAX_RESPONSE_BYTES,
  WEB_SEARCH_MAX_OBSERVATION_BYTES, WEB_SEARCH_QUERY_MAX, DDG_LITE_URL,
  parseDuckDuckGoLite, parseSearxJson, htmlToPlain, formatSearchObservation,
  searchQueryPreview, webSearchStepDetail, webSearch,
} = await import('../src/main/domains/agent-runtime/internal/webSearch.ts')

const DDG_FIXTURE = await nodeFsC18.readFile(
  new URL('./fixtures/ddg-lite-sample.html', import.meta.url),
  'utf8',
)

await check('C18 (row 11): parseDuckDuckGoLite reads the fixture in order, strips <b>, decodes entities, skips duckduckgo.com, duplicates and non-result anchors', () => {
  const results = parseDuckDuckGoLite(DDG_FIXTURE)
  assert.equal(results.length, 3, 'the internal link, the duplicate URL and the non-result anchors must not yield results')
  assert.deepEqual(results[0], {
    title: 'Alpha Result One',
    url: 'https://example.com/alpha',
    // &amp;amp; decodes ONCE to &amp; (&amp; is decoded last, like cleanHtmlToText)
    snippet: "The alpha snippet has an apostrophe: it's quoted &amp; safe.",
  })
  assert.equal(results[1].title, "Beta 'quoted' Title")
  assert.equal(results[1].snippet, 'Second snippet with entities: <tag> & "quote" \'single\' nbsp.')
  assert.equal(results[2].url, 'https://example.com/gamma')
  assert.equal(results[2].snippet, 'Third snippet, hex entity: the ABC sequence.')
  assert.ok(!results.some((r) => r.url.includes('duckduckgo.com')), 'internal links are skipped')
  // positive control: empty or unrelated HTML yields [] (the parser never
  // throws and never invents results)
  // review row 11: an href's entities are decoded (a query string's '&' is
  // '&amp;' inside the attribute)
  const amp = parseDuckDuckGoLite(`<a rel="nofollow" href="https://example.com/s?a=1&amp;b=2" class='result-link'>Amp</a><td class='result-snippet'>s</td>`)
  assert.equal(amp.length, 1)
  assert.equal(amp[0].url, 'https://example.com/s?a=1&b=2')
  assert.deepEqual(parseDuckDuckGoLite(''), [])
  assert.deepEqual(parseDuckDuckGoLite('<html><body>nothing here</body></html>'), [])
})

await check('C19 (row 11): parseSearxJson, htmlToPlain, formatSearchObservation, searchQueryPreview and the row 11 constants', () => {
  const results = parseSearxJson(JSON.stringify({ results: [
    { title: 'T', url: 'https://e.com', content: 'C' },
    { title: 'No Url' },
    { url: 'https://e2.com' },
    { title: 'Script', url: 'javascript:alert(1)', content: 'x' },
    { title: 'File', url: 'file:///etc/passwd', content: 'x' },
  ] }))
  assert.deepEqual(results, [
    { title: 'T', url: 'https://e.com', snippet: 'C' },
    { title: '', url: 'https://e2.com', snippet: '' },
  ])
  // invalid JSON, a missing results, a non-object and a blank text -> []
  assert.deepEqual(parseSearxJson('this is not json'), [])
  assert.deepEqual(parseSearxJson('{"foo": 1}'), [])
  assert.deepEqual(parseSearxJson('null'), [])
  assert.deepEqual(parseSearxJson(''), [])
  // htmlToPlain: tags stripped, named + numeric entities decoded,
  // whitespace collapsed
  assert.equal(
    htmlToPlain('<b>bold</b> &amp; &lt;i&gt; &quot;q&quot; &#39;s&#39; &nbsp;x &#65;&#x42;'),
    'bold & <i> "q" \'s\' x AB',
  )
  assert.equal(htmlToPlain('a\n  b\t c'), 'a b c')
  // formatSearchObservation: the §5.1 shape, cut at 8 KB with the marker
  const obs = formatSearchObservation('q', [{ title: 'T', url: 'https://e.com', snippet: 'C' }])
  assert.equal(obs, 'Web results for "q" (1):\n1. T\n   https://e.com\n   C')
  const long = formatSearchObservation('q', [{ title: 'T', url: 'https://e.com', snippet: 'x'.repeat(9000) }])
  assert.ok(Buffer.byteLength(long, 'utf8') <= WEB_SEARCH_MAX_OBSERVATION_BYTES, 'the observation stays within 8 KB')
  assert.ok(long.endsWith(' [...truncated]'), 'the cut carries the truncate marker')
  // §5.3.3: the run-card preview of the query (200-char cut first, then the
  // 80-char display cut with '...')
  assert.equal(searchQueryPreview({ query: '  short query  ' }), 'short query')
  assert.equal(searchQueryPreview({ query: 'y'.repeat(201) }), 'y'.repeat(80) + '...')
  assert.equal(searchQueryPreview({}), '')
  // §5.3.3: the loop's step_end detail for a web_search call carries the
  // query in quotes (the loop appends the usual thought/compaction notes
  // to it; every other tool keeps its '<tool> done' detail)
  assert.equal(webSearchStepDetail({ query: '  hello world  ' }), 'web_search: "hello world"')
  assert.equal(webSearchStepDetail({ query: 'y'.repeat(201) }), `web_search: "${'y'.repeat(80)}..."`)
  assert.equal(webSearchStepDetail({}), 'web_search: ""')
  // the constants the plan §5.1 fixes
  assert.equal(WEB_SEARCH_TIMEOUT_MS, 15_000)
  assert.equal(WEB_SEARCH_MAX_RESULTS, 5)
  assert.equal(WEB_SEARCH_MAX_RESPONSE_BYTES, 256 * 1024)
  assert.equal(WEB_SEARCH_MAX_OBSERVATION_BYTES, 8 * 1024)
  assert.equal(WEB_SEARCH_QUERY_MAX, 200)
  assert.equal(DDG_LITE_URL, 'https://lite.duckduckgo.com/lite/')
})

await checkAsync('C18b (row 11): the DuckDuckGo POST path - URL, method, content-type, body, redirect manual, credentials omit - with the fetch stubbed, never the real network', async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    // a minimal DDG Lite page with one result, so the call completes
    return new Response(
      `<html><body><table><tr><td><a rel="nofollow" href="https://stub.example/x" class='result-link'>Stub Title</a></td></tr><tr><td class='result-snippet'>Stub snippet.</td></tr></table></body></html>`,
      { status: 200, headers: { 'content-type': 'text/html' } },
    )
  }
  try {
    const res = await webSearch({ query: '  hello world  ' }, { enabled: true, endpoint: '' })
    assert.equal(calls.length, 1, 'exactly one request was made')
    const { url, init } = calls[0]
    assert.equal(url, 'https://lite.duckduckgo.com/lite/', 'the empty endpoint must POST to DuckDuckGo Lite')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers['content-type'], 'application/x-www-form-urlencoded')
    assert.equal(init.body, 'q=hello%20world', 'the body is the trimmed, urlencoded query')
    assert.equal(init.redirect, 'manual', 'a 3xx must land in the status check, not be followed')
    assert.equal(init.credentials, 'omit', 'no credentials ever travel with a search request')
    assert.ok(init.signal instanceof AbortSignal, 'the deadline signal travels with the request')
    assert.ok(res.ok, 'the stubbed page parses')
    assert.ok(res.observation.includes('Stub Title'), 'the stubbed result reaches the observation')
  } finally {
    globalThis.fetch = realFetch
  }
  // positive control: the same capture sees the configured-endpoint path as
  // a GET with q and format=json, so the stub is not passing by accident
  const calls2 = []
  globalThis.fetch = async (url, init) => {
    calls2.push({ url: String(url), init })
    return new Response('{"results":[]}', { status: 200 })
  }
  try {
    await webSearch({ query: 'q' }, { enabled: true, endpoint: 'http://127.0.0.1:9/search' })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(calls2.length, 1)
  assert.equal(calls2[0].init.method, 'GET')
  assert.ok(calls2[0].url.includes('q=q') && calls2[0].url.includes('format=json'), 'the GET carries q and format=json')
})

await checkAsync('C20 (row 11): webSearch against a local node:http server (ephemeral port, never 18081)', async () => {
  const okResults = { results: [
    { title: 'Fake Title One', url: 'https://fake.example/one', content: 'First fake snippet.' },
    { title: 'Fake Title Two', url: 'https://fake.example/two', content: 'Second fake snippet.' },
    { title: 'Fake Title Three', url: 'https://fake.example/three', content: 'Third fake snippet.' },
  ] }
  const sevenResults = { results: Array.from({ length: 7 }, (_, i) => ({
    title: `Big ${i + 1}`, url: `https://big.example/${i + 1}`, content: 'x'.repeat(3000),
  })) }
  const hits = new Map()
  const lastSearch = new Map()
  const server = nodeHttpC18.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const path = u.pathname
    hits.set(path, (hits.get(path) ?? 0) + 1)
    lastSearch.set(path, u.search)
    const json = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(body) }
    if (path === '/ok') return json(200, JSON.stringify(okResults))
    if (path === '/seven') return json(200, JSON.stringify(sevenResults))
    if (path === '/err500') return json(500, 'boom')
    if (path === '/redirect') { res.statusCode = 302; res.setHeader('location', '/ok'); return res.end() }
    if (path === '/empty') return json(200, JSON.stringify({ results: [] }))
    if (path === '/slow') return setTimeout(() => json(200, JSON.stringify(okResults)), 400).unref?.() ?? undefined
    if (path === '/huge') return json(200, JSON.stringify(okResults) + ' '.repeat(300 * 1024) + 'TRAILING GARBAGE PAST THE CAP')
    res.statusCode = 404
    res.end('nope')
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 1. the configured endpoint returns results; q and format=json arrive
    const ok = await webSearch({ query: 'purr test', maxResults: 2 }, { enabled: true, endpoint: `${base}/ok` })
    assert.ok(ok.ok, `expected ok, got ${ok.observation}`)
    assert.ok(ok.observation.startsWith('Web results for "purr test" (2):'), ok.observation.slice(0, 120))
    assert.ok(ok.observation.includes('Fake Title One') && ok.observation.includes('https://fake.example/one'))
    assert.ok(!ok.observation.includes('Fake Title Three'), 'maxResults 2 must cut the third result')
    const params = new URLSearchParams(lastSearch.get('/ok'))
    assert.equal(params.get('q'), 'purr test')
    assert.equal(params.get('format'), 'json')
    const okHitsAfterFirst = hits.get('/ok')
    // 2. maxResults: a non-number means 5, a number is truncated to an
    // integer and clamped to 1..5 (§5.3.1)
    const countOf = async (max, n) => {
      const r = await webSearch({ query: 'q', maxResults: max }, { enabled: true, endpoint: `${base}/seven` })
      assert.ok(r.ok, r.observation.slice(0, 120))
      assert.ok(r.observation.includes(`Web results for "q" (${n}):`), `expected ${n} results for maxResults=${String(max)}, got: ${r.observation.slice(0, 120)}`)
    }
    await countOf(99, 5)
    await countOf(0, 1)
    await countOf('abc', 5)
    await countOf(2.7, 2)
    // 3. HTTP 500 and a 3xx are error observations; the redirect is NOT
    // followed (redirect: 'manual')
    const e500 = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/err500` })
    assert.equal(e500.ok, false)
    assert.ok(e500.observation.startsWith('TOOL ERROR: '), 'every ok:false observation starts with TOOL ERROR:')
    assert.ok(e500.observation.includes('HTTP 500'), e500.observation)
    const redir = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/redirect` })
    assert.equal(redir.ok, false)
    assert.ok(redir.observation.includes('HTTP 302'), redir.observation)
    assert.equal(hits.get('/ok'), okHitsAfterFirst, 'the 302 must not be followed to /ok')
    // 4. a server slower than a short timeoutMs is a timeout observation
    const t0 = Date.now()
    const slow = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/slow`, timeoutMs: 50 })
    assert.equal(slow.ok, false)
    assert.ok(slow.observation.startsWith('TOOL ERROR: '))
    assert.ok(slow.observation.includes('timed out'), slow.observation)
    assert.ok(Date.now() - t0 < 3000, 'the timeout must fire at timeoutMs, not at the server delay')
    // 5. the disabled gate and a blank query refuse with NO request made
    const disabled = await webSearch({ query: 'q' }, { enabled: false, endpoint: `${base}/ok` })
    assert.equal(disabled.ok, false)
    assert.equal(disabled.observation, 'TOOL ERROR: web_search is disabled in Settings (Allow web access)')
    const blank = await webSearch({ query: '   ' }, { enabled: true, endpoint: `${base}/ok` })
    assert.equal(blank.ok, false)
    assert.equal(blank.observation, 'TOOL ERROR: web_search: missing or blank "query"')
    assert.equal(hits.get('/ok'), okHitsAfterFirst, 'neither the disabled gate nor a blank query may make a request')
    // 6. zero parsed results is an error observation naming the cause
    const empty = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/empty` })
    assert.equal(empty.ok, false)
    assert.ok(empty.observation.includes('returned no results (HTTP 200)'), empty.observation)
    // 7. the observation is capped at 8 KB with the truncate marker
    const many = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/seven` })
    assert.ok(many.ok)
    assert.ok(Buffer.byteLength(many.observation, 'utf8') <= WEB_SEARCH_MAX_OBSERVATION_BYTES)
    assert.ok(many.observation.endsWith(' [...truncated]'))
    // 8. §5.3.5: at 256 KB the reader is cancelled and the prefix read so
    // far is parsed; a cut is not an error (the JSON document here is
    // valid within the prefix, the 300 KB tail is trailing whitespace and
    // then garbage past the cap: read whole, JSON.parse would fail, so this
    // only passes when the body really is cut at 256 KB - review row 11)
    const huge = await webSearch({ query: 'q' }, { enabled: true, endpoint: `${base}/huge` })
    assert.ok(huge.ok, `a cut response must parse its prefix, got: ${huge.observation.slice(0, 160)}`)
    assert.ok(huge.observation.includes('Fake Title One'))
  } finally {
    server.closeAllConnections()
    await new Promise((resolveClose) => server.close(() => resolveClose()))
  }
})

await check('C19b (row 11 review): the run view keeps every web_search query line after the next step_start overwrites the step detail', () => {
  const r = 'run-row11-search-lines'
  foldAgentEvent(r, { kind: 'plan', runId: r, source: 'model', steps: [{ id: 'p1', label: 'Search', status: 'running' }] })
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 0 })
  foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p1', ts: 10, ok: true, detail: `${webSearchStepDetail({ query: 'first query' })} · thought 12 tokens · context compacted (2)` })
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 20 })
  foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p1', ts: 30, ok: true, detail: 'read_document done' })
  foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 40 })
  const v = foldAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p1', ts: 50, ok: true, detail: webSearchStepDetail({ query: 'second "quoted" query' }) })
  assert.deepEqual(v.searches, ['web_search: "first query"', 'web_search: "second "quoted" query"'], 'every query line is kept, without the thought/compaction notes, other tools never added')
  // positive control: the step detail itself is overwritten by the next
  // step_start, which is why the lines are needed
  const after = foldAgentEvent(r, { kind: 'step_start', runId: r, stepId: 'p1', ts: 60 })
  assert.equal(after.steps[0].detail, 'running...')
  assert.equal(after.searches.length, 2)
})

/* ---------------- row 58 part 1: artifact history ---------------- */

/** a ~6k-char SVG, like the owner's cat (session 'Salut', message 19) */
function bigSvg(fill) {
  const rows = []
  for (let i = 0; rows.join('\n').length < 6100; i++) rows.push(`  <circle cx="${i % 300}" cy="${(i * 7) % 300}" r="4" fill="${fill}"/><!-- leaf ${i} -->`)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300">\n${rows.join('\n')}\n</svg>`
}

await check('row58 (a): the caps scale with the context window and never go below 1500 / 6000', () => {
  assert.deepEqual([historyCaps().perMessage, historyCaps().total], [HISTORY_MAX_CHARS_PER_MESSAGE, HISTORY_MAX_TOTAL_CHARS])
  assert.deepEqual([historyCaps(2048).perMessage, historyCaps(2048).total], [1500, 6000], 'a tiny window stays at the floors')
  const c32 = historyCaps(32768)
  assert.equal(c32.perMessage, Math.round(32768 * 4 * 0.02))
  assert.equal(c32.total, Math.round(32768 * 4 * 0.15))
  assert.ok(c32.perMessage > 1500 && c32.total > 6000)
  const c128 = historyCaps(131072)
  assert.ok(c128.perMessage > c32.perMessage && c128.total > c32.total, 'a bigger window gives bigger caps')
  const huge = historyCaps(10_000_000)
  assert.equal(huge.perMessage, HISTORY_MAX_CHARS_PER_MESSAGE_CEIL)
  assert.equal(huge.total, HISTORY_MAX_TOTAL_CHARS_CEIL)
  // the artifact block cap: between 6000 and 24000, 8192 tokens when unknown
  assert.equal(historyCaps().artifactChars, 8192)
  assert.equal(historyCaps(2048).artifactChars, 6000)
  assert.equal(historyCaps(131072).artifactChars, ARTIFACT_CONTEXT_MAX_CHARS)
  // sanitizeHistory uses them: a 4000-char message survives a 128k window whole
  const long = 'w'.repeat(4000)
  const kept = sanitizeHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: long }], { contextWindow: 131072 })
  assert.equal(kept[1].content, long)
  // positive control: without a window the same message is cut at 1500
  const cut = sanitizeHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: long }])
  assert.equal(cut[1].content.length, 1500 + TRUNCATION_MARKER.length)
})

await check('row58 (b): a 6k SVG artifact in history -> reference line + the full source in its own block', () => {
  const v1 = bigSvg('green')
  const v2 = bigSvg('lime')
  assert.ok(v2.length > 6000)
  const messages = [
    { kind: 'text', role: 'user', text: 'draw a cat' },
    { kind: 'text', role: 'agent', text: 'Here:\n\n```artifact svg Pisica verde total\n' + v1 + '\n```' },
    { kind: 'text', role: 'user', text: 'make it lime' },
    { kind: 'text', role: 'agent', text: 'Done:\n```artifact svg Pisica verde total\n' + v2 + '\n```\nEnjoy.' },
  ]
  const { history, artifacts } = buildHistoryContext(messages)
  assert.equal(history.length, 4)
  // row 64 part 3: the reference line is the unmistakable (artifact reference: ...) form
  assert.equal(history[1].content, `Here:\n\n(artifact reference: svg "Pisica verde total", version 1, ${(v1.length / 1000).toFixed(1)}k characters - not a source)`)
  assert.equal(history[3].content, `Done:\n(artifact reference: svg "Pisica verde total", version 2, ${(v2.length / 1000).toFixed(1)}k characters - not a source)\nEnjoy.`)
  for (const m of history) assert.ok(!m.content.includes(TRUNCATION_MARKER), 'nothing in the history is cut')
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].version, 2)
  assert.equal(artifacts[0].content, v2, 'the latest version, whole')
  const block = formatArtifactContextBlock(normalizeArtifactContext(artifacts))
  assert.ok(block.startsWith(ARTIFACT_CONTEXT_HEADER))
  assert.ok(block.includes('```artifact svg Pisica verde total\n' + v2 + '\n```'), 'the full source, fenced like an answer')
  assert.ok(!block.split('\n').slice(1).join('\n').includes(TRUNCATION_MARKER), 'only the rule line names the marker')
  assert.ok(block.includes('whole new version'), 'the block carries the rewrite rule')
  // positive control: the pre-row-58 behaviour (plain sanitizeHistory of the
  // raw text) cut the artifact at 1500 chars with the marker
  const old = sanitizeHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: '```svg\n' + v2 + '\n```' }])
  assert.ok(old[1].content.endsWith(TRUNCATION_MARKER))
})

await check('row58 (b): an incomplete answer is referenced as incomplete and the last complete version is sent', () => {
  const v1 = bigSvg('green')
  const broken = v1.slice(0, 1500) + TRUNCATION_MARKER
  const messages = [
    { kind: 'text', role: 'user', text: 'draw a cat' },
    { kind: 'run', status: 'done', answer: '```artifact svg Cat\n' + v1 + '\n```' },
    { kind: 'text', role: 'user', text: 'change the eyes' },
    { kind: 'text', role: 'agent', text: '```artifact svg Cat\n' + broken },
  ]
  const { history, artifacts } = buildHistoryContext(messages)
  assert.equal(history[3].content, `(artifact reference: svg "Cat", incomplete, ${(broken.length / 1000).toFixed(1)}k characters - not a source)`)
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].version, 1)
  assert.equal(artifacts[0].content, v1)
  assert.equal(ARTIFACT_TRUNCATION_MARK, TRUNCATION_MARKER.trim(), 'the artifacts module mirrors the shared marker')
  const spans = scanArtifactFences('```js\n```artifact svg Quoted\n<svg/>\n```\n')
  assert.equal(spans.length, 0, 'an artifact fence quoted inside a code block is not one')
})

await check('row58 (b): summary-covered messages count for versions and sources, never as history', () => {
  const v1 = '<svg>' + 'a'.repeat(3000) + '</svg>'
  const messages = [
    { kind: 'text', role: 'user', text: 'draw' },
    { kind: 'text', role: 'agent', text: '```artifact svg Logo\n' + v1 + '\n```' },
    { kind: 'text', role: 'user', text: 'nice' },
    { kind: 'text', role: 'agent', text: 'thanks' },
  ]
  const { history, artifacts } = buildHistoryContext(messages, { coveredCount: 2 })
  assert.deepEqual(history.map((m) => m.content), ['nice', 'thanks'])
  assert.equal(artifacts[0]?.content, v1)
})

await check('row58 (b): main re-validates the artifact field with its own cap; an over-cap body is named, never cut', () => {
  const big = 'x'.repeat(30000)
  const raw = [
    { kind: 'svg', title: 'Small', version: 3, content: '<svg/>' },
    { kind: 'html', title: 'Huge', version: 1, content: big },
    { kind: 'svg', title: 'Third', version: 1, content: '<svg/>' },
  ]
  const n = normalizeArtifactContext(raw, { contextWindow: 131072 })
  assert.deepEqual(n.entries.map((e) => e.title), ['Small'], 'at most 2 items, the third ignored')
  assert.deepEqual(n.omitted.map((o) => [o.title, o.chars]), [['Huge', 30000]])
  const block = formatArtifactContextBlock(n)
  assert.ok(block.includes('(artifact reference: html "Huge", version 1, 30.0k characters - not a source) is too large'))
  assert.ok(!block.includes(big.slice(0, 100)))
  // garbage never throws and yields nothing
  for (const bad of [null, 'x', 42, [null, { kind: 'exe', title: 't', content: 'c' }, { kind: 'svg', title: '', content: 'c' }, { kind: 'svg', title: 't', content: 7 }]]) {
    const r = normalizeArtifactContext(bad)
    assert.deepEqual(r, { entries: [], omitted: [] })
    assert.equal(formatArtifactContextBlock(r), '')
  }
  // the 6k SVG passes main's validation with the default window (8192 tokens)
  const svg = bigSvg('green')
  assert.equal(normalizeArtifactContext([{ kind: 'svg', title: 'Cat', version: 2, content: svg }]).entries[0]?.content, svg)
  // a fence inside the body gets a longer outer fence
  const withFence = normalizeArtifactContext([{ kind: 'markdown', title: 'Doc', version: 1, content: 'a\n```js\nx\n```' }])
  assert.ok(formatArtifactContextBlock(withFence).includes('````artifact markdown Doc\n'))
  // a raw artifact fence that reaches sanitizeHistory directly is a reference too
  const direct = sanitizeHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: '```artifact svg Cat\n' + svg + '\n```' }])
  assert.ok(direct[1].content.startsWith('(artifact reference: svg "Cat", '))
})

await check('row58 (c): the chat prompt carries the artifact edit rule (whole rewrite, never the marker)', () => {
  const p = chatSystemPrompt('Answer in English.')
  assert.ok(p.includes(ARTIFACT_EDIT_RULE))
  assert.ok(/whole new version in full/.test(ARTIFACT_EDIT_RULE) && ARTIFACT_EDIT_RULE.includes('[...truncated]'))
})

await check('row64 (part 3): the prompt names the reference form and forbids reusing it as a title', () => {
  // row 64 review: the form is named by its unmistakable head (the full
  // example cost the agent prompt budget of the row-52 gate)
  assert.ok(ARTIFACT_EDIT_RULE.includes('(artifact reference: ...)'))
  assert.ok(artifactReferenceLine({ kind: 'svg', title: 'T' }, 10, 1).startsWith('(artifact reference: '), 'the history line starts with the named head')
  assert.ok(/never use a reference line as an artifact title/.test(ARTIFACT_EDIT_RULE))
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_CONTINUITY_TESTS_PASSED')