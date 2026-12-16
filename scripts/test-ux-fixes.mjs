#!/usr/bin/env node
/**
 * Unit tests for row 50 (ux-fixes), the owner's additions 1-8 of
 * 2026-12-15: the pure rules in src/shared/uxFixes.ts, the run-card fold
 * of the 'actions' plan source (src/renderer/src/agentView.ts), and the
 * wiring of each rule into the renderer/main sources (read as text).
 *
 * No Electron, no DOM, zero dependencies (Node's TypeScript stripping
 * loads the .ts modules). On main before row 50 uxFixes.ts does not
 * exist, so every check below fails there.
 * Run: node scripts/test-ux-fixes.mjs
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

const ux = await import('../src/shared/uxFixes.ts')
const { applyAgentEvent } = await import('../src/renderer/src/agentView.ts')

const mainTs = rendererMainSource()
const explorerTs = src('src/renderer/src/explorerEditor.ts')

/* ---------------- item 4: the effective work folder ---------------- */

const projects = [{ id: 'p1', name: 'axiads-com', rootFolder: '/home/u/axiads-com' }]

await check('50/4: a project session with workFolder null works in the project folder', () => {
  assert.equal(ux.effectiveWorkFolder({ workFolder: null, projectId: 'p1' }, projects), '/home/u/axiads-com')
  assert.equal(ux.effectiveWorkFolder({ projectId: 'p1' }, projects), '/home/u/axiads-com')
})

await check('50/4: the session folder wins; General and removed projects give null', () => {
  assert.equal(ux.effectiveWorkFolder({ workFolder: '/x', projectId: 'p1' }, projects), '/x')
  assert.equal(ux.effectiveWorkFolder({ workFolder: null, projectId: null }, projects), null)
  assert.equal(ux.effectiveWorkFolder({ workFolder: null, projectId: 'gone' }, projects), null)
  assert.equal(ux.effectiveWorkFolder(null, projects), null)
})

await check('50/4: fixProjectSessionFolders fixes persisted project sessions only', () => {
  const sessions = [
    { id: 'a', workFolder: null, projectId: 'p1' },
    { id: 'b', workFolder: '/own', projectId: 'p1' },
    { id: 'c', workFolder: null, projectId: null },
  ]
  assert.equal(ux.fixProjectSessionFolders(sessions, projects), 1)
  assert.equal(sessions[0].workFolder, '/home/u/axiads-com')
  assert.equal(sessions[1].workFolder, '/own')
  assert.equal(sessions[2].workFolder, null)
})

