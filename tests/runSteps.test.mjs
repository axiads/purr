/* Unit tests for the run card's live line (owner 2026-12-18): the open tool
   call in present tense ("Reading solar.html…", "Editing tasky.php…") or
   'Thinking…' while no call is open; source guards check the card renders
   the line under the bar, the 1 s ticker rewrites it in place and the header
   no longer repeats the open call. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { currentStepText, openStepCall, stepKind } from '../src/renderer/src/domains/chat/internal/runSteps.ts'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const card = at('../src/renderer/src/domains/chat/internal/runCard.ts')
const html = at('../src/renderer/index.html')

test('the open call reads in present tense', () => {
  assert.equal(currentStepText({ calls: [{ tool: 'read_file', family: 'read', label: 'Read solar.html', ok: null }] }), 'Reading solar.html…')
  assert.equal(currentStepText({ calls: [{ tool: 'search_code', family: 'read', label: 'Searched function drawComet', ok: null }] }), 'Searching function drawComet…')
  assert.equal(currentStepText({ calls: [{ tool: 'edit_file', family: 'edit', label: 'Edited tasky.php', ok: null }] }), 'Editing tasky.php…')
  assert.equal(currentStepText({ calls: [{ tool: 'edit_file', family: 'edit', label: 'Edited', ok: null }] }), 'Editing…')
  assert.equal(currentStepText({ calls: [{ tool: 'run_shell', family: 'run', label: 'Ran php -l tasky.php', ok: null }] }), 'Running php -l tasky.php…')
})

test('the open call is the last one without an answer; none means thinking', () => {
  const calls = [
    { tool: 'read_file', family: 'read', label: 'Read a', ok: true },
    { tool: 'edit_file', family: 'edit', label: 'Edited a', ok: null },
    { tool: 'read_file', family: 'read', label: 'Read b', ok: true },
  ]
  assert.equal(openStepCall({ calls })?.label, 'Edited a')
  assert.equal(currentStepText({ calls }), 'Editing a…')
  const closed = calls.map((c) => ({ ...c, ok: true }))
  assert.equal(openStepCall({ calls: closed }), null)
  assert.equal(currentStepText({ calls: closed }), 'Thinking…')
  assert.equal(currentStepText({ calls: [] }), 'Thinking…')
  assert.equal(currentStepText({}), 'Thinking…')
})

test('an unknown tool keeps its family as the kind', () => {
  assert.equal(stepKind({ tool: 'read_file', family: 'run' }), 'read')
  assert.equal(stepKind({ tool: 'mystery', family: 'web' }), 'web')
})

test('the running card renders the live line and the ticker follows it', () => {
  const wired = /syncStepsLine\(steps, m\)/
  assert.ok(wired.test('syncStepsLine(steps, m)'), 'control: the pattern sees a sync call')
  assert.ok(wired.test(card), 'the card syncs its line on the first render')
  assert.equal(card.split('syncStepsLine(steps, m)').length - 1, 2, 'the first render and the 1 s ticker both sync the line')
  assert.ok(/\.run-steps-text\{[^}]*text-overflow:ellipsis/.test(html), 'control: the pattern sees the ellipsis style')
  assert.ok(/\.run-steps-text\{[^}]*text-overflow:ellipsis/.test(html), 'the line clips long labels')
})

test('the header no longer repeats the open call', () => {
  const headerHasOpenCall = /<span class="run-now">/
  assert.ok(headerHasOpenCall.test('<span class="run-now">x</span>'), 'control: the pattern sees an open-call span')
  assert.ok(!headerHasOpenCall.test(card), 'the running header carries the mood only')
})