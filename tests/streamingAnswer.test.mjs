/* Contract tests for live answer streaming (owner 2026-12-19: the answer
   shows up while the model writes it, so the agent feels faster). Clauses
   from the request:
   1. the content deltas stream while the run runs and append to the answer;
   2. a turn whose text is NOT the answer (tool narration) takes its streamed
      text back out;
   3. the answer turn lands the exact final text over whatever streamed;
   4. a run that ends without an answer shows its stop note, never the
      narration that streamed before it.
   The renderer fold is checked as source guards, like every other renderer
   check in this repo (runCardStatus.test.mjs names the same reason: no DOM
   test harness and new dependencies are forbidden); the loop side is guarded
   by reading its source. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const loop = at('../src/main/domains/agent-runtime/internal/loop.ts')
const view = at('../src/renderer/src/agentView.ts')
const contract = at('../src/shared/contracts/agent.ts')

/** The guard pattern must catch a violation before it can clear the file. */
function guards(rx, text, sample) {
  assert.ok(rx.test(sample), 'positive control: the pattern must match the sample violation')
  assert.ok(!rx.test(text), 'guard: the pattern must not match the real file')
}

test('the streamed content appends to the answer while the run streams', () => {
  // the fold of a token event is the append; a replacement that appended
  // instead of overwriting would break clauses 2 and 3
  assert.ok(/case 'token':\s*\n\s*view\.answer \+= ev\.text/.test(view), 'a token event appends its text')
  assert.ok(/case 'answer_replace':[\s\S]{0,220}?view\.answer = ev\.text/.test(view), 'a replacement overwrites the answer')
  // positive control: the append line the guard pins exists in this shape
  assert.ok(/view\.answer \+= ev\.text/.test("case 'token':\n      view.answer += ev.text"), 'positive control')
})

test('the answer turn lands the exact final text over whatever streamed', () => {
  // the loop sends the exact final text as one replacement on the answer
  // turn (and on the step-limit answer), never as a replay of chunks
  assert.ok(/kind: 'answer_replace', runId, text: answer/.test(loop), 'the answer turn replaces with the exact text')
  assert.ok(/kind: 'answer_replace', runId, text: finalText/.test(loop), 'the step-limit answer replaces with the exact text')
  guards(/i \+= 80/, loop, 'for (let i = 0; i < answer.length; i += 80) send(x)')
})

test('a turn that is not the answer takes its streamed text back out', () => {
  // tool narration, announce nudge, verify nudge, stopped, fatal, timeout
  // and cut all replace the streamed text with empty
  const replaces = loop.match(/kind: 'answer_replace', runId, text: ''/g)?.length ?? 0
  assert.ok(replaces >= 6, `the non-answer turns replace with empty text (found ${replaces})`)
  assert.ok(/send\(\{ kind: 'answer_replace', runId, text: '' \}\)\n      const call: ToolCall/.test(loop), 'the tool turn takes its narration back')
})

test('a run that ends without an answer shows its note, not the narration', () => {
  // done fills the answer only while nothing streamed, so the stop note
  // ('Stopped by user.' and friends) still shows after the narration left
  assert.ok(/if \(!view\.answer && !endedWithError && !wasStopped\) view\.answer = ev\.summary/.test(view), 'done fills an empty answer with the summary')
  // and the stopped path empties the stream before the done goes out
  assert.ok(/send\(\{ kind: 'answer_replace', runId, text: '' \}\); return await finishStopped/.test(loop), 'a stopped run empties the stream')
})

test('the loop streams the content deltas live', () => {
  assert.ok(/onText\(chunk\.content\)/.test(loop), 'the content deltas reach the run live')
  assert.ok(/verdict\.forward/.test(loop) && /send\(\{ kind: 'token', runId, text: verdict\.forward \}\)/.test(loop), 'the deltas go out as token events, gated against raw tool JSON')
  // reasoning never streams into the answer: only content reaches onText
  guards(/onText\(chunk\.reasoning\)/, loop, 'if (chunk.reasoning) onText(chunk.reasoning)')
})

