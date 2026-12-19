/* Guard tests for the paced reveal of a streaming run answer (owner
   2026-12-19): the answer flows in a few characters per frame instead of
   jumping in 120 ms steps, only the answer element repaints, and a finished
   run always shows its whole answer. The reveal step is checked on a copy
   of its pure formula; the wiring by source guards with positive controls.
   Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const reveal = at('../src/renderer/src/domains/chat/internal/reveal.ts')
const runs = at('../src/renderer/src/domains/chat/internal/agentRuns.ts')
const card = at('../src/renderer/src/domains/chat/internal/runCard.ts')
const messages = at('../src/renderer/src/domains/chat/internal/messages.ts')

// the pure step, as reveal.ts writes it (the guard below pins the source)
const DRAIN = Number(/export const REVEAL_DRAIN_MS = (\d+)/.exec(reveal)?.[1])
function next(shown, target, dt) {
  if (shown >= target) return target
  const backlog = target - shown
  const step = Math.max(1, Math.ceil((backlog * Math.max(0, dt)) / DRAIN))
  return Math.min(target, shown + step)
}

test('the reveal step is the one in reveal.ts', () => {
  assert.ok(DRAIN > 0 && DRAIN <= 400, 'the backlog drains fast enough never to trail the model visibly')
  assert.ok(reveal.includes('const step = Math.max(1, Math.ceil((backlog * Math.max(0, dtMs)) / REVEAL_DRAIN_MS))'),
    'the source carries the formula the test copies')
})

test('a burst flows in over several frames and always catches up', () => {
  let shown = 0
  const frames = []
  for (let i = 0; i < 200 && shown < 300; i++) { shown = next(shown, 300, 16.7); frames.push(shown) }
  assert.ok(frames[0] > 0 && frames[0] < 60, 'the first frame shows a small part of a 300-char burst, not all of it')
  assert.ok(frames.length > 5, 'the burst spreads over frames')
  assert.equal(shown, 300, 'the reveal catches up')
  assert.ok(frames.every((v, i) => i === 0 || v >= frames[i - 1]), 'it never moves backwards')
  assert.equal(next(10, 10, 16.7), 10, 'nothing new, nothing moves')
  assert.equal(next(0, 5, 0), 1, 'a frame always advances at least one character')
})

test('the run on screen paces its answer and repaints only the answer element', () => {
  const pace = /paceAnswer\(runId, msg, \(\) => \{ if \(!repaintRunAnswer\(msg\)\) renderRunNow\(runId\) \}\)/
  assert.ok(pace.test('paceAnswer(runId, msg, () => { if (!repaintRunAnswer(msg)) renderRunNow(runId) })'), 'control: the pattern sees the wiring')
  assert.ok(pace.test(runs), 'agentRuns.ts hands the tokens to the pacer, with the whole card as the fallback')
  assert.ok(/export function repaintRunAnswer\(m: Msg\): boolean/.test(messages), 'the in-place answer repaint exists')
  assert.ok(/renderStreamingInto\(ans, revealedAnswer\(m\)\)/.test(messages), 'it paints the revealed part')
})

test('a finished run shows its whole answer', () => {
  assert.ok(/const shownAnswer = m\.status === 'running' \? revealedAnswer\(m\) : m\.answer/.test(card), 'only a running card reads the reveal')
  assert.ok(/else renderRichInto\(ans, m\.answer \?\? ''\)/.test(card), 'the final render uses the full answer')
})
