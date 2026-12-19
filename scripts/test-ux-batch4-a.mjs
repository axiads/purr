#!/usr/bin/env node
/**
 * Unit tests for row 56 (ux-batch-4), track A: parts 1, 2, 3, 5, 6, 7, 10,
 * 11 and 12. The pure rules of src/shared/uxBatch4a.ts and fileIcons.ts are
 * loaded directly (Node type stripping); the wiring of each rule into the
 * renderer sources and index.html is read as text. Part 11's parser checks
 * live in scripts/test-rich-render.mjs (the markdown renderer tests); the
 * DOM/layout checks of every part live in scripts/verify-runtime.mjs (V56a).
 *
 * No Electron, no DOM, no network, zero dependencies.
 * Run: node scripts/test-ux-batch4-a.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const src = (p) => readFileSync(join(root, p), 'utf8')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}: ${String(e && e.message ? e.message : e).slice(0, 300)}`)
  }
}

const ux = await import('../src/shared/uxBatch4a.ts')
const icons = await import('../src/renderer/src/fileIcons.ts')
const html = src('src/renderer/index.html')
const runCard = src('src/renderer/src/domains/chat/internal/runCard.ts')
const runActions = src('src/renderer/src/domains/chat/internal/runActions.ts')

/* ---------------- part 1: the run card header ---------------- */

await check('part 1: the run card header carries the purr mark (the logo alone; owner 2026-12-17 removed the wordmark beside it), not the prompt as a title', () => {
  assert.ok(!/run-title/.test(runCard), 'no .run-title element is built any more')
  assert.ok(!/esc\(m\.title\)/.test(runCard), 'the prompt (m.title) is not rendered in the card')
  assert.ok(/class="agent-mark run-mark">\$\{LOGO_SVG\}<\/span>/.test(runCard), 'the agent mark carries the LOGO_SVG alone')
  // owner 2026-12-19: the tok/s figure left the header; the footer row on
  // the ended card carries it (runCardFoot.test.mjs guards that row)
  assert.ok(!/class="run-meta mono"/.test(runCard), 'the stats left the header (owner 2026-12-19)')
  assert.ok(/\.run-top \.agent-mark\{margin-bottom:0;\}/.test(html), 'the mark sits on the header line')
})

/* ---------------- part 2: no local memory figure for a remote engine ---------------- */

await check('part 2: runMetaStats shows GB only for a local engine', () => {
  const local = ux.runMetaStats({ speed: 41.6, tokens: 512, vramGb: 5.24 })
  assert.deepEqual(local.map((s) => [s.role, s.value, s.unit]), [['speed', '42', 'tok/s'], ['tokens', '512', 'tok'], ['vram', '5.2', 'GB']])
  const remote = ux.runMetaStats({ speed: 30, tokens: 100, vramGb: null })
  assert.deepEqual(remote.map((s) => s.role), ['speed', 'tokens'])
  assert.ok(!remote.some((s) => s.unit === 'GB'), 'no GB figure on a remote connection')
  // a local engine with nothing loaded still reports its number (0.0 GB is real there)
  assert.equal(ux.runMetaStats({ speed: 0, tokens: 0, vramGb: 0 })[2].value, '0.0')
})