await check('50/4: main resolves the folder through the same rule (Explorer/SCM, agent loop, undo/diff)', () => {
  // row 59 part 2: the same rule, then main's approval check. Row 62 part 2:
  // the home-rooted folderless session replaces the result with homedir(), so
  // the loop resolves into a variable first; the guard pins the rule call.
  assert.match(src('src/main/domains/documents/internal/explorerIpc.ts'), /return requireApprovedFolder\(effectiveWorkFolder\(session/)
  assert.match(src('src/main/domains/agent-runtime/internal/loop.ts'), /effectiveWorkFolder\(session, persisted\?\.projects \?\? \[\]\)/)
  // row 62 part 2: agentUndo resolves the run root through ONE shared helper
  // (sessionRunRoot - the effective folder, or home for a folderless session
  // with Computer access on), so the pinned count is 1, not the two inline
  // calls it replaced
  assert.equal((src('src/main/domains/agent-runtime/internal/agentUndo.ts').match(/effectiveWorkFolder\(session/g) ?? []).length, 1)
})

await check('50/4: the renderer fixes sessions on load and the top bar uses the effective folder', () => {
  assert.match(mainTs, /fixProjectSessionFolders\(state\.sessions, projects\)/)
  assert.match(mainTs, /const folder = effectiveWorkFolder\(s, projects\)\n  folderBtn\.textContent = topBarFolderLabel\(folder\)/)
})

/* ---------------- item 3: titles and empty sessions ---------------- */

await check('50/3: the automatic title is short, cut at a word, first letter upper-case', () => {
  assert.equal(ux.sessionTitleFromPrompt('fix the title in Base.astro'), 'Fix the title in Base.astro')
  const long = ux.sessionTitleFromPrompt('please change the hero section headline and the footer links on every page of the site')
  assert.ok(long.endsWith('...'), long)
  assert.ok(long.length <= ux.AUTO_TITLE_MAX + 3, long)
  assert.ok(!/^please/i.test(long), long)
  assert.equal(ux.sessionTitleFromPrompt('```js\nfoo bar\n```'), 'Foo bar')
  assert.equal(ux.sessionTitleFromPrompt('https://example.com'), 'Untitled chat')
  assert.equal(ux.sessionTitleFromPrompt('', 'Image question'), 'Image question')
})

await check('50/3: autoTitleFor names a session with messages, keeps a real title, leaves an empty one', () => {
  assert.equal(ux.autoTitleFor({ title: 'New session', messages: [] }), null)
  assert.equal(ux.autoTitleFor({ title: 'New session', messages: [{ role: 'user', kind: 'text', text: 'summarize the Q3 report' }] }), 'Summarize the Q3 report')
  assert.equal(ux.autoTitleFor({ title: 'My title', messages: [{ role: 'user', kind: 'text', text: 'x' }] }), null)
  assert.equal(ux.autoTitleFor({ title: 'New session', messages: [{ role: 'user', kind: 'text', text: '', images: ['data:'] }] }), 'Image question')
  assert.notEqual(ux.autoTitleFor({ title: '', messages: [{ role: 'agent', kind: 'text', text: 'hi' }] }), 'New session')
})

await check('50/3: a typed title is trimmed to one line; empty is refused', () => {
  assert.equal(ux.cleanTypedTitle('  My   chat \n'), 'My chat')
  assert.equal(ux.cleanTypedTitle('   '), null)
  assert.equal(ux.cleanTypedTitle('x'.repeat(200)).length, 80)
})

await check('50/3: reusableEmptySession picks the current empty one first, then any empty one of the project', () => {
  const ss = [
    { id: 's1', messages: [], files: [], projectId: 'p1' },
    { id: 's2', messages: [{}], files: [], projectId: 'p1' },
    { id: 's3', messages: [], files: [], projectId: 'p1' },
    { id: 's4', messages: [], files: ['/a'], projectId: null },
    { id: 's5', messages: [], files: [], projectId: null },
  ]
  assert.equal(ux.reusableEmptySession(ss, 'p1', 's3')?.id, 's3')
  assert.equal(ux.reusableEmptySession(ss, 'p1', 's2')?.id, 's1')
  assert.equal(ux.reusableEmptySession(ss, null, null)?.id, 's5')
  assert.equal(ux.reusableEmptySession(ss, 'p9', null), null)
})

await check('50/3: the renderer titles on send and on load, reuses empties in New session, the project + and /clear, renames by double-click', () => {
  assert.match(mainTs, /const autoTitle = autoTitleFor\(s\)/)
  assert.ok((mainTs.match(/reusableEmptySession\(state\.sessions/g) ?? []).length >= 3)
  assert.match(mainTs, /\$\('#sessionList'\)\.addEventListener\('dblclick'/)
  assert.match(mainTs, /\$\('#sessionTitle'\)\.addEventListener\('dblclick'/)
  assert.ok(!/s\.title === 'New session'\) \{\n\s+s\.title = text\.length > 34/.test(mainTs), 'the old 34-char title path is gone')
})

/* ---------------- item 5: the header count ---------------- */

await check('50/5: the header says N files in folder, never a bare count of attachments', () => {
  assert.equal(ux.folderCountLabel(42, false, true), '42 files in folder')
  assert.equal(ux.folderCountLabel(1, false, true), '1 file in folder')
  assert.equal(ux.folderCountLabel(3000, true, true), '3000+ files in folder')
  assert.equal(ux.folderCountLabel(null, false, true), '')
  assert.equal(ux.folderCountLabel(5, false, false), '')
  assert.ok(!/\$\{s\.files\.length\} files/.test(mainTs), 'the header no longer counts attachments as files')
})

await check('50/5: the count comes from main over the same walk as list_files (explorer:count)', () => {
  const ipc = src('src/main/domains/documents/internal/explorerIpc.ts')
  assert.match(ipc, /ipcMain\.handle\('explorer:count'/)
  assert.match(ipc, /walkTree\(workFolder, \{\s*fileFilter: 'code',\s*alsoKeep: ALLOWED_EXTENSIONS/)
  assert.match(src('src/preload/index.ts'), /invoke\('explorer:count'/)
  assert.match(mainTs, /api\.explorer\.count\(\{ sessionId: s\.id \}\)/)
})

/* ---------------- item 6: plan steps from the real actions ---------------- */

await check('50/6: actionPhase names the step after the real action', () => {
  assert.equal(ux.actionPhase('list_files', {}, false).label, 'Scan project files')
  assert.equal(ux.actionPhase('read_file', { path: 'src/layouts/Base.astro' }, false).label, 'Read Base.astro')
  assert.equal(ux.actionPhase('edit_file', { path: 'src/layouts/Base.astro' }, false).label, 'Edit Base.astro')
  assert.equal(ux.actionPhase('read_file', { path: 'src/layouts/Base.astro' }, true).label, 'Verify changes')
  assert.equal(ux.actionPhase('run_shell', { command: 'npm run build' }, true).label, 'Verify changes')
  assert.equal(ux.actionPhase('run_shell', { command: 'npm run build' }, false).label, 'Run npm run build')
  assert.equal(ux.mergedPhaseLabel('read', 'Read a.ts', 3, 3), 'Read 3 files')
})

await check('50/6: the loop sends source actions instead of the static plan; Answer stays', () => {
  const loop = src('src/main/domains/agent-runtime/internal/loop.ts')
  assert.match(loop, /if \(planIsStatic\) send\(\{ kind: 'plan', runId, steps: \[\], source: 'actions' \}\)/)
  assert.match(loop, /label: 'Answer', status: 'running' \}\]\n\s+planIsStatic = false/)
})

await check('50/6: the run card folds real-action steps with timers, never a static label', () => {
  const r = 'run-50-6'
  const t0 = 1000
  applyAgentEvent(r, { kind: 'plan', runId: r, steps: [], source: 'actions' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's1', ts: t0 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: t0 + 10, call: { id: 'c1', name: 'list_files', args: {} } })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: t0 + 500, ok: true, tool: 'list_files' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's2', ts: t0 + 600 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: t0 + 610, call: { id: 'c2', name: 'read_file', args: { path: 'src/layouts/Base.astro' } } })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's2', ts: t0 + 900, ok: true, tool: 'read_file' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's3', ts: t0 + 1000 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: t0 + 1010, call: { id: 'c3', name: 'edit_file', args: { path: 'src/layouts/Base.astro' } } })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's3', ts: t0 + 1500, ok: true, tool: 'edit_file' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's4', ts: t0 + 1600 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: t0 + 1610, call: { id: 'c4', name: 'read_file', args: { path: 'src/layouts/Base.astro' } } })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's4', ts: t0 + 1800, ok: true, tool: 'read_file' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's5', ts: t0 + 1900 })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's5', ts: t0 + 2400, ok: true, detail: 'answered' })
  const v = applyAgentEvent(r, { kind: 'done', runId: r, summary: 'Done', stats: { evalCount: 1, evalDurationNs: 1, ttftMs: 1, totalMs: 1, tokPerSec: 1 } })
  assert.deepEqual(v.steps.map((s) => s.label), ['Scan project files', 'Read Base.astro', 'Edit Base.astro', 'Verify changes'])
  assert.ok(v.steps.every((s) => s.state === 'done'), JSON.stringify(v.steps.map((s) => s.state)))
  assert.deepEqual(v.steps.map((s) => s.durS), ['0.5s', '0.3s', '0.5s', '0.2s'])
  assert.ok(!v.steps.some((s) => /Read the documents|Extract the information|Write the summary|Inspect the project tree|Step \d/.test(s.label)))
  assert.equal(v.calls.length, 4)
})

