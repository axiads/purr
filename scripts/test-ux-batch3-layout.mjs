#!/usr/bin/env node
/**
 * Unit tests for row 47 (ux-batch-3), the layout parts done on
 * packages/47b-layout: (1) the project view's pseudo session id, (4) the
 * editor/chat split rules and the persisted ratio, (5) the attachment
 * chips above the composer input, (6) the Explorer's folder menu and the
 * removal of the 'Work folder' / 'Files in context' sections.
 *
 * The module under test (src/shared/layoutUx.ts) and src/shared/settings.ts
 * are pure; the markup checks read src/renderer/index.html as text and
 * parse just enough of it (no DOM library: zero dependencies). On main
 * (before row 47) layoutUx.ts does not exist and the markup still has the
 * two right-panel sections, so every check below fails there.
 * Run: node scripts/test-ux-batch3-layout.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rendererMainSource } from './renderer-source.mjs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}`)
    console.log(`      ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e}`)
  }
}

let L = null
try {
  L = await import('../src/shared/layoutUx.ts')
} catch (e) {
  console.log(`(layoutUx.ts did not load: ${e && e.message ? e.message : e})`)
}
const S = await import('../src/shared/settings.ts')
const html = readFileSync(join(root, 'src/renderer/index.html'), 'utf8')
// the markup without its comments (they name the removed sections)
const body = html.slice(html.indexOf('<body>')).replace(/<!--[\s\S]*?-->/g, '')
const ipcSrc = readFileSync(join(root, 'src/main/domains/documents/internal/explorerIpc.ts'), 'utf8')

/** The markup between an element's opening tag (found by its id) and the
    matching close tag of the same name (nesting counted). */
function elementById(id) {
  const open = new RegExp(`<([a-z]+)[^>]*\\sid="${id}"[^>]*>`, 'i').exec(body)
  if (!open) return null
  const tag = open[1]
  const re = new RegExp(`<${tag}\\b|</${tag}>`, 'gi')
  re.lastIndex = open.index + open[0].length
  let depth = 1
  let m
  while ((m = re.exec(body)) !== null) {
    depth += m[0].startsWith('</') ? -1 : 1
    if (depth === 0) return body.slice(open.index, m.index + m[0].length)
  }
  return null
}

/* ---------------- part 1: the project view ---------------- */

await check('part 1: projectViewSessionId / parseProjectViewSessionId round-trip; real ids are not project views', () => {
  assert.ok(L, 'layoutUx.ts loads')
  const id = L.projectViewSessionId('proj-abc')
  assert.equal(id, 'project:proj-abc')
  assert.equal(L.parseProjectViewSessionId(id), 'proj-abc')
  assert.equal(L.parseProjectViewSessionId('s12'), null)
  assert.equal(L.parseProjectViewSessionId('project:'), null)
  assert.equal(L.parseProjectViewSessionId(42), null)
  assert.equal(L.parseProjectViewSessionId(null), null)
})

await check('part 1: main resolves the project view id to the project rootFolder and refuses saves from it', () => {
  assert.match(ipcSrc, /parseProjectViewSessionId\(sessionId\)/)
  assert.match(ipcSrc, /rootFolder/)
  assert.match(ipcSrc, /Open a session to edit files\./)
})

await check('part 1: the main area has the project view (name, path, New session)', () => {
  const pv = elementById('projectView')
  assert.ok(pv, '#projectView exists')
  const main = elementById('chatColumn')
  assert.ok(main, '#chatColumn exists')
  for (const id of ['projectViewName', 'projectViewPath', 'btnProjectViewNew']) assert.ok(pv.includes(`id="${id}"`), id)
  const mainEl = body.slice(body.indexOf('<main>'), body.indexOf('</main>'))
  assert.ok(mainEl.includes('id="projectView"'), 'the project view lives in <main>')
})

/* ---------------- part 4: the editor / chat split ---------------- */

await check('part 4: splitSizes gives about half each at 1280x800 (main ~ 712px wide), the divider excluded', () => {
  assert.ok(L)
  const { editor, chat } = L.splitSizes(712, null)
  assert.equal(editor + chat, 712 - L.SPLIT_DIVIDER_PX)
  assert.ok(Math.abs(editor - chat) <= 1, `${editor} vs ${chat}`)
})

await check('part 4: splitSizes honours the ratio and the minimum widths', () => {
  const a = L.splitSizes(1400, 0.7)
  assert.equal(a.editor, Math.round((1400 - L.SPLIT_DIVIDER_PX) * 0.7))
  // a ratio that would leave the chat under the minimum is pushed back
  const b = L.splitSizes(700, 0.8)
  assert.ok(b.chat >= L.SPLIT_MIN_PX, JSON.stringify(b))
  const c = L.splitSizes(700, 0.2)
  assert.ok(c.editor >= L.SPLIT_MIN_EDITOR_PX, JSON.stringify(c))
  // too small for two minimums: an even split
  const d = L.splitSizes(400, 0.8)
  assert.ok(Math.abs(d.editor - d.chat) <= 1, JSON.stringify(d))
})

