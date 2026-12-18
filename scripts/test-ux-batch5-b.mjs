#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 58, track B (parts 2 and 4). Regression tests of the code parts:
 *
 *   58/2  the permission mode is GLOBAL and remembered: settings.permMode
 *         (normalized, mirrored into the legacy confirmDestructive), seeded
 *         once from the session that was active (migration), kept across a
 *         restart (a fresh load of the same file), moved by an old writer
 *         that flips only confirmDestructive; the agent loop reads ONLY the
 *         global value - a stale per-session field never decides a
 *         confirmation (fake model on a loopback port: write_file runs
 *         without a confirm event in Bypass, asks in Ask, even when the
 *         session carries the opposite old value). Source checks: the
 *         composer pill and Settings > Agent read and write the same
 *         setting, a new session carries no mode, Bypass keeps --warn.
 *   58/4  the connection form's one Save (source checks; the runtime suite
 *         drives the real form: name-only edit, wrong key, good fake).
 *
 * Temporary directories and a loopback fake on an ephemeral port only; no
 * real network, the owner's profile (~/.config/purr) is never read.
 * Zero dependencies. Run: node scripts/test-ux-batch5-b.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row58b-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test', getLocale: () => 'en' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const shell = { openPath: async () => '' }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try { return nextResolve(specifier + '.ts', context) } catch { /* original error below */ }
      }
      throw e
    }
  },
})

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const src = (p) => readFileSync(join(root, p), 'utf8')

const { normalizeSettings, migratePermMode, applyLegacyConfirm, defaultsCopy, permModeToast } = await import('../src/shared/settings.ts')
const store = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const { SCHEMA_VERSION } = store

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/* ---------------- 58/2: the setting itself ---------------- */

await check('58/2 normalize: a valid permMode is kept and mirrored into confirmDestructive', () => {
  assert.equal(normalizeSettings({ permMode: 'bypass' }).permMode, 'bypass')
  assert.equal(normalizeSettings({ permMode: 'bypass' }).confirmDestructive, false)
  assert.equal(normalizeSettings({ permMode: 'auto-accept', confirmDestructive: true }).confirmDestructive, false)
  assert.equal(normalizeSettings({ permMode: 'ask', confirmDestructive: false }).confirmDestructive, true)
  assert.equal(normalizeSettings({ permMode: 'nope' }).permMode, 'ask')
  assert.equal(defaultsCopy().permMode, 'ask')
})

await check('58/2 normalize: a file from before the row maps the old checkbox (on = Ask, off = Auto-accept edits)', () => {
  assert.equal(normalizeSettings({ confirmDestructive: true }).permMode, 'ask')
  assert.equal(normalizeSettings({ confirmDestructive: false }).permMode, 'auto-accept')
  assert.equal(normalizeSettings({}).permMode, 'ask')
})

await check('58/2 migration: the global value starts from the active session (currentId), never another one', () => {
  const sessions = [{ id: 's1', permMode: 'ask' }, { id: 's2', permMode: 'bypass' }]
  assert.equal(normalizeSettings(migratePermMode({ confirmDestructive: true }, sessions, 's2')).permMode, 'bypass')
  assert.equal(normalizeSettings(migratePermMode({ confirmDestructive: true }, sessions, 's1')).permMode, 'ask')
  // an active session without the field: the old checkbox decides
  assert.equal(normalizeSettings(migratePermMode({ confirmDestructive: false }, [{ id: 's3' }], 's3')).permMode, 'auto-accept')
  // a stored global value is never overwritten by a session
  assert.equal(normalizeSettings(migratePermMode({ permMode: 'ask' }, sessions, 's2')).permMode, 'ask')
})

await check('58/2 legacy writer: flipping only confirmDestructive moves permMode; a permMode write wins', () => {
  const prev = normalizeSettings({ permMode: 'ask' })
  assert.equal(normalizeSettings(applyLegacyConfirm({ ...prev, confirmDestructive: false }, prev)).permMode, 'auto-accept')
  const byp = normalizeSettings({ permMode: 'bypass' })
  // the composer sends permMode with a stale mirror: permMode wins
  assert.equal(normalizeSettings(applyLegacyConfirm({ ...byp, permMode: 'ask' }, byp)).permMode, 'ask')
  assert.equal(normalizeSettings(applyLegacyConfirm({ ...prev, permMode: 'bypass' }, prev)).permMode, 'bypass')
  // an unrelated write keeps Bypass
  assert.equal(normalizeSettings(applyLegacyConfirm({ ...byp, maxStepsCode: 7 }, byp)).permMode, 'bypass')
})

await check('58/2 toast words: Bypass says every session', () => {
  assert.match(permModeToast('bypass'), /^Bypass: every session runs without confirmations$/)
  assert.match(permModeToast('auto-accept'), /Permission mode: Auto-accept edits/)
})

/* ---------------- 58/2: store round trip and restart ---------------- */

