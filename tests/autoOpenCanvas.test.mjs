/* Guard tests for the free chat auto-open (owner 2026-12-19): when a
    finalized free chat answer draws something or makes a canvas file (an
    artifact fence, an ordinary html code block), the canvas opens on the
    last canvas-carrying block - only while the streamed session is the one
    on screen and only in a folder-less chat (a project session keeps its
    Explorer). Every send goes through the agent (row 62), so the wiring
    lives in agentRuns.ts; the single-shot stream path no longer runs. Source guards, like the rest of the repo's tests: no DOM
    harness, no new dependencies. Every guard carries a positive control.
    Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const stream = at('../src/renderer/src/domains/chat/internal/stream.ts')
const ctrl = at('../src/renderer/src/domains/canvas/internal/controller.ts')
const runs = at('../src/renderer/src/domains/chat/internal/agentRuns.ts')

test('the agent run asks for the auto-open, gated on the chat on screen', () => {
  const re = /const autoOpenCanvas = state\.currentId === s\.id && !s\.workFolder/
  assert.ok(re.test('const autoOpenCanvas = state.currentId === s.id && !s.workFolder'),
    'control: the pattern sees the gate')
  assert.ok(re.test(runs), 'agentRuns.ts opens the canvas only for the folder-less chat on screen')
  assert.ok(/syncMessageArtifacts\(s, \{ id: run\.msg\.id, text: run\.msg\.answer \}, \{ autoOpenCanvas \}\)/.test(runs),
    'the finalized answer passes the flag to the controller')
  assert.ok(/\/```\(artifact\|html\)\/i\.test\(run\.msg\.answer\)/.test(runs),
    'an html-only answer reaches the controller too')
  assert.ok(!stream.includes('autoOpenCanvas'), 'the dead single-shot path carries no copy of the flag')
})

test('the controller opens the canvas on the last canvas-carrying block when asked', () => {
  const re = /if \(autoOpen && lastOpenable\) openCanvas\(lastOpenable\)/
  assert.ok(re.test('if (autoOpen && lastOpenable) openCanvas(lastOpenable)'),
    'control: the pattern sees the open call')
  assert.ok(re.test(ctrl), 'the auto-open ends in openCanvas on the last openable block')
  // the gate also counts an ordinary html fence for the auto-open path
  const gate = /!\(autoOpen && \/```html\/i\.test\(m\.text\)\)/
  assert.ok(gate.test('if (!m.text.includes("```artifact") && !(autoOpen && /```html/i.test(m.text))) return'),
    'control: the pattern sees the html fallback in the gate')
  assert.ok(gate.test(ctrl), 'the gate lets an html-only answer through for the auto-open')
  // an ordinary html block is tracked too, through the shared transient builder
  const track = /transientHtmlArtifact\(s\.id, b\.text\)/
  assert.ok(track.test('lastOpenable = transientHtmlArtifact(s.id, b.text)'),
    'control: the pattern sees the html tracking')
  assert.ok(track.test(ctrl), 'the auto-open tracks an ordinary html block as well')
})

test('the transient html artifact has one definition, used by both open paths', () => {
  const helper = /function transientHtmlArtifact\(sessionId: string, text: string\)/
  assert.ok(helper.test('function transientHtmlArtifact(sessionId: string, text: string): Artifact {'),
    'control: the pattern sees the definition')
  assert.equal(ctrl.match(/transientHtmlArtifact\(/g)?.length, 3,
    'the definition plus the button path and the auto-open path call it (no second copy)')
})

test('the chat panel button reopens the canvas on the newest artifact', () => {
  assert.ok(/export function toggleChatCanvas\(\): void/.test(ctrl), 'the toggle lives in the canvas controller')
  assert.ok(/if \(newest\) \{ openCanvas\(newest\); return \}/.test(ctrl), 'it opens the newest artifact when none is held')
})