await check('part 4: ratioFromOffset clamps into the bounds and the min sizes', () => {
  assert.equal(L.ratioFromOffset(500, 1006), 0.5)
  assert.equal(L.ratioFromOffset(-50, 2006), L.SPLIT_MIN_RATIO)
  assert.equal(L.ratioFromOffset(5000, 2006), L.SPLIT_MAX_RATIO)
  const r = L.ratioFromOffset(10, 806)
  assert.ok(r * 800 >= L.SPLIT_MIN_EDITOR_PX - 1, `${r}`)
  const r2 = L.ratioFromOffset(790, 806)
  assert.ok((1 - r2) * 800 >= L.SPLIT_MIN_PX - 1, `${r2}`)
  // at 1280x800 (main ~712px) the divider really moves: ~40% is reachable
  assert.ok(Math.abs(L.ratioFromOffset(Math.round(706 * 0.4), 712) - 0.4) < 0.002)
})

await check('part 4: narrow windows (< 1100px) stack the editor and the chat', () => {
  assert.equal(L.isStackedSplit(1099), true)
  assert.equal(L.isStackedSplit(1100), false)
  assert.equal(L.isStackedSplit(1280), false)
})

await check('part 4: settings.editorSplitRatio defaults to null and normalizes into [0.2, 0.8]', () => {
  assert.equal(S.DEFAULTS?.editorSplitRatio ?? S.defaultsCopy().editorSplitRatio, null)
  const norm = (v) => S.normalizeSettings({ ...S.defaultsCopy(), editorSplitRatio: v }).editorSplitRatio
  assert.equal(norm(0.63), 0.63)
  assert.equal(norm(0.05), 0.2)
  assert.equal(norm(3), 0.8)
  assert.equal(norm('0.5'), null)
  assert.equal(norm(Number.NaN), null)
  assert.equal(S.normalizeSettings({}).editorSplitRatio, null)
})

await check('part 4: the editor section lives in <main> beside the chat column, with the divider between', () => {
  const mainEl = body.slice(body.indexOf('<main>'), body.indexOf('</main>'))
  const iEditor = mainEl.indexOf('id="editorSection"')
  const iDivider = mainEl.indexOf('id="splitDivider"')
  const iChat = mainEl.indexOf('id="chatColumn"')
  assert.ok(iEditor > 0 && iDivider > iEditor && iChat > iDivider, JSON.stringify({ iEditor, iDivider, iChat }))
  const right = elementById('rightPanel')
  assert.ok(right && !right.includes('id="editorSection"'), 'the editor is no longer a right-panel view')
  assert.ok(elementById('btnEditorExpand'), 'the maximise button stays')
})

/* ---------------- part 5: the attachment chips ---------------- */

await check('part 5: attachmentChip: name, muted size, full path title, remove label', () => {
  const c = L.attachmentChip('/home/u/work/report-q3.pdf', 2048)
  assert.deepEqual(c, { name: 'report-q3.pdf', size: '2 KB', title: '/home/u/work/report-q3.pdf', removeLabel: 'Remove report-q3.pdf' })
  assert.equal(L.attachmentChip('C:\\docs\\a.txt', 12).name, 'a.txt')
  assert.equal(L.attachmentChip('/x/y.bin', null).size, '')
  assert.equal(L.formatChipSize(3 * 1024 * 1024), '3.0 MB')
})

await check('part 5: the chips sit inside the composer frame, right above the input', () => {
  const composer = body.slice(body.indexOf('<div class="composer">'))
  const iChips = composer.indexOf('id="composerFiles"')
  const iInput = composer.indexOf('id="composerInput"')
  assert.ok(iChips > 0 && iInput > iChips, JSON.stringify({ iChips, iInput }))
})

await check("part 5: 'Files in context' left the right panel; '+ Add' is gone and 'Canvas' moved to the Artifacts section", () => {
  const right = elementById('rightPanel')
  assert.ok(right)
  assert.ok(!/Files in context/.test(right), 'no Files in context section')
  assert.ok(!body.includes('id="activeFiles"'), 'no #activeFiles list')
  assert.ok(!body.includes('id="btnAddFiles"'), "no '+ Add' (the paperclip adds)")
  const arts = elementById('artifactsSection')
  assert.ok(arts && arts.includes('id="btnCanvasOpen"'), 'Canvas lives in the Artifacts section')
  assert.ok(body.includes('id="btnAttach"'), 'the paperclip stays')
})

/* ---------------- part 6: the folder actions ---------------- */

await check('part 6: folderMenuItems: Change / Close / Reveal; project folders lock Change and Close', () => {
  const free = L.folderMenuItems({ hasFolder: true, inProject: false })
  assert.deepEqual(free.map((i) => [i.action, i.label, i.disabled]), [
    ['change', 'Change folder', false], ['close', 'Close folder', false], ['reveal', 'Reveal in file manager', false],
  ])
  const none = L.folderMenuItems({ hasFolder: false, inProject: false })
  assert.deepEqual(none.map((i) => i.disabled), [false, true, true])
  const proj = L.folderMenuItems({ hasFolder: true, inProject: true })
  assert.deepEqual(proj.map((i) => i.disabled), [true, true, false])
  assert.match(proj[0].title, /project folder/)
})