test('the provisional stream events do not reset the persist debounce', () => {
  const runs = at('../src/renderer/src/domains/chat/internal/agentRuns.ts')
  // a token or replacement event renders but never persists: the debounce
  // would otherwise be reset every chunk and a fast run's 'running' state
  // would never reach the disk the message-history check reads
  assert.ok(/if \(ev\.kind !== 'token' && ev\.kind !== 'answer_replace'\) schedulePersist\(\)/.test(runs), 'the stream events skip the persist debounce')
  // positive control: the unguarded per-event persist the guard removes,
  // scoped to handleAgentEvent so the other functions' own persist stays
  guards(/function handleAgentEvent\([\s\S]*?\n  schedulePersist\(\)\n\}/, runs, 'function handleAgentEvent(ev: AgentEvent): void {\n  schedulePersist()\n}')
})

test('the contract carries the replacement event and the renderer reads it', () => {
  assert.ok(/\{ kind: 'answer_replace'; runId: string; text: string \}/.test(contract), 'the event is in the shared contract')
  assert.ok(/case 'answer_replace':/.test(view), 'the renderer folds the replacement')
})

test('the writing reads like the finished card while the run streams', () => {
  const rich = at('../src/renderer/src/richRender.ts')
  // owner 2026-12-19: the open tail goes through the block renderer, so
  // headings, tables and lists read formatted while the model writes them
  assert.ok(/for \(const b of parseRichBlocks\(tail\)\) \{[\s\S]*?else renderBlockInto\(container, b\)/.test(rich), 'the open tail renders through the block renderer')
  // an artifact fence still open while streaming is being written, never 'incomplete'
  const writing = /if \(b\.kind === 'artifact' && b\.incomplete === 'unclosed'\) container\.appendChild\(buildWritingArtifactCard\(b\.meta, b\.text\)\)/
  assert.ok(writing.test("if (b.kind === 'artifact' && b.incomplete === 'unclosed') container.appendChild(buildWritingArtifactCard(b.meta, b.text))"), 'control: the pattern sees the writing branch')
  assert.ok(writing.test(rich), 'the streaming tail shows the writing card for an open artifact fence')
  assert.ok(/caret\.className = 'caret'/.test(rich), 'the caret stays at the end of the writing')
  // the old plain-text tail is gone for good
  guards(/export function renderStreamingInto\([\s\S]*?parts\.forEach\(\(part, idx\) => \{/, rich, 'export function renderStreamingInto(c: HTMLElement, t: string): void {\n  parts.forEach((part, idx) => {')
})

test('a claimed action without any tool call gets the claim nudge', () => {
  // owner 2026-12-19: the loop asks for the call when the reply claims a
  // completed action and no tool call ran in this run; after a real call the
  // claim is the answer again
  assert.ok(/claimsUnrunAction\(reply\.reply\.text\)/.test(loop), 'the lexical claim form is read')
  assert.ok(/claimedAction && runToolCalls === 0/.test(loop), 'the claim nudge fires only with no tool call yet')
  assert.ok(/runToolCalls\+\+/.test(loop), 'a tool call counts as run')
  const turn = at('../src/main/domains/agent-runtime/internal/turn.ts')
  assert.ok(/export function claimsUnrunAction/.test(turn), 'the claim detector is pure and exported')
  // owner 2026-12-19: the universal backstop: a one-word judge call, gated to
  // zero-tool runs whose answer reports results, so the nudge works in any
  // language without lexical forms for all of them
  assert.ok(/claimJudgeMessages\(promptContent, reply\.reply\.text\)/.test(loop), 'the judge call carries the request and the answer')
  assert.ok(/reportsResults\(reply\.reply\.text\)/.test(loop), 'the judge call is gated to result reports')
  // owner 2026-12-19: read on the prose only - a fenced block (a drawing, a
  // snippet) never sends the answer to the judge
  assert.ok(/export function reportsResults\(text: string\): boolean \{\n  const prose = text\.replace\(/.test(loop), 'the gate strips fenced blocks before it looks')
  assert.ok(/return RESULT_REPORT_RE\.test\(prose\)/.test(loop), 'the result-report pattern reads the prose')
  assert.ok(/judgeSaysClaim\(judged\.reply\.text\)/.test(loop), 'the judge verdict decides the nudge')
  // owner 2026-12-19: the live stream never carries raw tool JSON
  assert.ok(/createStreamGate\(\)/.test(loop), 'the turn opens a stream gate')
  assert.ok(/verdict\.clear !== null/.test(loop), 'the gate clears the card to the prose before the JSON')
})

test('no em or en dash in the changed files', () => {
  guards(/[–—]/, loop + view + contract + at('../src/renderer/src/richRender.ts') + at('../src/renderer/src/domains/chat/internal/runCard.ts'), 'a — dash')
})