await check('50/6: consecutive reads merge (Read 2 files); a failure marks the step stopped', () => {
  const r = 'run-50-6b'
  applyAgentEvent(r, { kind: 'plan', runId: r, steps: [], source: 'actions' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's1', ts: 0 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: 1, call: { id: 'c1', name: 'read_file', args: { path: 'a.ts' } } })
  applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's1', ts: 100, ok: true, tool: 'read_file' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's2', ts: 200 })
  applyAgentEvent(r, { kind: 'tool_call', runId: r, ts: 201, call: { id: 'c2', name: 'read_file', args: { path: 'b.ts' } } })
  const v = applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 's2', ts: 300, ok: false, tool: 'read_file', detail: 'cut' })
  assert.deepEqual(v.steps.map((s) => s.label), ['Read 2 files'])
  assert.equal(v.steps[0].state, 'stopped')
  assert.equal(v.steps[0].durS, '0.3s')
})

await check('50/6: a model update_plan replaces the action steps (labels from update_plan)', () => {
  const r = 'run-50-6c'
  applyAgentEvent(r, { kind: 'plan', runId: r, steps: [], source: 'actions' })
  applyAgentEvent(r, { kind: 'step_start', runId: r, stepId: 's1', ts: 0 })
  applyAgentEvent(r, { kind: 'plan', runId: r, steps: [{ id: 'p1', label: 'Find the header', status: 'running' }, { id: 'p2', label: 'Edit title', status: 'pending' }], source: 'model' })
  const v = applyAgentEvent(r, { kind: 'step_end', runId: r, stepId: 'p1', ts: 50, ok: true, tool: 'update_plan' })
  assert.deepEqual(v.steps.map((s) => s.label), ['Find the header', 'Edit title'])
})

