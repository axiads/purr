/* Guard tests for the artifact preview's name (owner 2026-12-18): the canvas
   iframe carries its name as aria-label, never as the title attribute, whose
   browser tooltip popped over the canvas on hover. Source guards, like the
   rest of the repo's tests: no DOM harness, no new dependencies. Every guard
   carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const controller = at('../src/renderer/src/domains/canvas/internal/controller.ts')
const serve = at('../src/renderer/src/domains/canvas/internal/serve.ts')

const titleAttr = /frame\.title = /
const ariaName = /frame\.setAttribute\('aria-label', `Artifact preview: /

test('the preview frame keeps its name without the hover tooltip', () => {
  assert.ok(titleAttr.test("frame.title = `Artifact preview: x`"), 'control: the pattern sees a title assignment')
  assert.ok(!titleAttr.test(controller), 'the controller does not set the title attribute')
  assert.ok(!titleAttr.test(serve), 'the server preview does not set the title attribute')
  assert.ok(ariaName.test("frame.setAttribute('aria-label', `Artifact preview: ${a.title}`)"), 'control: the pattern sees an aria name')
  assert.ok(ariaName.test(controller), 'the controller names the frame for screen readers')
  assert.ok(ariaName.test(serve), 'the server preview names the frame for screen readers')
})