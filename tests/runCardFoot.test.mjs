/* Guard tests for the ended run card's footer row (owner 2026-12-19): the
   copy, regenerate and delete buttons with the tok/s and token figures, the
   checks by reading the source files - the repo has no DOM test harness and
   new dependencies are forbidden, so these are source guards. Every absence
   guard carries a positive control: the same pattern must match a violation
   the test writes itself before it is allowed to clear the real file.
   Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const runCard = at('../src/renderer/src/domains/chat/internal/runCard.ts')
const runActions = at('../src/renderer/src/domains/chat/internal/runActions.ts')
const css = at('../src/renderer/index.html')

/** The guard pattern must catch a violation before it can clear the file. */
function guards(rx, text, sample) {
  assert.ok(rx.test(sample), 'positive control: the pattern must match the sample violation')
  assert.ok(!rx.test(text), 'guard: the pattern must not match the real file')
}

test('the footer row ends the card once the run ended', () => {
  assert.ok(
    /if \(m\.status !== 'running'\) card\.appendChild\(runFootRow\(m\)\)/.test(runCard),
    'the row is appended under the ended guard',
  )
  // positive control: the same append without the guard is the violation
  assert.ok(
    /if \(m\.status === 'running'\) card\.appendChild\(runFootRow\(m\)\)/.test("if (m.status === 'running') card.appendChild(runFootRow(m))"),
    'positive control',
  )
  const row = runCard.slice(runCard.indexOf('function runFootRow'))
  assert.ok(/regenerateRun\(m\)/.test(row), 'the middle button regenerates')
  assert.ok(/deleteRun\(m\)/.test(row), 'the last button deletes')
  assert.ok(/navigator\.clipboard\.writeText\(m\.answer/.test(row), 'the first button copies the answer')
  assert.ok(/copy\.disabled = !m\.answer/.test(row), 'copy stays disabled on a card without an answer')
  assert.ok(/formatTokSpeed\(m\.speed\)/.test(row), 'the footer shows the run tok/s through the one display rule')
  assert.ok(/m\.tokens\.toLocaleString\('en-US'\)/.test(row), 'the footer shows the token count')
})

test('regenerate replaces the card and re-sends the same request', () => {
  assert.ok(/export function regenerateRun\(m: RunMsg\): void/.test(runActions), 'regenerateRun is exported')
  const fn = runActions.slice(runActions.indexOf('export function regenerateRun'), runActions.indexOf('export function deleteRun'))
  assert.ok(/s\.messages\.splice\(i, 1\)/.test(fn), 'the old card leaves the list before the new run')
  assert.ok(/startAgentRun\(s, text, upTo, images\)/.test(fn), 'the same request starts again')
  assert.ok(/queueWhileBooting\(s, text, upTo, images, startAgentRun\)/.test(fn), 'a booting engine queues it, as the send path')
  assert.ok(/engine\.running/.test(fn), 'a running run blocks regenerate')
  assert.ok(/prev\.images \?\? \[\]/.test(fn), 'the user message images ride along')
  // positive control: a regenerate that stacked a user message would show one
  guards(/pushMessage\(/, fn, 'pushMessage({ role: \'user\', kind: \'text\', text })')
})

test('delete removes the card from the session history', () => {
  assert.ok(/export function deleteRun\(m: RunMsg\): void/.test(runActions), 'deleteRun is exported')
  const fn = runActions.slice(runActions.indexOf('export function deleteRun'))
  assert.ok(/s\.messages\.splice\(i, 1\)/.test(fn), 'the card leaves the list')
  assert.ok(/schedulePersist\(\)/.test(fn), 'the shorter list is persisted')
  // positive control: delete must not start anything of its own
  guards(/startAgentRun\(/, fn, 'void startAgentRun(s, text, upTo, images)')
})

test('the tok/s figure lives only in the footer row, not the header', () => {
  // owner 2026-12-19: the header's right-hand speed was removed; the footer
  // is its only place now
  guards(/data-role="speed"/, runCard, '<b data-role="speed">76</b> tok/s')
  guards(/run-meta/, runCard, '<span class="run-meta mono">76 tok/s</span>')
  assert.ok(/formatTokSpeed\(m\.speed\)/.test(runCard), 'the footer keeps the one display rule')
})

test('the footer row keeps the shared icon-button look', () => {
  assert.ok(/\.run-foot\{display:flex/.test(css), 'the row is a flex row')
  assert.ok(/\.run-foot \.icon-btn\{width:26px/.test(css), 'the buttons stay the shared icon buttons, a step smaller')
  assert.ok(/\.run-foot-stats\{font-size:10px;color:var\(--text-3\)/.test(css), 'the figures keep the muted mono look')
})

test('no em or en dash in the changed files', () => {
  guards(/[–—]/, runCard + runActions + css, 'a — dash')
})