/* ---------------- items 1/7: empty state and the footer pill ---------------- */

await check('50/1 + 57/3: the offline empty chat offers the two unified actions (Connect a cloud API, Set up a local model)', () => {
  // row 57 part 3: one wording everywhere, built by connectActionsRow
  const ca = readFileSync(new URL('../src/renderer/src/domains/providers/internal/connectActions.ts', import.meta.url), 'utf8')
  assert.match(ca, /CONNECT_CLOUD_LABEL = 'Connect a cloud API'/)
  assert.match(ca, /SETUP_LOCAL_LABEL = 'Set up a local model'/)
  assert.match(ca, /settingsViewHandle\?\.openConnectionsAdd\(\)/)
  assert.match(ca, /setupViewRef\?\.openWizard\(\)/)
  assert.match(mainTs, /connectActionsRow\(\{ roles: \{ cloud: 'empty-connect-api', local: 'empty-start-local' \}/)
  assert.match(mainTs, /if \(!engine\.online\) box\.appendChild\(offlineEmptyState\(\)\)/)
  assert.doesNotMatch(mainTs, /Start \/ Install Local Model|Connect External API/)
})

const basePill = { providerLabel: 'Basalt qwen4', baseUrl: 'http://192.0.2.20:8091', model: 'qwen4', probeOnline: true, answering: false, lastRequestOk: null, lastRequestAgeMs: Infinity }

await check('50/7: the pill names the real provider (Local · Ollama, Basalt qwen4) and the model', () => {
  assert.equal(ux.footerPill(basePill).text, 'Basalt qwen4')
  const local = ux.footerPill({ ...basePill, providerLabel: 'Ollama', baseUrl: 'http://localhost:11434', model: 'qwen3:8b' })
  assert.equal(local.text, 'Local · Ollama · qwen3:8b')
  assert.equal(local.where, 'Local · Ollama')
  assert.equal(local.state, 'online')
  assert.equal(ux.footerPill({ ...basePill, providerLabel: null }).text, 'No model connected')
})

await check('50/7: never offline while answering or right after a successful stream; offline only on a real failure', () => {
  assert.equal(ux.footerPill({ ...basePill, probeOnline: false, answering: true }).state, 'answering')
  assert.equal(ux.footerPill({ ...basePill, probeOnline: false, lastRequestOk: true, lastRequestAgeMs: 5000 }).state, 'online')
  assert.equal(ux.footerPill({ ...basePill, probeOnline: false, lastRequestOk: false, lastRequestAgeMs: 5000 }).state, 'offline')
  assert.equal(ux.footerPill({ ...basePill, probeOnline: false, lastRequestOk: true, lastRequestAgeMs: ux.REQUEST_OK_STICKY_MS + 1 }).state, 'offline')
  assert.equal(ux.footerPill({ ...basePill, probeOnline: false }).text, 'Basalt qwen4 · offline')
})

await check('50/7: the renderer feeds the pill from real request results and keeps a missed probe from flipping it', () => {
  assert.match(mainTs, /markRequestResult\(engine\.selectedProvider, !chunk\.error/)
  assert.match(mainTs, /markRequestResult\(engine\.selectedProvider, true\)/)
  assert.match(mainTs, /\(engine\.running \|\| recentRequestOk\(selId\)\)/)
  assert.match(mainTs, /const pill = pillView\(sel\)/)
  // the pill stays the button that opens the model/provider selector
  assert.match(mainTs, /\$\('#modelPill'\)\.addEventListener\('click'/)
})

/* ---------------- item 2: the editor opens on an agent edit ---------------- */

await check('50/2: after a run that changed files the first changed file opens in the editor', () => {
  assert.match(explorerTs, /const toOpen = changes\.find\(\(c\) => c\.status !== 'deleted'\)/)
  assert.match(explorerTs, /await openEditorFile\(toOpen\.path\)/)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_UX_FIXES_TESTS_PASSED')
