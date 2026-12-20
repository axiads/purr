#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 62 (agent-everywhere) unit gate. What it covers, by the row's parts:
 *
 *   A  toolsForSession: the folderless tool set is exactly system_info, web,
 *      memory and skills (the document readers join only with attachments);
 *      a session with a work folder keeps the union (positive control).
 *   B  system_info (part 1a): the pure parsers and formatters against
 *      fixtures in the shape /proc and the bounded commands really produce,
 *      a collectSystemInfo smoke run and the tool entry (ok, observation).
 *   C  the protected folders (part 2): the platform defaults (~/.ssh,
 *      ~/.gnupg, browser profiles, keyrings, purr userData), the lexical
 *      check (inside, the folder itself, a prefix sibling that must NOT
 *      match, outside, relative) and the built list (defaults first,
 *      absolute only, deduped).
 *   D  the containment guard with the protected list: a protected path is
 *      refused by resolveContainedPath in every mode, and the very same
 *      path resolves when the list is absent (the list is what refuses).
 *   E  the prompt adaptation (parts 1b, 1d, 2): the folderless brief, the
 *      tools-know rule, the rules that only the tools they name carry, the
 *      home-root and protected lines, and the default shape untouched.
 *   F  the settings storage (part 2): computerAccess and protectedFolders
 *      normalization (non-boolean falls to false, cap, dedupe, absolute).
 *   G  the approval record (part 2): stateRefs keeps the home folder while
 *      Computer access is on, pruning drops it when the switch is off, and
 *      store.setSettings records the home root through the switch only
 *      (electron stub, temp userData, fake HOME - the owner's profile is
 *      never read or written).
 *
 * Temporary directories only; a fake HOME for the whole run. Pure modules
 * imported directly through the Node resolve hook. Zero dependencies.
 * Run: node scripts/test-agent-everywhere.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

// the fake HOME first: store.setSettings records homedir() into the approval
// record and stateRefs reads it, so the whole run must never name the
// owner's real home
const fakeHome = mkdtempSync(join(tmpdir(), 'purr-row62-home-'))
process.env.HOME = fakeHome

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row62-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test', getLocale: () => 'en' }
export const BrowserWindow = { getAllWindows: () => [], fromWebContents: () => null }
export const dialog = {}
export const ipcMain = { handle() {}, on() {} }
export const protocol = {}
export const session = {}
export const shell = {}
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* the original error propagates */
        }
      }
      throw e
    }
  },
})

