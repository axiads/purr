/* Guard tests for the right panel in folder-less chats (owner 2026-12-19):
   a normal conversation has no folder and no trajectory to show, so the
   panel waits off-screen and the canvas earns its space when it opens.
   Source guards, like the rest of the repo's tests: no DOM harness, no new
   dependencies. Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const layout = at('../src/renderer/src/shell/layout.ts')
const sessions = at('../src/renderer/src/domains/workspace/internal/sessions.ts')
const folder = at('../src/renderer/src/domains/workspace/internal/folder.ts')
const canvasView = at('../src/renderer/src/domains/canvas/internal/view.ts')
const main = at('../src/renderer/src/main.ts')
const hooks = at('../src/renderer/src/shell/hooks.ts')

const syncFn = /export function syncRightPanelVisibility\(\): void/
const folderRead = /layoutHooks\.hasWorkFolder\(\)/
const canvasRead = /layoutHooks\.canvasViewOpen\(\)/
const offToggle = /app\.classList\.toggle\('right-off', !layoutHooks\.canvasViewOpen\(\)\)/
const chatToggle = /if \(!layoutHooks\.hasWorkFolder\(\)\) \{\n    layoutHooks\.toggleCanvas\(\)\n    return\n  \}/
const tipSwap = /const tip = folder \? 'Files panel' : 'Canvas'/
const switchReapply = /panel's place\n  syncRightPanelVisibility\(\)/

test('the panel visibility rule lives in the shell and reads the hooks', () => {
  assert.ok(syncFn.test('export function syncRightPanelVisibility(): void {}'), 'control: the pattern sees the rule')
  assert.ok(syncFn.test(layout), 'the rule is exported from the shell')
  assert.ok(folderRead.test(layout), 'a session with a folder keeps the panel')
  assert.ok(canvasRead.test(layout), 'a folder-less chat shows the panel only for the canvas')
  assert.ok(offToggle.test(layout), 'without folder and canvas the panel goes off')
  assert.ok(!/manualRightOpen|setRightManualOpen/.test(layout), 'no manual-open state: in a chat the button is the canvas toggle')
  assert.ok(chatToggle.test("if (!layoutHooks.hasWorkFolder()) {\n    layoutHooks.toggleCanvas()\n    return\n  }"), 'control: the pattern sees the chat branch')
  assert.ok(chatToggle.test(layout), 'in a folder-less chat the panel button toggles the canvas')
  assert.ok(tipSwap.test(layout), 'the button is labelled Canvas in a chat, Files panel in a project')
})

test('the hooks carry the folder and the canvas state', () => {
  assert.ok(/hasWorkFolder\(\): boolean/.test(hooks), 'the folder hook is declared')
  assert.ok(/canvasViewOpen\(\): boolean/.test(hooks), 'the canvas hook is declared')
  assert.ok(/hasWorkFolder: \(\) => !!explorerSession\(\)\?\.workFolder/.test(main), 'main wires the folder from the session')
  assert.ok(/canvasViewOpen: \(\) => canvasViewOpen/.test(main), 'main wires the canvas view state')
  assert.ok(/toggleCanvas\(\): void/.test(hooks), 'the canvas toggle hook is declared')
  assert.ok(/toggleCanvas: \(\) => toggleChatCanvas\(\)/.test(main), 'main wires the canvas toggle')
  assert.ok(/syncRightPanelVisibility\(\)\n  await refreshEngineStatus/.test(main), 'the boot applies the rule once')
})

test('switches, folder changes and canvas views re-apply the rule', () => {
  assert.ok(switchReapply.test(sessions), 'a session switch re-applies the rule')
  assert.equal(folder.match(/syncRightPanelVisibility\(\)/g)?.length, 3, 'pick, choose-again and close all re-apply')
  assert.ok(/setRightView[\s\S]*?syncRightPanelVisibility\(\)/.test(canvasView), 'opening or closing the canvas re-applies')
})