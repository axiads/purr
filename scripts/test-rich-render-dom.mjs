#!/usr/bin/env node
/* ============================================================
   purr - DOM-side harness for richRender.ts (row 04: clauses
   R07-R10, R13-R15).

   The Node suite (scripts/test-rich-render.mjs) covers the pure half.
   This harness covers the DOM half against a REAL browser DOM: it
   type-strips src/renderer/src/richRender.ts with the Node built-in
   (node:module stripTypeScriptTypes - no new dependency), inlines it
   together with scripts/rich-render-dom-checks.js and the app's own
   CSS (so the frozen palette variables resolve) into a page loaded in
   a hidden Electron BrowserWindow, and reports the check results.

   Safety: the harness Electron process has its own temporary userData
   directory, a hidden window, and its session prevents every download
   (will-download -> preventDefault). It never reads or writes the
   owner's purr profile and never touches the owner's purr processes.

   NOT a pipeline gate: it needs a display server and the Electron
   binary (both present on the dev machine); on a machine without a
   display it skips with the reason stated.
   ============================================================ */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const rootDir = dirname(scriptDir)

function fail(message) {
  console.log('DOM-HARNESS FAIL: ' + message)
  process.exit(1)
}

const electronBin = join(rootDir, 'node_modules', 'electron', 'dist', 'electron')
if (!existsSync(electronBin)) fail('the Electron binary is missing (' + electronBin + ')')
if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.log('SKIPPED: no display server (DISPLAY/WAYLAND_DISPLAY unset); the DOM harness needs one')
  process.exit(0)
}

const tsSource = readFileSync(join(rootDir, 'src', 'renderer', 'src', 'richRender.ts'), 'utf8')
// row 24: richRender.ts imports the pure shared/artifacts module; the harness
// inlines modules instead of resolving imports, so the artifacts code is
// inlined first (type-stripped, exports removed) and the import line itself
// is dropped from the richRender code
const artifactsSource = readFileSync(join(rootDir, 'src', 'shared', 'artifacts.ts'), 'utf8')
// row 35: richRender.ts imports the highlight module the same way; inline it
// too (type-stripped, exports removed) before the richRender code
const highlightSource = readFileSync(join(rootDir, 'src', 'renderer', 'src', 'highlight.ts'), 'utf8')
// row 47 part 2: richRender.ts imports the pure shared/links module too
const linksSource = readFileSync(join(rootDir, 'src', 'shared', 'links.ts'), 'utf8')
// row 64 part 1: richRender.ts imports the pure chart builder the same way;
// inline it too (type-stripped, exports removed)
const chartSource = readFileSync(join(rootDir, 'src', 'shared', 'chart.ts'), 'utf8')
const checksSource = readFileSync(join(scriptDir, 'rich-render-dom-checks.js'), 'utf8')
const indexHtml = readFileSync(join(rootDir, 'src', 'renderer', 'index.html'), 'utf8')

for (const [name, code] of [['richRender.ts', tsSource], ['artifacts.ts', artifactsSource], ['highlight.ts', highlightSource], ['links.ts', linksSource], ['chart.ts', chartSource], ['rich-render-dom-checks.js', checksSource]]) {
  if (code.includes('</script')) fail(name + ' carries a literal closing script tag; the inline harness page would break')
}

const artifactsCode = stripTypeScriptTypes(artifactsSource).replace(/^export\s+/gm, '')
const highlightCode = stripTypeScriptTypes(highlightSource).replace(/^export\s+/gm, '')
const linksCode = stripTypeScriptTypes(linksSource).replace(/^export\s+/gm, '')
const chartCode = stripTypeScriptTypes(chartSource).replace(/^export\s+/gm, '')
const moduleCode = stripTypeScriptTypes(tsSource)
  .replace(/^import[^\n]*from '\.\.\/\.\.\/shared\/artifacts'\n/gm, '')
  .replace(/^import[^\n]*from '\.\/highlight'\n/gm, '')
  .replace(/^import[^\n]*from '\.\.\/\.\.\/shared\/links'\n/gm, '')
  // row 64: the chart import AND the re-export block are multi-line
  .replace(/import\s*\{[\s\S]*?\}\s*from '\.\.\/\.\.\/shared\/chart'\n/gm, '')
  .replace(/export\s*\{[\s\S]*?\}\s*from '\.\.\/\.\.\/shared\/chart'\n/gm, '')
  .replace(/export\s+type\s*\{[^}]*\}\s*from '\.\.\/\.\.\/shared\/chart'\n/gm, '')
  .replace(/^export\s+/gm, '')
