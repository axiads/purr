/* Guard test for the right panel's minimum width (owner 2026-12-18): the
    floor is wide enough that the git panel's commit row (Commit, Stage all,
    Unstage all - 252px measured, plus the section's 32px padding) stays on
    one line. Source guard with a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const layout = readFileSync(fileURLToPath(new URL('../src/renderer/src/shell/layout.ts', import.meta.url)), 'utf8')

test('the right panel floor keeps the SCM commit row on one line', () => {
  const floor = /const RIGHT_PANEL_MIN_W = 310/
  assert.ok(floor.test('const RIGHT_PANEL_MIN_W = 310'), 'control: the pattern sees the floor')
  assert.ok(!floor.test('const RIGHT_PANEL_MIN_W = 280'), 'control: the pattern sees the old too-narrow floor')
  assert.ok(floor.test(layout), 'layout.ts carries the 310px floor')
  assert.ok(/Math\.max\(RIGHT_PANEL_MIN_W, w\)/.test(layout), 'the clamp uses the floor')
})