const dataFile = join(userDataDir, 'purr-data.json')

await check('58/2 store: an old file migrates from the active session; Bypass survives a restart (fresh load)', async () => {
  writeFileSync(dataFile, JSON.stringify({
    version: SCHEMA_VERSION, currentId: 's2', projects: [],
    sessions: [{ id: 's1', title: 'a', messages: [], files: [], workFolder: null, permMode: 'ask' }, { id: 's2', title: 'b', messages: [], files: [], workFolder: null, permMode: 'bypass' }],
    settings: { confirmDestructive: true },
  }))
  await store.loadState()
  assert.equal(store.getSettings().permMode, 'bypass')
  // pick Ask, then Bypass again through settings:set (what the pill sends)
  let saved = await store.setSettings({ ...store.getSettings(), permMode: 'ask' })
  assert.equal(saved.permMode, 'ask')
  saved = await store.setSettings({ ...saved, permMode: 'bypass' })
  assert.equal(saved.permMode, 'bypass')
  assert.equal(JSON.parse(readFileSync(dataFile, 'utf8')).settings.permMode, 'bypass')
  // "restart": a fresh load of the same file, the active session now says
  // 'ask' - the stored global value wins, the session field is not read
  const disk = JSON.parse(readFileSync(dataFile, 'utf8'))
  disk.currentId = 's1'
  writeFileSync(dataFile, JSON.stringify(disk))
  const st = await store.loadState()
  assert.equal(st.settings.permMode, 'bypass')
  assert.equal(store.getSettings().permMode, 'bypass')
})

/* ---------------- 58/2: the loop reads the global value ---------------- */

function fakeModel(script) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        requests.push(JSON.parse(body))
        const step = script[Math.min(requests.length - 1, script.length - 1)]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: step } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })))
}

const work = join(tmpRoot, 'work')
mkdirSync(work, { recursive: true })

/** One run that asks for write_file. The confirm card (if any) is rejected,
    so a confirmation is visible both as the event and as the missing file. */
async function runWrite({ globalMode, sessionMode, settingsExtra = {}, omitGlobal = false, fileName }) {
  const fake = await fakeModel([
    `{"tool": "write_file", "args": {"path": "${fileName}", "content": "x"}}`,
    'Done.',
  ])
  const session = { id: `s-${Math.random().toString(36).slice(2)}`, title: 't', messages: [], files: [], workFolder: work, ...(sessionMode ? { permMode: sessionMode } : {}) }
  const other = { id: 's-other', title: 'o', messages: [], files: [], workFolder: work, permMode: 'ask' }
  writeFileSync(dataFile, JSON.stringify({
    version: SCHEMA_VERSION, sessions: [session, other], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'fake' }], ...(omitGlobal ? {} : { permMode: globalMode }), ...settingsExtra },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  const events = await new Promise((resolve) => {
    const evs = []
    loop.startAgentRun({ sessionId: session.id, prompt: 'Write the file.', filePaths: [] }, (ev) => {
      evs.push(ev)
      // deferred: the loop starts waiting right after it sends the card
      if (ev.kind === 'confirm') setTimeout(() => loop.confirmAgentRun(ev.runId, false), 20)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(evs)
    })
  })
  fake.server.close()
  return { events, written: existsSync(join(work, fileName)) }
}

await check('58/2 loop: global Bypass skips the confirmation even when the session still says Ask', async () => {
  const r = await runWrite({ globalMode: 'bypass', sessionMode: 'ask', fileName: 'bypass.txt' })
  assert.equal(r.events.some((e) => e.kind === 'confirm'), false, 'a confirm event in Bypass')
  assert.equal(r.written, true, 'the file was not written')
})

await check('58/2 loop: positive control - global Ask asks even when the session still says Bypass', async () => {
  const r = await runWrite({ globalMode: 'ask', sessionMode: 'bypass', fileName: 'ask.txt' })
  assert.equal(r.events.some((e) => e.kind === 'confirm' && e.call?.name === 'write_file'), true, 'no confirm event in Ask')
  assert.equal(r.written, false, 'a rejected write still wrote the file')
})

await check('58/2 loop: global Auto-accept edits runs write_file without the card', async () => {
  const r = await runWrite({ globalMode: 'auto-accept', sessionMode: 'ask', fileName: 'auto.txt' })
  assert.equal(r.events.some((e) => e.kind === 'confirm'), false)
  assert.equal(r.written, true)
})

await check('58/2 loop: an old file (no global value) runs with the active session mode it migrates from', async () => {
  const r = await runWrite({ omitGlobal: true, sessionMode: 'bypass', settingsExtra: { confirmDestructive: true }, fileName: 'migrated.txt' })
  assert.equal(r.events.some((e) => e.kind === 'confirm'), false)
  assert.equal(r.written, true)
})

/* ---------------- 58/2: source checks (renderer) ---------------- */