await check('part 6: topBarFolderLabel', () => {
  assert.equal(L.topBarFolderLabel('/a/b'), '/a/b')
  assert.equal(L.topBarFolderLabel(null), 'no folder')
  assert.equal(L.topBarFolderLabel(''), 'no folder')
})

await check("part 6: no 'Work folder' section; the Explorer has the root row + menu and the empty state", () => {
  const right = elementById('rightPanel')
  assert.ok(!/>\s*Work folder\s*</.test(right), 'no Work folder title')
  assert.ok(!body.includes('id="workFolder"') && !body.includes('id="btnWorkFolderClear"'), 'no work-folder row / clear button')
  const ex = elementById('explorerSection')
  assert.ok(ex && ex.includes('id="explorerRoot"') && ex.includes('id="btnExplorerRootMenu"'), 'root row with its menu button')
  assert.ok(ex.includes('id="btnExplorerChoose"') && />\s*Choose folder\s*</.test(ex), 'empty state with Choose folder')
  const menu = elementById('explorerFolderMenu')
  assert.ok(menu)
  for (const label of ['Change folder', 'Close folder', 'Reveal in file manager']) assert.ok(menu.includes(label), label)
  const chip = elementById('ctxChip')
  assert.ok(chip && chip.includes('<button') && chip.includes('id="ctxFolder"'), 'the top-bar path is a button')
})

await check('part 6: the folder dialog stub exists only in test mode', () => {
  const idx = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  assert.match(idx, /if \(hiddenTestMode\) \{\s*ipcMain\.handle\('fs:test-queue-pick-folder'/)
  const pre = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  assert.match(pre, /PURR_TEST_HIDDEN'\] === '1'\s*\?\s*\{\s*testQueuePickFolder/)
})

await check('integration A+B: the project view reads the run marks of the project sessions on its folder', () => {
  const run = (id) => ({ kind: 'run', agentRunId: id })
  const sessions = [
    { projectId: 'p1', workFolder: '/w/p1', messages: [{ kind: 'user' }, run('r1'), run('')] },
    { projectId: 'p1', workFolder: '/w/p1', messages: [run('r2'), { kind: 'run', agentRunId: null }] },
    { projectId: 'p1', workFolder: '/elsewhere', messages: [run('rX')] },
    { projectId: 'p2', workFolder: '/w/p1', messages: [run('rY')] },
    { projectId: null, workFolder: '/w/p1', messages: [run('rZ')] },
    { projectId: 'p1', workFolder: '/w/p1' },
  ]
  assert.deepEqual(L.projectViewRunMessages('/w/p1', sessions, 'p1').map((m) => m.agentRunId), ['r1', 'r2'])
  assert.deepEqual(L.projectViewRunMessages('/w/p1', [], 'p1'), [])
  const main = rendererMainSource()
  assert.match(main, /messages: projectViewRunMessages\(p\.rootFolder, state\.sessions, p\.id\)/, 'explorerSession uses it')
})

await check('integration A+B: a finished run refreshes the project view tree on the same folder', () => {
  const pv = { id: L.projectViewSessionId('p1'), workFolder: '/w/p1' }
  assert.equal(L.afterRunTarget(pv, { sessionId: 's1', workFolder: '/w/p1' }), 'tree')
  assert.equal(L.afterRunTarget(pv, { sessionId: 's1', workFolder: '/w/other' }), 'none')
  assert.equal(L.afterRunTarget(pv, { sessionId: 's1', workFolder: null }), 'none')
  assert.equal(L.afterRunTarget({ id: 's1', workFolder: '/w/p1' }, { sessionId: 's1', workFolder: '/w/p1' }), 'session')
  assert.equal(L.afterRunTarget({ id: 's2', workFolder: '/w/p1' }, { sessionId: 's1', workFolder: '/w/p1' }), 'none')
  assert.equal(L.afterRunTarget({ id: 's1', workFolder: null }, { sessionId: 's1', workFolder: '/w/p1' }), 'none')
  assert.equal(L.afterRunTarget(null, { sessionId: 's1', workFolder: '/w/p1' }), 'none')
  const ee = readFileSync(join(root, 'src/renderer/src/explorerEditor.ts'), 'utf8')
  assert.match(ee, /afterRunTarget\(s, \{ sessionId, workFolder: runFolder \}\)/, 'explorerAfterRun uses it')
  const main = rendererMainSource()
  assert.equal((main.match(/explorerAfterRun\(s\.id, ev\.runId, s\.workFolder\)/g) ?? []).length, 2, 'done and fatal error pass the run folder')
})

await check('no em or en dashes in the row 47 layout sources', () => {
  for (const f of ['src/shared/layoutUx.ts', 'scripts/test-ux-batch3-layout.mjs']) {
    const t = readFileSync(join(root, f), 'utf8')
    assert.ok(!/[\u2013\u2014]/.test(t), f)
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