const inlinedCode = artifactsCode + '\n' + highlightCode + '\n' + linksCode + '\n' + chartCode + '\n' + moduleCode
const styles = [...indexHtml.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
if (!styles.includes('--accent')) fail('src/renderer/index.html carries no --accent variable; the palette check would be meaningless')

const harnessDir = join(tmpdir(), 'purr-rich-render-dom-harness')
mkdirSync(harnessDir, { recursive: true })

/* the Electron main process: hidden window, private userData, downloads
   prevented; polls the page for the check results and prints them */
const mainCjs = [
  "const { app, BrowserWindow, session } = require('electron')",
  "const path = require('node:path')",
  "app.setPath('userData', path.join(__dirname, 'userdata'))",
  "const downloads = []",
  "let exited = false",
  "function finish(code) { if (!exited) { exited = true; app.exit(code) } }",
  "app.whenReady().then(async () => {",
  "  session.defaultSession.on('will-download', (event, item) => {",
  "    event.preventDefault()",
  "    downloads.push(item.getFilename())",
  "  })",
  "  const win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })",
  "  win.webContents.on('render-process-gone', (e, details) => { console.log('HARNESS FATAL: render process gone (' + details.reason + ')'); finish(2) })",
  "  await win.loadFile(path.join(__dirname, 'harness.html'))",
  "  const timer = setInterval(async () => {",
  "    try {",
  "      const state = await win.webContents.executeJavaScript('({ done: window.__DONE__ === true, results: window.__RESULTS__ || [], fatal: window.__FATAL__ || null })')",
  "      if (!state.done) return",
  "      clearInterval(timer)",
  "      if (state.fatal) { console.log('HARNESS FATAL: ' + state.fatal); finish(2); return }",
  "      let failed = 0",
  "      for (const r of state.results) {",
  "        if (r.ok) console.log('PASS ' + r.name)",
  "        else { failed++; console.log('FAIL ' + r.name + ' :: ' + r.detail) }",
  "      }",
  "      console.log('DOWNLOADS ' + JSON.stringify(downloads))",
  "      console.log('DOMRESULT: ' + state.results.length + ' checks, ' + failed + ' failed')",
  "      finish(failed ? 1 : 0)",
  "    } catch (e) { /* the page may still be navigating; keep polling */ }",
  "  }, 150)",
  "  setTimeout(() => { console.log('HARNESS TIMEOUT after 45s'); finish(2) }, 45000)",
  "})",
].join('\n')
writeFileSync(join(harnessDir, 'main.cjs'), mainCjs)

const html = [
  '<!doctype html>',
  '<html>',
  '<head>',
  '<meta charset="utf-8">',
  '<style>',
  styles,
  '</style>',
  '</head>',
  '<body>',
  '<script type="module">',
  inlinedCode,
  checksSource,
  '</' + 'script>',
  '</body>',
  '</html>',
  '',
].join('\n')
writeFileSync(join(harnessDir, 'harness.html'), html)

const child = spawn(electronBin, [join(harnessDir, 'main.cjs')], {
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let sawResult = false
child.stdout.on('data', (chunk) => {
  const text = String(chunk)
  if (text.includes('DOMRESULT')) sawResult = true
  process.stdout.write(chunk)
})
child.stderr.on('data', (chunk) => process.stderr.write(chunk))
child.on('close', (code) => {
  if (code === 0 && sawResult) console.log('ALL_DOM_CHECKS_PASSED')
  process.exit(code === 0 ? 0 : (code ?? 1))
})