await check('58/2 source: the loop reads settings.permMode only, never session.permMode', () => {
  const s = src('src/main/domains/agent-runtime/internal/loop.ts')
  assert.ok(/const permMode: PermMode = isPermMode\(settings\.permMode\) \? settings\.permMode : 'ask'/.test(s))
  assert.ok(!/session\.permMode/.test(s), 'the loop still reads the session field')
})

await check('58/2 source: the composer pill reads and writes the global setting; a new session has no mode', () => {
  const perm = src('src/renderer/src/domains/chat/internal/permMode.ts')
  assert.ok(/api\.settings\.set\(\{ \.\.\.settings, permMode: v/.test(perm))
  assert.ok(/const v = settings\.permMode/.test(perm))
  assert.ok(!/s\.permMode\s*=/.test(perm) && !/cur\(\)/.test(perm), 'the pill still writes the session')
  const state = src('src/renderer/src/domains/workspace/internal/state.ts')
  const fn = state.slice(state.indexOf('export function newSession'), state.indexOf('export const cur'))
  assert.ok(!/permMode:/.test(fn), 'newSession still records a mode')
  // Bypass keeps the warning colour
  const html = src('src/renderer/index.html')
  assert.ok(/#permMode\[data-perm="bypass"\] \.dd-btn\{color:var\(--warn\);background:var\(--warn-soft\);/.test(html))
})

await check('58/2 source: Settings > Agent has the same three-way choice, no checkbox; the agent presets are gone (owner 2026-12-17)', () => {
  const html = src('src/renderer/index.html')
  assert.ok(!/id="setConfirmDestructive"/.test(html), 'the old checkbox is still there')
  for (const [id, v, label] of [['setPermAsk', 'ask', 'Ask'], ['setPermAuto', 'auto-accept', 'Auto-accept edits'], ['setPermBypass', 'bypass', 'Bypass']]) {
    assert.ok(new RegExp(`id="${id}" data-perm="${v}" role="radio">${label}<`).test(html), id)
  }
  const sv = src('src/renderer/src/settingsView.ts')
  assert.ok(/persist\(\{ \.\.\.settings, permMode: v \}/.test(sv))
  assert.ok(/on\('settings:changed'/.test(sv), 'the open settings do not follow the pill')
  // owner 2026-12-17: the Recommended/Careful/Fast preset chips were removed
  // from Settings (the three-way permMode choice stays); positive control:
  // the same negative search matches a sample that still carries a preset
  assert.ok(!/presetAgent/.test(sv) && !/presetAgent/.test(html), 'the removed presets are back')
  assert.ok(/presetAgent/.test('<button id="presetAgentFast"></button>'), 'positive control: the pattern must match a preset sample')
  // row 83: the segmented choice; Bypass on takes the .st-tab.on.warn style
  assert.ok(/btn\.classList\.toggle\('warn', on && bypass\)/.test(sv), 'Bypass is not in the warning colour in Settings')
  assert.ok(/\.st-tab\.on\.warn\{background:var\(--warn-soft\);color:var\(--warn\);\}/.test(html))
  const main = src('src/renderer/src/main.ts')
  assert.ok(/onChange: \(s\) => \{ setSettings\(s\); scheduleComposerMeter\(\); syncPermUI\(\) \}/.test(main), 'Settings does not move the pill')
})

/* ---------------- 58/4: the one Save (source checks) ---------------- */

await check('58/4 source: one Save button that tests, Save anyway on fail, Test as a link, Edit without Back', () => {
  const sv = src('src/renderer/src/settingsView.ts')
  assert.ok(!/cwSaveAnyway/.test(sv), 'a second save button is still built')
  assert.equal((sv.match(/save\.id = 'cwSave'/g) ?? []).length, 1)
  // row 83: a new cloud key that answered says 'Save and use <model>'
  assert.ok(/'Testing\.\.\.' : failed \? 'Save anyway' : useName \? `Save and use \$\{useName\}` : 'Save'/.test(sv))
  assert.ok(/btn\.className = failed \? 'st-btn big' : 'st-btn big primary'/.test(sv), 'Save anyway is not secondary')
  assert.ok(/if \(wizardSaveState === 'failed' \|\| nameOnlyEdit\(\)\) \{\n\s*await saveConnWizard\(false\)/.test(sv))
  // row 83: the wizard is a page of Settings > AI; '\u2190 AI' (and Cancel) go back, for Add and Edit alike
  assert.ok(/id="connWizardBack"/.test(src('src/renderer/index.html')) && /\$\('#connWizardBack'\)\.addEventListener\('click', \(\) => closeConnWizard\(\)\)/.test(sv), 'no way back from the wizard page')
  assert.ok(/testBtn\.setAttribute\('data-role', 'cw-test-link'\)/.test(sv))
  assert.ok(/'Saved'\)/.test(sv), 'no Saved toast')
})

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