await check('part 2: the card and its live update use the loopback rule (localVramGb), never vramUsedGb directly', () => {
  // owner 2026-12-17: the redesigned run card shows only tok/s (no VRAM);
  // the copy-stats line keeps the loopback rule
  assert.ok(!/vramGb/.test(runCard), 'the run card shows a VRAM figure again')
  // owner 2026-12-19: the card update no longer builds header stats; the
  // footer row formats its own figures with formatTokSpeed
  assert.ok(!/runMetaStats\(/.test(runActions), 'the card update builds no header stats')
  assert.ok(!/vramUsedGb/.test(runCard) && !/vramUsedGb/.test(runActions), 'no unconditional VRAM figure left')
  const footer = src('src/renderer/src/domains/providers/internal/footer.ts')
  assert.ok(/export function localVramGb\(\): number \| null \{[\s\S]*?return known && isLoopbackConnection\(\) \? vramUsedGb\(\) : null/.test(footer))
  // the cards on screen follow the connection on every footer render
  assert.ok(/on\('engine:rendered', \(\) => \{ syncThinkUI\(\); syncRunMetaVram\(\) \}\)/.test(src('src/renderer/src/domains/chat/internal/messages.ts')))
})

/* ---------------- parts 3 and 5: the fine permission and reasoning controls ---------------- */

await check('parts 3/5: permission pill and reasoning trigger lose the outline; muted text; Bypass in --warn on --warn-soft', () => {
  assert.ok(/#permMode \.dd-btn,#btnReason\{border-color:transparent;background:transparent;color:var\(--text-3\);/.test(html))
  assert.ok(/#permMode \.dd-btn > svg,#btnReason > svg\{width:9px;height:9px;\}/.test(html), 'a smaller caret')
  assert.ok(/#permMode\[data-perm="bypass"\] \.dd-btn\{color:var\(--warn\);background:var\(--warn-soft\);border-color:transparent;\}/.test(html))
  assert.ok(!/#permMode\[data-perm="bypass"\] \.dd-btn\{[^}]*border-color:var\(--warn\)/.test(html), 'no warn outline any more')
  // owner 2026-12-17: the other two modes wear their own badge colours too
  assert.ok(/#permMode\[data-perm="ask"\] \.dd-btn\{color:var\(--accent\);background:var\(--accent-soft\);border-color:transparent;\}/.test(html), 'ask wears the accent badge')
  // owner 2026-12-17 (64c3535): auto-accept wears a light blue, not --ok
  assert.ok(/#permMode\[data-perm="auto-accept"\] \.dd-btn\{color:#6CB6FF;background:color-mix\(in srgb, #6CB6FF 12%, transparent\);border-color:transparent;\}/.test(html), 'auto-accept wears the light blue badge')
  const perm = src('src/renderer/src/domains/chat/internal/permMode.ts')
  assert.ok(/ico\.className = 'dd-ico'/.test(perm) && /permBtn\.prepend\(ico\)/.test(perm), 'the shield icon before the label')
  assert.ok(/#permDDSlot \.dd-btn span:not\(\.dd-ico\)\{display:none;\}/.test(html), 'the narrow composer keeps the shield')
})

/* ---------------- part 6: the chat left of the editor ---------------- */

await check('part 6: splitOrder puts the chat first side by side, document order otherwise', () => {
  const o = ux.splitOrder(true)
  assert.ok(Number(o.chat) < Number(o.divider) && Number(o.divider) < Number(o.editor), 'chat | divider | editor')
  assert.deepEqual(ux.splitOrder(false), { chat: '', divider: '', editor: '' })
})

await check('part 6: dockWidthFromPointer grows with the pointer from main\'s left edge', () => {
  assert.equal(ux.dockWidthFromPointer(800, 300, 6), 497)
  assert.ok(ux.dockWidthFromPointer(900, 300, 6) > ux.dockWidthFromPointer(800, 300, 6), 'dragging right widens the chat')
  const split = src('src/renderer/src/shell/split.ts')
  assert.ok(/splitOrder\(editorViewOpen && !projectShown && !editorExpanded && !stacked\)/.test(split))
  assert.ok(/dockWidthFromPointer\(mv\.clientX, rect\.left, SPLIT_DIVIDER_PX\)/.test(split))
  assert.ok(!/rect\.right - mv\.clientX/.test(split), 'the old right-dock drag rule is gone')
})

/* ---------------- part 7: the app tooltip ---------------- */

await check('part 7: placeTip goes above, centred, kept inside the window; below when no room above', () => {
  const view = { width: 1280, height: 800 }
  const a = ux.placeTip({ left: 600, top: 400, width: 20, height: 20 }, { width: 100, height: 30 }, view)
  assert.equal(a.above, true)
  assert.equal(a.top, 400 - ux.TIP_GAP_PX - 30)
  assert.equal(a.left, 560)
  const leftEdge = ux.placeTip({ left: 0, top: 400, width: 10, height: 10 }, { width: 200, height: 30 }, view)
  assert.equal(leftEdge.left, ux.TIP_EDGE_PX)
  const rightEdge = ux.placeTip({ left: 1270, top: 400, width: 10, height: 10 }, { width: 280, height: 30 }, view)
  assert.equal(rightEdge.left, 1280 - 280 - ux.TIP_EDGE_PX)
  const top = ux.placeTip({ left: 600, top: 5, width: 20, height: 20 }, { width: 100, height: 30 }, view)
  assert.equal(top.above, false)
  assert.equal(top.top, 5 + 20 + ux.TIP_GAP_PX)
  assert.equal(ux.TIP_HOVER_DELAY_MS, 250)
})

await check('part 7: .help-q and the context ring use data-tip; cursor default; tooltip styled from existing variables', () => {
  assert.ok(!/class="help-q" title=/.test(html), 'no help-q keeps a native title')
  // row 63: the GitHub token row added one help-q (6 -> 7); row 62 added two
  // of the same pattern (Computer access, Protected folders): 9. The count
  // tracks the real markup, it is not weakened
  // row 83: the redesigned settings explain every row inline (the mockup's
  // description line under each title), so the '?' tips of the old settings
  // are gone; the rule that no help-q keeps a native title stays
  assert.equal((html.match(/class="help-q" data-tip="/g) ?? []).length, 0)
  assert.ok((html.match(/class="st-d"/g) ?? []).length >= 15, 'the settings rows carry their description line')
  assert.ok(/\.help-q\{[^}]*cursor:default;/.test(html))
  assert.ok(/#appTip\{position:fixed;[^}]*max-width:280px;[^}]*background:var\(--surface\);color:var\(--text-2\);/.test(html.replace(/\n\s*/g, '')))
  assert.ok(/font-size:12px/.test(html.slice(html.indexOf('#appTip{'), html.indexOf('#appTip{') + 600)))
  const meter = src('src/renderer/src/domains/chat/internal/meter.ts')
  assert.ok(/el\.dataset\.tip = ctxRingTip\(totalPart, \[\.\.\.titleParts, source\]\)/.test(meter) && !/el\.title = /.test(meter))
  const tip = src('src/renderer/src/shell/tooltip.ts')
  assert.ok(/document\.body\.appendChild\(tipEl\)/.test(tip), 'portalled to body')
  assert.ok(/ev\.key === 'Escape'/.test(tip) && /'focusout'/.test(tip) && /'focusin'/.test(tip), 'Escape/blur hide, focus shows')
  assert.ok(/initTooltips\(\)/.test(src('src/renderer/src/main.ts')), 'installed at boot')
})

/* ---------------- part 10: one 16px icon size ---------------- */

await check('part 10: Explorer icons are one 16px box; tabs/SCM 14px; glyphs drawn as strokes', () => {
  assert.ok(/\.etree-ico\{[^}]*width:16px;height:16px;\}/.test(html))
  assert.ok(/\.etree-ico svg\{width:16px;height:16px;/.test(html))
  assert.ok(/\.etab-ico svg\{width:14px;height:14px;\}/.test(html))
  assert.ok(/fileIconSvg\(fileIcon\(parts\.name\), 14\)/.test(src('src/renderer/src/sourceControl.ts')), 'SCM rows carry the glyph')
  assert.ok(/fileIconSvg\(fileIcon\(tab\.name\), 14\)/.test(src('src/renderer/src/explorerEditor.ts')), 'editor tabs at 14px')
  assert.ok(icons.fileIconSvg(icons.fileIcon('a.ts')).includes('width="16" height="16"'), 'the default size is 16')
  assert.equal(icons.fileIcon('Layout.astro').family, 'astro')
  assert.equal(icons.fileIcon('favicon.svg').family, 'picture')
  for (const name of ['a.json', 'a.css', 'a.html', 'Layout.astro', 'README.md']) {
    const svg = icons.fileIconSvg(icons.fileIcon(name))
    assert.ok(/<path /.test(svg), `${name} is drawn with paths`)
    assert.ok(!/<text /.test(svg), `${name} no longer draws a tiny text mark`)
  }
  // positive control: the badge family still draws its text (TS/JS)
  assert.ok(/<text /.test(icons.fileIconSvg(icons.fileIcon('a.ts'))))
})

/* ---------------- part 12: group header size ---------------- */

await check('part 12: the sidebar group header name is the session rows\' size; icon 16px; count unchanged', () => {
  const rowSize = /\.session-item \.s-name\{[^}]*font-size:([\d.]+px)/.exec(html.replace(/\n\s*/g, ''))?.[1]
  assert.equal(rowSize, '12.5px')
  assert.ok(/\.s-group-head \.s-group-name\{font-size:12\.5px;\}/.test(html))
  assert.ok(/\.s-group-head \.s-group-count\{font-family:var\(--mono\);font-size:9\.5px;/.test(html), 'count badge unchanged')
  assert.ok(/fileIconSvg\(headIcon, 16\)/.test(src('src/renderer/src/domains/workspace/internal/sidebar.ts')))
})

/* ---------------- part 13: General is selected like a project ---------------- */

await check('part 13: the General header takes .active when no project is the active group', () => {
  const side = src('src/renderer/src/domains/workspace/internal/sidebar.ts')
  assert.ok(/\(project \? activeProjectId === project\.id : activeProjectId === null\) \? ' active' : ''/.test(side))
  assert.ok(!/project && activeProjectId === project\.id \? ' active'/.test(side), 'the project-only rule is gone')
  // the one selected style serves both (no General-specific rule)
  assert.ok(/\.s-group-head\.active\{background:var\(--accent-soft\);color:var\(--accent\);/.test(html))
})

/* ---------------- part 14: the thin context bar is gone ---------------- */

await check('part 14: no #composerCtxTrack / #composerCtxFill element or code; the ring stays', () => {
  const meter = src('src/renderer/src/domains/chat/internal/meter.ts')
  assert.ok(!/composerCtxTrack|composerCtxFill/.test(html), 'the bar markup is gone')
  assert.ok(!/composerCtxTrack|composerCtxFill/.test(meter), 'the bar update code is gone')
  assert.ok(/id="composerCtxRingFill"/.test(html) && /paintCtxRing\(ratio\)/.test(meter), 'the ring stays')
})

/* ---------------- part 15: the ring is a button with a popover ---------------- */

await check('part 15: ctxWindowSource and ctxRingTip', () => {
  assert.equal(ux.ctxWindowSource(65536, 131072), 'set')
  assert.equal(ux.ctxWindowSource(undefined, 131072), 'server')
  assert.equal(ux.ctxWindowSource(undefined, undefined), 'fallback')
  assert.equal(ux.ctxWindowSource(0, undefined), 'fallback')
  const tip = ux.ctxRingTip('used 1.1k / 8.2k (13%)', ['system 900', 'estimate'])
  assert.ok(tip.startsWith('used 1.1k / 8.2k (13%)'), 'the numbers lead')
  assert.ok(tip.endsWith('estimate'))
})

await check('part 15: the ring is a focusable button with a pointer cursor; the popover uses .pop, Escape/outside close, Compact now = /compact', () => {
  assert.ok(/<button type="button" id="composerCtx"[^>]*aria-label="Context usage">/.test(html))
  assert.ok(/#composerCtx\{[^}]*cursor:pointer;/.test(html))
  const meter = src('src/renderer/src/domains/chat/internal/meter.ts')
  assert.ok(/ctxPop\.className = 'pop'/.test(meter) && /document\.body\.appendChild\(ctxPop\)/.test(meter), 'a .pop portalled to body')
  for (const role of ['ctx-used', 'ctx-window', 'ctx-source', 'ctx-pct', 'ctx-threshold', 'ctx-compact']) assert.ok(meter.includes(`'${role}'`), role)
  assert.ok(/void compactConversation\(\)/.test(meter), 'Compact now runs the /compact action')
  assert.ok(/compactConversation\(\)/.test(src('src/renderer/src/domains/chat/internal/slash.ts')), 'the same function /compact runs')
  assert.ok(/ev\.key === 'Escape' && ctxPop\?\.classList\.contains\('open'\)/.test(meter))
})

/* ---------------- standing rules ---------------- */

await check('no en/em dash in the files row 56 track A wrote', () => {
  for (const p of ['src/shared/uxBatch4a.ts', 'src/renderer/src/shell/tooltip.ts', 'scripts/test-ux-batch4-a.mjs']) {
    assert.ok(!new RegExp('[\\u2013\\u2014]').test(src(p)), p)
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_UX_BATCH4_A_TESTS_PASSED')
