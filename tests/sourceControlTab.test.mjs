/* Guard tests for the Source Control tab (owner 2026-12-18): the git panel
   left the Explorer stack and became the right panel's third tab, next to
   Explorer and Trajectory. The tab button shows only while the session's
   folder is a git repository; the section shows only while that tab is on.
   Source guards, like the rest of the repo's tests: no DOM harness, no new
   dependencies. Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const traj = at('../src/renderer/src/domains/chat/internal/trajectory.ts')
const scm = at('../src/renderer/src/sourceControl.ts')
const main = at('../src/renderer/src/main.ts')

const tabBtn = /data-rtab="scm" role="tab" aria-selected="false" style="display:none;"/
const scmHide = /#rightPanel\.scm-on > \.r-section\{display:none !important;\}/
const scmShow = /#rightPanel\.scm-on > #scmSection\{display:flex !important;/
const canvasKeep = /#rightPanel\.canvas-on > #canvasSection\{display:flex !important;\}/
const tabToggle = /classList\.toggle\('scm-on', tab === 'scm'\)/
const tabExport = /export function setRightTab\(next: RightTab\)/
const btnGate = /btn\.style\.display = wanted \|\| \(pending && h\.getRightTab\(\) === 'scm'\) \? '' : 'none'/
const secGate = /wanted && h\.getRightTab\(\) === 'scm' && !h\.isRightViewOpen\(\) \? '' : 'none'/
const fallback = /if \(!wanted && !pending && h\.getRightTab\(\) === 'scm'\) h\.setRightTab\('explorer'\)/
const hookTab = /getRightTab: \(\) => rightTab\(\)/
const hookSet = /setRightTab: \(tab\) => setRightTab\(tab\)/

test('the tab bar carries a Source Control button, hidden until a repository', () => {
  assert.ok(tabBtn.test('<button type="button" class="r-tab" data-rtab="scm" role="tab" aria-selected="false" style="display:none;">'), 'control: the pattern sees the hidden tab button')
  assert.ok(tabBtn.test(html), 'index.html has the Source Control tab button, hidden by default')
  // owner 2026-12-18: the tab label shortened to 'Source'
  const oldLabel = '</svg>Source Control'
  assert.ok(oldLabel === '</svg>Source Control', 'control: the pattern sees the old label')
  assert.ok(!html.includes(oldLabel), 'the tab no longer reads Source Control')
  assert.ok(html.includes('</svg>Source\n'), 'the tab label is Source')
})

test('the scm-on tab hides every other section and fills the panel with the git one', () => {
  assert.ok(scmHide.test('#rightPanel.scm-on > .r-section{display:none !important;}'), 'control: the pattern sees the hide rule')
  assert.ok(scmHide.test(html), 'scm-on hides the other sections')
  assert.ok(scmShow.test('#rightPanel.scm-on > #scmSection{display:flex !important;'), 'control: the pattern sees the show rule')
  assert.ok(scmShow.test(html), 'scm-on shows the git section')
  const offTab = '#rightPanel:not(.scm-on) > #scmSection{display:none !important;}'
  assert.ok(html.includes(offTab), 'off the Source Control tab (Explorer) the git section never shows')
  assert.ok(canvasKeep.test('#rightPanel.canvas-on > #canvasSection{display:flex !important;}'), 'control: the pattern sees the canvas exception')
  assert.ok(canvasKeep.test(html), 'the canvas view still wins over the scm tab')
})

test('the tab bar switches and exports the third tab', () => {
  assert.ok(tabToggle.test("panel?.classList.toggle('scm-on', tab === 'scm')"), 'control: the pattern sees the class toggle')
  assert.ok(tabToggle.test(traj), 'setTab toggles the scm-on panel class')
  assert.ok(tabExport.test('export function setRightTab(next: RightTab)'), 'control: the pattern sees the setter')
  assert.ok(tabExport.test(traj), 'trajectory.ts exports the tab setter')
})

test('source control shows its button only for a repository and its section only on its tab', () => {
  assert.ok(btnGate.test("if (btn) btn.style.display = wanted || (pending && h.getRightTab() === 'scm') ? '' : 'none'"), 'control: the pattern sees the button gate')
  assert.ok(btnGate.test(scm), 'the tab button follows the repository rule')
  assert.ok(secGate.test("wanted && h.getRightTab() === 'scm' && !h.isRightViewOpen() ? '' : 'none'"), 'control: the pattern sees the section gate')
  assert.ok(secGate.test(scm), 'the section shows only while the scm tab is on')
  assert.ok(fallback.test("if (!wanted && !pending && h.getRightTab() === 'scm') h.setRightTab('explorer')"), 'control: the pattern sees the fallback')
  assert.ok(fallback.test(scm), 'off a repository the tab falls back to Explorer')
  assert.ok(/applyScmVisibility\(status, !!s\?\.workFolder && status === null\)/.test(scm), 'a session switch waits for its status before leaving the tab')
})

test('main.ts injects the tab readers the chat domain owns', () => {
  assert.ok(hookTab.test('getRightTab: () => rightTab()'), 'control: the pattern sees the reader hook')
  assert.ok(hookTab.test(main), 'initSourceControl receives getRightTab')
  assert.ok(hookSet.test('setRightTab: (tab) => setRightTab(tab)'), 'control: the pattern sees the setter hook')
  assert.ok(hookSet.test(main), 'initSourceControl receives setRightTab')
})

test('the stacked git panel and its resize handle are gone', () => {
  assert.ok(/scm-resize/.test('<div class="scm-resize" id="scmResize"></div>'), 'control: the pattern sees the old handle')
  // the stacked panel's handle is gone; the graph block has its own (2026-12-18)
  assert.ok(!/id="scmResize"/.test(html), "the stacked panel's resize handle (id scmResize) is gone")
  assert.ok(/wireScmResize/.test('wireScmResize()'), 'control: the pattern sees the old wiring')
  assert.ok(!/wireScmResize/.test(scm), 'sourceControl.ts no longer wires a resize handle')
  assert.ok(/sectionWanted\(next\) && !h\.isRightViewOpen\(\) \? '' : 'none'/.test("sec.style.display = sectionWanted(next) && !h.isRightViewOpen() ? '' : 'none'"), 'control: the pattern sees the old stacked rule')
  assert.ok(/const show = sectionWanted\(status\)/.test('const show = sectionWanted(status) && !hooks.isRightViewOpen()'), 'control: the pattern sees the old stack decision')
  assert.ok(!/const show = sectionWanted\(status\)/.test(scm), 'sourceControl.ts no longer stacks the section under the Explorer')
})