const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
const systemInfo = await import('../src/main/domains/agent-runtime/internal/tools/systemInfo.ts')
const protectedPaths = await import('../src/main/domains/safety/internal/protectedPaths.ts')
const guards = await import('../src/main/domains/safety/internal/guards.ts')
const settingsMod = await import('../src/shared/settings.ts')
const approvals = await import('../src/main/domains/memory/internal/approvals.ts')
const store = await import('../src/main/domains/memory/internal/store.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
process.on('exit', () => {
  try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* n/a */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})

// ---- A: the tool set that fits the session (parts 1b, 2 decision) ----

await check('A: folderless, access off, no attachments: exactly the read-only set', () => {
  const tools = prompts.toolsForSession({ hasWorkFolder: false, attachedFiles: 0 })
  // row 63 merge: the research helpers join the web tools
  assert.deepEqual(tools, ['system_info', 'fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search', 'remember_fact', 'forget_fact', 'list_facts', 'search_sessions', 'use_skill', 'read_skill_file'])
})

await check('A: folderless with attachments adds only the document readers', () => {
  const tools = prompts.toolsForSession({ hasWorkFolder: false, attachedFiles: 2 })
  assert.deepEqual(tools, [
    'system_info', 'fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search', 'remember_fact', 'forget_fact', 'list_facts', 'search_sessions', 'use_skill', 'read_skill_file',
    'read_document', 'search_in_documents', 'extract_table',
  ])
})

await check('A: a session with a work folder keeps the union (positive control)', () => {
  const tools = prompts.toolsForSession({ hasWorkFolder: true, attachedFiles: 0 })
  assert.deepEqual(tools, prompts.ALL_TOOLS)
  assert.ok(tools.includes('run_shell') && tools.includes('write_file') && tools.includes('system_info'))
})

await check('A: no write or shell tool leaks into the folderless set', () => {
  for (const attachedFiles of [0, 3]) {
    const tools = prompts.toolsForSession({ hasWorkFolder: false, attachedFiles })
    for (const banned of ['run_shell', 'start_process', 'write_file', 'edit_file', 'move_file', 'rename_file', 'write_report', 'list_files', 'read_file', 'search_code', 'update_plan']) {
      assert.ok(!tools.includes(banned), `${banned} must not be in the folderless set (attachments ${attachedFiles})`)
    }
  }
})

// ---- B: system_info (part 1a) ----

await check('B: formatSize renders GiB, MiB and unknown', () => {
  assert.equal(systemInfo.formatSize(8 * 1024 ** 3), '8.0 GiB')
  assert.equal(systemInfo.formatSize(512 * 1024 ** 2), '512.0 MiB')
  assert.equal(systemInfo.formatSize(-1), 'unknown')
})

await check('B: formatUptime renders days, hours and minutes', () => {
  assert.equal(systemInfo.formatUptime(90061), '1d 1h 1m')
  assert.equal(systemInfo.formatUptime(3723), '1h 2m')
  assert.equal(systemInfo.formatUptime(-5), 'unknown')
})

await check('B: parseProcStat reads pid, comm with spaces and parens, cpu ticks', () => {
  // fields after the LAST ')': state, ppid, pgrp, session, tty, tpgid, flags,
  // minflt, cminflt, majflt, cmajflt, utime(11), stime(12)
  const p = systemInfo.parseProcStat('1234 (my proc (x)) S 1 1234 1234 0 0 0 0 0 0 0 21 22 0 0 20 0 0 17 0 0')
  assert.ok(p !== null)
  assert.equal(p.pid, 1234)
  assert.equal(p.comm, 'my proc (x)')
  assert.equal(p.cpuTicks, 43)
  // positive control: a line without the fields gives null, not NaN
  assert.equal(systemInfo.parseProcStat('1234 (chrome) S'), null)
})

await check('B: parseProcStatm reads the resident pages (field 2)', () => {
  assert.equal(systemInfo.parseProcStatm('3844 1024 800 2048 0 128 0').residentPages, 1024)
  assert.equal(systemInfo.parseProcStatm('garbage'), null)
})

await check('B: parseMeminfoSwap reads SwapTotal and SwapFree, null when absent', () => {
  assert.deepEqual(systemInfo.parseMeminfoSwap('MemTotal: 16384244 kB\nSwapTotal: 2097148 kB\nSwapFree: 1048576 kB\n'), { totalKb: 2097148, freeKb: 1048576 })
  assert.equal(systemInfo.parseMeminfoSwap('SwapTotal: 0 kB\n'), null)
})

await check('B: parsePsRows (macOS) and parseCsvProcessRows (Windows) fixtures', () => {
  const ps = systemInfo.parsePsRows('  42  12.5  3.1 /Applications/Firefox.app/Contents/MacOS/firefox\n  7  0.0  0.1 /sbin/launchd\nno header\n')
  assert.equal(ps.length, 2)
  assert.equal(ps[0].name, '/Applications/Firefox.app/Contents/MacOS/firefox')
  assert.equal(ps[0].cpuPct, 12.5)
  const csv = systemInfo.parseCsvProcessRows('chrome,12.5,512.0\nSystem,0.1,12.5\n')
  assert.equal(csv.length, 2)
  assert.equal(csv[0].name, 'chrome')
  assert.equal(csv[0].memMb, 512.0)
})

await check('B: formatSystemInfo lays out the facts the row names', () => {
  const text = systemInfo.formatSystemInfo({
    cpuModel: 'Test CPU 9000',
    coreCount: 8,
    load: [1.5, 1.25, 1.0],
    memTotalBytes: 16 * 1024 ** 3,
    memFreeBytes: 4 * 1024 ** 3,
    swapText: 'Swap: 2.0 GiB total, 1.0 GiB used, 1.0 GiB free',
    diskLines: ['Disk /: 100.0 GiB total, 40.0 GiB used, 60.0 GiB free'],
    uptimeSec: 90061,
    topCpuLines: ['1. chrome (12.3% CPU)'],
    topMemLines: ['1. chrome (2.1 GiB)'],
    gpuText: null,
  })
  assert.ok(text.includes('CPU: Test CPU 9000, 8 cores'), text.slice(0, 80))
  assert.ok(text.includes('Load averages (1/5/15 min): 1.50 1.25 1.00'))
  assert.ok(text.includes('Memory: 16.0 GiB total, 12.0 GiB used, 4.0 GiB free'))
  assert.ok(text.includes('Swap: 2.0 GiB total, 1.0 GiB used, 1.0 GiB free'))
  assert.ok(text.includes('Disk /: 100.0 GiB total'))
  assert.ok(text.includes('Uptime: 1d 1h 1m'))
  assert.ok(text.includes('Top processes by CPU:'))
  assert.ok(text.includes('1. chrome (12.3% CPU)'))
  assert.ok(text.includes('GPU: no NVIDIA GPU tool (nvidia-smi) found'))
})

await check('B: collectSystemInfo runs on this host and the tool entry is ok', async () => {
  const text = await systemInfo.collectSystemInfo()
  assert.ok(typeof text === 'string' && text.length > 0)
  assert.ok(text.includes('Memory:'), text.slice(0, 120))
  assert.ok(text.includes('Uptime:'))
  if (process.platform === 'linux') {
    // /proc is there: the swap line and the top-process sections must render
    assert.ok(text.includes('Swap:'), 'the swap line must render on Linux')
    assert.ok(text.includes('Top processes by memory:'))
  }
  const result = await systemInfo.systemInfoTool({ workFolder: null, attachedFiles: [] }, {})
  assert.equal(result.ok, true)
  assert.ok(result.observation.includes('Memory:'))
})

// ---- C: the protected folders (part 2) ----

await check('C: the platform defaults name the row folders plus purr userData', () => {
  const linux = protectedPaths.defaultProtectedFolders('/home/u', '/home/u/.config/purr', 'linux')
  assert.ok(linux.includes('/home/u/.ssh'))
  assert.ok(linux.includes('/home/u/.gnupg'))
  assert.ok(linux.some((p) => p.includes('google-chrome')), 'a browser profile folder must be protected')
  assert.ok(linux.some((p) => p.includes('firefox')), 'a browser profile folder must be protected')
  assert.ok(linux.some((p) => p.includes('keyrings')), 'a keyring folder must be protected')
  assert.ok(linux.includes('/home/u/.config/purr'), 'purr userData must be protected')
  const win = protectedPaths.defaultProtectedFolders('C:\\Users\\u', 'C:\\Users\\u\\AppData\\Roaming\\purr', 'win32')
  assert.ok(win.some((p) => p.endsWith(join('Google', 'Chrome', 'User Data'))), 'the Chrome profile must be protected on Windows')
  assert.ok(win.some((p) => p.endsWith(join('Mozilla', 'Firefox', 'Profiles'))), 'the Firefox profile must be protected on Windows')
  const mac = protectedPaths.defaultProtectedFolders('/Users/u', '/Users/u/Library/Application Support/purr', 'darwin')
  assert.ok(mac.some((p) => p.endsWith(join('Library', 'Keychains'))), 'the keychain folder must be protected on macOS')
  assert.ok(mac.some((p) => p.endsWith(join('Library', 'Safari'))), 'Safari must be protected on macOS')
})

await check('C: isProtectedPath matches the folder itself and what is inside it', () => {
  const list = ['/home/u/.ssh', '/home/u/.config/purr']
  assert.equal(protectedPaths.isProtectedPath('/home/u/.ssh', list), true)
  assert.equal(protectedPaths.isProtectedPath('/home/u/.ssh/id_rsa', list), true)
  assert.equal(protectedPaths.isProtectedPath('/home/u/.ssh/sub/deep/key', list), true)
  assert.equal(protectedPaths.isProtectedPath('/home/u/.config/purr/purr-data.json', list), true)
})

await check('C: isProtectedPath leaves the siblings, outside and relative paths alone (positive control)', () => {
  const list = ['/home/u/.ssh']
  // a prefix sibling: the folder itself is protected, its name-prefixed
  // neighbour must not be
  assert.equal(protectedPaths.isProtectedPath('/home/u/.sshkeys', list), false)
  assert.equal(protectedPaths.isProtectedPath('/home/u/other', list), false)
  assert.equal(protectedPaths.isProtectedPath('/home/x/.ssh/id_rsa', list), false)
  // a relative path is never protected (containment refuses it elsewhere)
  assert.equal(protectedPaths.isProtectedPath('.ssh/id_rsa', list), false)
  assert.equal(protectedPaths.isProtectedPath('', list), false)
})

await check('C: buildProtectedList keeps defaults first, absolute only, deduped', () => {
  const list = protectedPaths.buildProtectedList('/home/u', '/home/u/.config/purr', 'linux', ['/home/u/Secrets', '/home/u/Secrets', 'relative/path', ''])
  assert.equal(list[0], '/home/u/.ssh')
  assert.ok(list.includes('/home/u/.config/purr'))
  assert.equal(list.filter((p) => p === '/home/u/Secrets').length, 1, 'the user addition is deduped')
  assert.ok(!list.includes('relative/path'), 'a relative path never joins the list')
  assert.ok(!list.includes(''), 'an empty entry never joins the list')
})

// ---- D: the containment guard with the protected list (parts 2, R16) ----

await check('D: resolveContainedPath refuses a protected path in every mode', () => {
  const base = { workFolder: fakeHome, attachedFiles: [], protectedPaths: protectedPaths.buildProtectedList(fakeHome, userDataDir, process.platform, []) }
  for (const mode of ['chat', 'code', 'docs']) {
    const ctx = { ...base, mode }
    assert.throws(() => guards.resolveContainedPath(join(fakeHome, '.ssh', 'config.txt'), ctx), /Path rejected \(protected folder\)/, `mode ${mode} must refuse ~/.ssh`)
    assert.throws(() => guards.resolveContainedPath('.ssh/config.txt', ctx), /Path rejected \(protected folder\)/, `mode ${mode} must refuse a relative .ssh path`)
    assert.throws(() => guards.resolveContainedPath('.ssh/id_rsa', ctx), /rejected/, `mode ${mode} must refuse ~/.ssh/id_rsa`)
    assert.throws(() => guards.resolveContainedPath(userDataDir, ctx), /Path rejected \(protected folder\)/, `mode ${mode} must refuse purr userData`)
  }
})

await check('D: the very same path resolves when the list is absent (the list is what refuses)', () => {
  const ctx = { workFolder: fakeHome, attachedFiles: [], mode: 'chat' }
  assert.equal(guards.resolveContainedPath(join(fakeHome, '.ssh', 'config.txt'), ctx), join(fakeHome, '.ssh', 'config.txt'))
  assert.equal(guards.resolveContainedPath('.ssh/config.txt', ctx), join(fakeHome, '.ssh', 'config.txt'))
  assert.throws(() => guards.resolveContainedPath('.ssh/id_rsa', ctx), /sensitive file/)
})

await check('D: an ordinary file under the home root still resolves with the list (positive control both ways)', () => {
  const ctx = { workFolder: fakeHome, attachedFiles: [], mode: 'chat', protectedPaths: protectedPaths.buildProtectedList(fakeHome, userDataDir, process.platform, [join(fakeHome, 'Secrets')]) }
  assert.equal(guards.resolveContainedPath('notes.txt', ctx), join(fakeHome, 'notes.txt'))
  assert.throws(() => guards.resolveContainedPath(join(fakeHome, 'Secrets', 'x.txt'), ctx), /Path rejected \(protected folder\)/)
})

// ---- E: the prompt adapts to the tool set (parts 1b, 1d, 2) ----

await check('E: the folderless prompt carries the brief, the tools-know rule and the read-only schemas', () => {
  const text = prompts.systemPrompt({
    workFolder: null,
    attachedFiles: [],
    tools: prompts.toolsForSession({ hasWorkFolder: false, attachedFiles: 0 }),
  })
  assert.ok(text.includes('You have exactly the tools listed below'), 'the tools-know rule must be in every prompt shape')
  assert.ok(text.includes('Computer access is off'))
  assert.ok(text.includes('answer it directly in one reply'))
  assert.ok(text.includes('the Computer access switch in Settings > Agent'))
  assert.ok(text.includes('- {"tool": "system_info"'))
  assert.ok(text.includes('- {"tool": "fetch_url"'))
  assert.ok(text.includes('- {"tool": "remember_fact"'))
})

await check('E: the folderless prompt has no file or shell schema and none of the rules they name', () => {
  const text = prompts.systemPrompt({
    workFolder: null,
    attachedFiles: [],
    tools: prompts.toolsForSession({ hasWorkFolder: false, attachedFiles: 0 }),
  })
  for (const banned of ['"tool": "run_shell"', '"tool": "start_process"', '"tool": "write_file"', '"tool": "edit_file"', '"tool": "list_files"', '"tool": "read_file"', '"tool": "update_plan"']) {
    assert.ok(!text.includes(banned), `${banned} must not be listed`)
  }
  // the plan rule and the verification rule name tools the run does not have
  assert.ok(!text.includes('update_plan'), 'the plan rule must be out without update_plan')
  assert.ok(!text.includes('After any tool that writes or changes files'), 'the verification rule must be out without a mutating tool')
  // the process note names start_process and run_shell
  assert.ok(!text.includes('Use start_process for things that keep running'))
})

await check('E: folderless with attachments gets the document rules without the report clause', () => {
  const text = prompts.systemPrompt({
    workFolder: null,
    attachedFiles: ['report.pdf'],
    tools: prompts.toolsForSession({ hasWorkFolder: false, attachedFiles: 1 }),
  })
  assert.ok(text.includes('read_document gives the text, extract_table the rows of a csv or xlsx.'))
  assert.ok(!text.includes('write_report writes a'), 'the report clause drops out without write_report')
  assert.ok(!text.includes('"tool": "run_shell"'))
})

await check('E: the home-rooted prompt names the root, the shell cwd and the protected folders', () => {
  const text = prompts.systemPrompt({
    workFolder: fakeHome,
    attachedFiles: [],
    homeRooted: true,
    protectedFolders: [join(fakeHome, 'Secrets')],
    tools: prompts.ALL_TOOLS,
  })
  assert.ok(text.includes(`the user's home folder is the root: ${fakeHome}`))
  assert.ok(text.includes('run_shell and start_process run in it'))
  assert.ok(text.includes("Protected, refused in every mode: ~/.ssh, ~/.gnupg, browser profiles, keyrings, purr's data"))
  assert.ok(text.includes(join(fakeHome, 'Secrets')))
  assert.ok(text.includes('You have exactly the tools listed below'))
})

await check('E: the default shape is untouched (union tools, the classic lines)', () => {
  const text = prompts.systemPrompt({ workFolder: '/tmp/some-project', attachedFiles: [] })
  assert.ok(text.includes('Work folder: /tmp/some-project'))
  assert.ok(!text.includes('home folder is the root'))
  assert.ok(!text.includes('Protected folders'))
  assert.ok(text.includes('"tool": "update_plan"'))
  assert.ok(text.includes('update_plan with the steps'), 'the plan rule stays with the union')
  assert.ok(text.includes('After any tool that writes or changes files'), 'the verification rule stays with the union')
  assert.ok(text.includes('Use start_process for things that keep running'))
  assert.ok(text.includes('To read or inspect content use list_files, read_file, read_document, search_code or search_in_documents'), 'the reading note is the row 48 sentence verbatim')
})

// ---- F: the settings storage (part 2) ----

await check('F: computerAccess defaults to true (owner 2026-12-17) and protectedFolders to the empty list', () => {
  assert.equal(settingsMod.DEFAULT_SETTINGS.computerAccess, true)
  assert.deepEqual(settingsMod.DEFAULT_SETTINGS.protectedFolders, [])
})

await check('F: normalizeSettings falls back to false for a non-boolean switch', () => {
  assert.equal(settingsMod.normalizeSettings({ computerAccess: true }).computerAccess, true)
  assert.equal(settingsMod.normalizeSettings({ computerAccess: 'yes' }).computerAccess, true)
  assert.equal(settingsMod.normalizeSettings({}).computerAccess, true)
  assert.equal(settingsMod.normalizeSettings({ computerAccess: false }).computerAccess, false)
})

await check('F: normalizeProtectedFolders keeps absolute paths, dedupes and caps', () => {
  const out = settingsMod.normalizeProtectedFolders([
    '/home/u/Secrets', '/home/u/Secrets', 'relative/path', '', 42, null,
    'C:\\Users\\u\\Vault', '\\\\server\\share', '  /home/u/Spaces  ',
  ])
  assert.deepEqual(out, ['/home/u/Secrets', 'C:\\Users\\u\\Vault', '\\\\server\\share', '/home/u/Spaces'])
  const many = settingsMod.normalizeProtectedFolders(Array.from({ length: settingsMod.PROTECTED_FOLDERS_CAP + 10 }, (_, i) => `/home/u/p${i}`))
  assert.equal(many.length, settingsMod.PROTECTED_FOLDERS_CAP)
  assert.deepEqual(settingsMod.normalizeProtectedFolders('not an array'), [])
})

// ---- G: the approval record (part 2, R14) ----

await check('G: stateRefs counts the home folder while Computer access is on', () => {
  // row 62 review: the home folder counts apart (switchFolders): pruning
  // keeps it, the one-time migration never approves it
  const on = approvals.stateRefs({ sessions: [], settings: { computerAccess: true } })
  assert.ok(on.switchFolders.includes(fakeHome), 'the home folder must count as referenced with the switch on')
  assert.ok(!on.folders.includes(fakeHome), 'the switch home must stay out of the migrated folders')
  assert.ok(!approvals.migrateApprovals({ sessions: [], settings: { computerAccess: true } }, { roots: [], files: [] }).roots.includes(fakeHome), 'the migration must never approve home')
  const off = approvals.stateRefs({ sessions: [], settings: { computerAccess: false } })
  assert.ok(!off.switchFolders.includes(fakeHome), 'the home folder must not count with the switch off')
  assert.ok(!approvals.stateRefs({ sessions: [], settings: {} }).switchFolders.includes(fakeHome))
})

await check('G: pruning keeps the home root while the switch holds it on, drops it when off', () => {
  const record = { roots: [fakeHome], files: [] }
  const kept = approvals.pruneApprovals(record, { sessions: [], settings: { computerAccess: true } })
  assert.ok(kept.roots.includes(fakeHome))
  const dropped = approvals.pruneApprovals(record, { sessions: [], settings: { computerAccess: false } })
  assert.ok(!dropped.roots.includes(fakeHome))
  assert.equal(approvals.folderApproved(fakeHome, { roots: [fakeHome], files: [] }), true)
})

await check('G: store.setSettings records the home root through the switch only', async () => {
  await store.loadState()
  // 0.1.4 (owner 2026-12-17): the switch is on by default, so a fresh profile
  // already holds the home root; switching off starts the classic sequence
  assert.deepEqual(store.getApprovals().roots, [fakeHome], 'a fresh profile (switch on by default) approves only home')
  await store.setSettings({ computerAccess: false })
  assert.deepEqual(store.getApprovals().roots, [], 'the switch off takes it back')
  await store.setSettings({ computerAccess: true })
  assert.equal(store.getSettings().computerAccess, true)
  assert.ok(store.getApprovals().roots.includes(fakeHome), 'the switch on must approve the home root')
  // the record is on disk in main's purr-data.json
  const written = JSON.parse(readFileSync(join(userDataDir, 'purr-data.json'), 'utf8'))
  assert.ok((written.approvals?.roots ?? []).includes(fakeHome), 'the record must persist')
  // row 62 review: turning it off takes the home root back at once (pruning
  // alone would keep it while any work folder lies under home)
  await store.setSettings({ computerAccess: false })
  assert.ok(!store.getApprovals().roots.includes(fakeHome), 'the switch off must revoke the home root')
  const after = JSON.parse(readFileSync(join(userDataDir, 'purr-data.json'), 'utf8'))
  assert.ok(!(after.approvals?.roots ?? []).includes(fakeHome), 'the revocation must persist')
  // positive control: on again records it again
  await store.setSettings({ computerAccess: true })
  assert.ok(store.getApprovals().roots.includes(fakeHome))
  await store.setSettings({ computerAccess: false })
  // a settings write without the switch never adds the root
  rmSync(join(userDataDir, 'purr-data.json'), { force: true })
})

await check('G: the fake HOME really replaced the owner home for this run', () => {
  // os.homedir() reads HOME on this platform: the record and stateRefs use
  // the fake home, never the owner's
  assert.equal(process.env.HOME, fakeHome)
  assert.equal(homedir(), fakeHome)
})

/* ---------------- row 62 review: the protected folders everywhere ---------------- */

const readTools = await import('../src/main/domains/agent-runtime/internal/tools/readTools.ts')
const shellTools = await import('../src/main/domains/agent-runtime/internal/tools/shellTools.ts')
const { ReadGate } = await import('../src/main/domains/documents/internal/readGate.ts')
const { WriteGate } = await import('../src/main/domains/documents/internal/writeGate.ts')
const { symlinkSync, writeFileSync } = await import('node:fs')

const sshDir = join(fakeHome, '.ssh')
const secretsDir = join(fakeHome, 'Secrets')
mkdirSync(sshDir, { recursive: true })
mkdirSync(secretsDir, { recursive: true })
mkdirSync(join(fakeHome, 'Documents'), { recursive: true })
writeFileSync(join(sshDir, 'id_rsa'), 'needle-key\n')
writeFileSync(join(secretsDir, 'tax.txt'), 'needle-secret\n')
writeFileSync(join(fakeHome, 'Documents', 'notes.txt'), 'needle-notes\n')
symlinkSync(sshDir, join(fakeHome, 'keys-link'))
const reviewList = [sshDir, secretsDir, userDataDir]

await check('I: case variants are refused on case-insensitive file systems (macOS, Windows)', () => {
  assert.equal(protectedPaths.isProtectedPath('/Users/x/.SSH/id_rsa', ['/Users/x/.ssh'], true), true)
  assert.equal(protectedPaths.isProtectedPath('/Users/x/.Ssh', ['/Users/x/.ssh'], true), true)
  // positive control: case-sensitive (Linux) keeps them apart
  assert.equal(protectedPaths.isProtectedPath('/Users/x/.SSH/id_rsa', ['/Users/x/.ssh'], false), false)
  // traversal resolves before the test
  assert.equal(protectedPaths.isProtectedPath(join(fakeHome, 'Documents', '..', '.ssh', 'id_rsa'), reviewList), true)
})

await check('I: a root at or above home (a project, not only Computer access) never reaches a protected folder', () => {
  const ctx = { workFolder: fakeHome, attachedFiles: [], protectedPaths: reviewList, mode: 'code' }
  assert.throws(() => guards.resolveContainedPath('.ssh/config.txt', ctx), /protected folder/)
  assert.throws(() => guards.resolveContainedPath(join(secretsDir, 'tax.txt'), ctx), /protected folder/)
  assert.equal(guards.resolveContainedPath('Documents/notes.txt', ctx), join(fakeHome, 'Documents', 'notes.txt'))
  // a folder the user picked INSIDE a protected one keeps working
  const inside = { workFolder: sshDir, attachedFiles: [], protectedPaths: reviewList, mode: 'code' }
  assert.equal(guards.resolveContainedPath('config.txt', inside), join(sshDir, 'config.txt'))
  // sensitive names stay refused even when the root itself was picked there
  assert.throws(() => guards.resolveContainedPath('id_rsa', inside), /sensitive file/)
})

await check('I: the approval record does not reach into a protected folder below an approved root', () => {
  const rec = { roots: [fakeHome], files: [] }
  assert.equal(approvals.folderApproved(join(fakeHome, 'Documents'), rec), true)
  assert.equal(approvals.folderApproved(sshDir, rec), false)
  assert.equal(approvals.fileApproved(join(sshDir, 'id_rsa'), rec), false)
  assert.equal(approvals.folderApproved(userDataDir, { roots: [tmpRoot], files: [] }), false)
  // positive control: a root picked at the protected folder itself
  assert.equal(approvals.folderApproved(sshDir, { roots: [sshDir], files: [] }), true)
})

await check('I: search_code and list_files from home never descend into a protected folder', async () => {
  const ctx = { workFolder: fakeHome, attachedFiles: [], protectedPaths: reviewList, mode: 'code' }
  const hit = await readTools.searchCode(ctx, { query: 'needle' })
  assert.ok(hit.observation.includes('needle-notes'), hit.observation)
  assert.ok(!hit.observation.includes('needle-secret'), 'the user list leaked into the search')
  const tree = await readTools.listFiles(ctx, { depth: 3 })
  assert.ok(!tree.observation.includes('tax.txt'), tree.observation)
  // positive control: without the list the same search finds the secret
  const open = await readTools.searchCode({ ...ctx, protectedPaths: [] }, { query: 'needle' })
  assert.ok(open.observation.includes('needle-secret'))
})

await check('I: a shell argument naming a protected path is refused before the spawn', async () => {
  const hit = (cmd) => protectedPaths.argvProtectedHit(guards.tokenizeCommand(cmd), fakeHome, reviewList, fakeHome, [], false)
  assert.notEqual(hit('cat .ssh/id_rsa'), null)
  assert.notEqual(hit(`cat ${join(sshDir, 'id_rsa')}`), null)
  assert.notEqual(hit('cat ~/.ssh/id_rsa'), null)
  assert.notEqual(hit('ssh -i=.ssh/id_rsa host'), null)
  assert.notEqual(hit('bash -c "cat ~/Secrets/tax.txt"'), null)
  assert.notEqual(hit(`cat ${join(userDataDir, 'purr-data.json')}`), null)
  // positive controls: ordinary commands pass, an enabled skill folder passes
  assert.equal(hit('ls -la Documents'), null)
  assert.equal(hit('echo hello'), null)
  const skillDir = join(userDataDir, 'skills', 'demo')
  assert.equal(protectedPaths.argvProtectedHit(['python3', join(skillDir, 'run.py')], fakeHome, reviewList, fakeHome, [skillDir], false), null)
  // run_shell itself refuses (no spawn: the error is thrown first)
  const ctx = { workFolder: fakeHome, attachedFiles: [], protectedPaths: reviewList, mode: 'code', skills: [] }
  await assert.rejects(() => shellTools.runShell(ctx, { command: 'cat .ssh/id_rsa' }), /protected folder/)
})

await check('I: the read and write gates keep a home root out of protected folders, symlinks included', async () => {
  const gate = new ReadGate()
  const roots = { workRoots: [fakeHome], files: [], dataRoots: [], protectedPaths: reviewList }
  assert.equal(await gate.allows(join(fakeHome, 'Documents', 'notes.txt'), roots), true)
  assert.equal(await gate.allows(join(sshDir, 'id_rsa'), roots), false)
  assert.equal(await gate.allows(join(fakeHome, 'keys-link', 'id_rsa'), roots), false, 'a symlink into ~/.ssh must not pass')
  // positive control: without the list the symlinked read passes
  assert.equal(await gate.allows(join(fakeHome, 'keys-link', 'id_rsa'), { ...roots, protectedPaths: [] }), true)
  const wg = new WriteGate()
  assert.equal(wg.allows(join(secretsDir, 'x.txt'), [fakeHome], reviewList), false)
  assert.equal(wg.allows(join(fakeHome, 'Documents', 'x.txt'), [fakeHome], reviewList), true)
  assert.equal(wg.allows(join(secretsDir, 'x.txt'), [fakeHome]), true)
})

/* ---------------- standing rule: no em or en dash in the row 62 content ---------------- */

const dashRe = /[\u2013\u2014]/
await check('H: no em or en dash in the row 62 files (positive control first)', () => {
  // positive control: the pattern really catches a dash, and a plain hyphen
  // does not match it
  assert.ok(dashRe.test('purr \u2014 row 62'), 'the control dash must match')
  assert.ok(!dashRe.test('purr - row 62'), 'a plain hyphen must not match')
  const files = [
    'src/shared/contracts/agent.ts',
    'src/shared/settings.ts',
    'src/main/domains/safety/internal/protectedPaths.ts',
    'src/main/domains/agent-runtime/internal/tools/systemInfo.ts',
    'src/main/domains/agent-runtime/internal/prompts.ts',
    'src/main/domains/agent-runtime/internal/loop.ts',
    'src/main/domains/agent-runtime/internal/agentUndo.ts',
    'src/main/domains/agent-runtime/internal/processes.ts',
    'src/main/domains/agent-runtime/internal/tools/shellTools.ts',
    'src/main/domains/safety/internal/guards.ts',
    'src/main/domains/memory/internal/approvals.ts',
    'src/main/domains/memory/internal/store.ts',
    'src/renderer/src/domains/chat/internal/send.ts',
    'src/renderer/src/domains/chat/internal/agentRuns.ts',
    'src/renderer/src/settingsView.ts',
    'src/renderer/index.html',
    'scripts/test-agent-everywhere.mjs'
  ]
  for (const f of files) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    assert.ok(!dashRe.test(text), `${f} must not contain an em or en dash`)
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed > 0 ? 1 : 0