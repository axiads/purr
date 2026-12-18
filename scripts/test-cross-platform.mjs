#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 78 (cross-platform audit): the OS-specific behaviour of purr, in two
 * groups.
 *
 *   S*  simulated: the Windows (or macOS) rule is exercised on any OS through
 *       an injected platform, path.win32 or a fake file check. They run on
 *       every OS.
 *   R*  real OS: they spawn real processes and touch real files on the OS
 *       the script runs on. The release workflow runs this script on
 *       ubuntu-latest, windows-latest and macos-15-intel, so each R check is
 *       proved on all three; a check that only means something on one OS
 *       says so in its name ([win32 only] / [posix only]) and is skipped
 *       elsewhere with a printed SKIP line.
 *
 * Everything runs in temporary directories; no network, no engine, no
 * default engine port, never the owner's purr profile. Every process this
 * script starts is stopped by it (and only those). Zero dependencies.
 * Run: node scripts/test-cross-platform.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, readFileSync } from 'node:fs'
import { join } from 'node:path'
import path from 'node:path'
import { tmpdir } from 'node:os'

/* electron stub: tools.ts -> files.ts imports electron at module level
   (the pattern of scripts/test-shell-edit.mjs); never called here. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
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
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const os = await import('../src/main/lib/osCommand.ts')
const { tokenizeCommand } = await import('../src/main/domains/safety/internal/guards.ts')
const { adaptLineEndings } = await import('../src/main/domains/agent-runtime/internal/tools/editTools.ts')
const { relUnder, matchesGlob } = await import('../src/main/domains/documents/internal/codeTools.ts')
const { portableFileName, isWindowsReservedName } = await import('../src/shared/fileNames.ts')
const { diffRunFile } = await import('../src/main/domains/safety/internal/runDiff.ts')
const { executeTool } = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { ProcessRegistry } = await import('../src/main/domains/agent-runtime/internal/processes.ts')
// row 79 (the open items of row 78)
const { detectLineEnding, toLf, withLineEnding } = await import('../src/shared/lineEndings.ts')
const { windowsNameProblem, newNameError } = await import('../src/shared/fileNames.ts')
const { assertPortableNewName } = await import('../src/main/domains/agent-runtime/internal/tools/common.ts')
const { portableSkillError } = await import('../src/main/domains/extensions/internal/skillsUrl.ts')
const fsRetry = await import('../src/main/lib/fsRetry.ts')
const { writeFileAtomic } = await import('../src/main/lib/atomicWrite.ts')
const { withMacToolPaths, MAC_EXTRA_PATH } = await import('../src/main/lib/macPath.ts')
const gitPresence = await import('../src/main/lib/gitPresence.ts')
const { scmStatus } = await import('../src/main/domains/documents/internal/gitScm.ts')
const { parseWindowsDiskRows, collectSystemInfo } = await import('../src/main/domains/agent-runtime/internal/tools/systemInfo.ts')
const { joinWorkRel, attachKey, isWindowsStylePath } = await import('../src/shared/attachPaths.ts')
const { appMenuTemplate, menuRoles, FORBIDDEN_PACKAGED_ROLES } = await import('../src/main/lib/appMenu.ts')
const { createQuitSequence } = await import('../src/main/lib/quitSequence.ts')
// source checks compare text: a Windows checkout may carry CRLF line ends
const readSrc = (rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const PLATFORM = process.platform
let passed = 0
let failed = 0
let skipped = 0
async function check(name, fn, onlyOn) {
  if (onlyOn && !onlyOn.includes(PLATFORM)) {
    skipped++
    console.log(`SKIP  ${name} (runs on ${onlyOn.join('/')}, this is ${PLATFORM})`)
    return
  }
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e && e.stack ? e.stack : e}`)
  }
}
const POSIX = ['linux', 'darwin']
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
async function waitFor(cond, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await cond()) return true
    await sleep(100)
  }
  return await cond()
}

/* ================= S: simulated, every OS ================= */

const WIN_ENV = { Path: 'C:\\Windows\\System32;"C:\\Program Files\\nodejs"', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }
const winFiles = new Set(['c:\\windows\\system32\\where.exe', 'c:\\program files\\nodejs\\npm.cmd', 'c:\\program files\\nodejs\\node.exe', 'c:\\program files\\git\\cmd\\git.exe'])
const winIsFile = (p) => winFiles.has(p.toLowerCase())
const winOpts = { platform: 'win32', env: WIN_ENV, cwd: 'D:\\work\\my proj', isFile: winIsFile }

await check('S1: POSIX spawns the tokenized argv as is (no cmd, no lookup)', () => {
  const plan = os.planSpawn(['npm', 'test'], { platform: 'linux', isFile: () => true })
  assert.deepEqual(plan, { file: 'npm', args: ['test'], viaCmd: false })
  assert.deepEqual(os.planSpawn(['ls', '-la'], { platform: 'darwin' }).args, ['-la'])
})

await check('S2: Windows: npm (a .cmd shim found via Path + PATHEXT, quoted Path entry) runs through cmd.exe /d /s /c with quoted args', () => {
  const plan = os.planSpawn(['npm', 'run', 'build'], winOpts)
  assert.equal(plan.viaCmd, true)
  assert.equal(plan.file, 'C:\\Windows\\system32\\cmd.exe', 'ComSpec is honoured')
  assert.deepEqual(plan.args, ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.CMD" "run" "build""'])
  assert.equal(plan.windowsVerbatimArguments, true)
  assert.equal(os.planOptions(plan, { cwd: 'x' }).windowsVerbatimArguments, true)
})

await check('S3: Windows: a .exe runs directly (full path, no cmd); an unknown command is left to Node (ENOENT)', () => {
  const node = os.planSpawn(['node', '-v'], winOpts)
  assert.deepEqual(node, { file: 'C:\\Program Files\\nodejs\\node.EXE', args: ['-v'], viaCmd: false })
  assert.equal(os.planOptions(node, { cwd: 'x' }).windowsVerbatimArguments, undefined)
  const missing = os.planSpawn(['nosuchtool', 'a'], winOpts)
  assert.deepEqual(missing, { file: 'nosuchtool', args: ['a'], viaCmd: false })
})

await check('S4: Windows: an argument cmd.exe would interpret (& | % ! ^ < > " ( )) is refused before any spawn; a plain one passes', () => {
  for (const bad of ['a&calc', 'x|y', '%PATH%', 'hi!', 'a^b', '>out', '<in', 'say "x"', '(x)']) {
    assert.throws(() => os.planSpawn(['npm', 'run', bad], winOpts), /cmd\.exe would interpret/, bad)
  }
  // positive control: paths with spaces, drive letters, backslashes, = and @ pass
  const ok = os.planSpawn(['npm', 'install', '--save-dev', '@types/node', 'D:\\work\\my proj\\x', '--prefix=out'], winOpts)
  assert.equal(ok.viaCmd, true)
  // the shim's own path may hold parentheses (Program Files (x86))
  const x86 = os.planSpawn(['yarn', 'build'], { ...winOpts, isFile: (p) => p.toLowerCase() === 'c:\\program files (x86)\\yarn\\bin\\yarn.cmd', env: { ...WIN_ENV, Path: 'C:\\Program Files (x86)\\Yarn\\bin' } })
  assert.equal(x86.args[3], '""C:\\Program Files (x86)\\Yarn\\bin\\yarn.CMD" "build""')
  // a .exe never goes through cmd, so its arguments are not restricted
  assert.equal(os.planSpawn(['node', '-e', 'console.log("a&b")'], winOpts).viaCmd, false)
})

await check('S5: Windows: cmd built-ins (dir, type) run through cmd; the lookup reads Path/PATHEXT case-insensitively', () => {
  const dir = os.planSpawn(['dir', 'src\\components'], winOpts)
  assert.equal(dir.viaCmd, true)
  assert.equal(dir.args[3], '"dir "src\\components""')
  assert.match(os.whichWindows('NPM', { env: { path: 'C:\\Program Files\\nodejs' }, isFile: winIsFile }), /NPM\.CMD$/i)
  assert.match(os.whichWindows('npm', { env: { PATH: 'C:\\Program Files\\nodejs' }, isFile: winIsFile }), /npm\.CMD$/i)
  assert.equal(os.whichWindows('npm', { env: { PATH: 'C:\\nothing' }, isFile: winIsFile }), null)
})

await check('S6: the tokenizer keeps Windows backslashes (paths, UNC) literal on win32; POSIX escapes unchanged', () => {
  assert.deepEqual(tokenizeCommand('type src\\app.ts', 'win32'), ['type', 'src\\app.ts'])
  assert.deepEqual(tokenizeCommand('dir C:\\Users\\x\\Desktop', 'win32'), ['dir', 'C:\\Users\\x\\Desktop'])
  assert.deepEqual(tokenizeCommand('"C:\\Program Files\\nodejs\\node.exe" "\\\\srv\\share\\a b"', 'win32'), ['C:\\Program Files\\nodejs\\node.exe', '\\\\srv\\share\\a b'])
  assert.deepEqual(tokenizeCommand('echo "say \\"hi\\""', 'win32'), ['echo', 'say "hi"'])
  // positive control: the POSIX rules are what they were
  assert.deepEqual(tokenizeCommand('type src\\app.ts', 'linux'), ['type', 'srcapp.ts'])
  assert.deepEqual(tokenizeCommand('a\\ b "c\\\\d"', 'darwin'), ['a b', 'c\\d'])
})

await check('S7: process trees: detach only on POSIX; taskkill ends the tree forcefully', () => {
  assert.equal(os.detachForTree('linux'), true)
  assert.equal(os.detachForTree('darwin'), true)
  assert.equal(os.detachForTree('win32'), false)
  assert.deepEqual(os.taskkillArgs(4242), ['/pid', '4242', '/t', '/f'])
  assert.equal(os.killTree(-1), false)
  assert.equal(os.killTree(0), false)
})

await check('S8: edit_file line endings: LF oldText matches a CRLF file and newText keeps CRLF; LF files unchanged', () => {
  const crlf = 'a\r\nb\r\nc\r\n'
  assert.deepEqual(adaptLineEndings(crlf, 'a\nb', 'a\nB\nX'), { oldText: 'a\r\nb', newText: 'a\r\nB\r\nX' })
  // found as given: untouched
  assert.deepEqual(adaptLineEndings(crlf, 'b', 'B\n'), { oldText: 'b', newText: 'B\n' })
  // LF file: untouched (the not-found error stays the caller's)
  assert.deepEqual(adaptLineEndings('a\nb\n', 'x\ny', 'z'), { oldText: 'x\ny', newText: 'z' })
})

await check('S9: code walk paths are "/"-separated on Windows and correct below a drive root; globs with "/" match', () => {
  assert.equal(relUnder('C:\\proj', 'C:\\proj\\src\\a.ts', '\\'), 'src/a.ts')
  assert.equal(relUnder('D:\\', 'D:\\src\\a.ts', '\\'), 'src/a.ts')
  assert.equal(relUnder('/home/u/p', '/home/u/p/src/a.ts', '/'), 'src/a.ts')
  assert.equal(matchesGlob('a.ts', relUnder('C:\\proj', 'C:\\proj\\src\\a.ts', '\\'), 'src/*.ts'), true)
})

await check('S10: generated file names are valid on Windows (no : ? * etc., no CON/NUL/COM1 stems, no trailing dot)', () => {
  assert.equal(portableFileName('Sales: Q3?'), 'Sales- Q3-')
  assert.equal(portableFileName('con.csv'), 'con_.csv')
  assert.equal(portableFileName('NUL'), 'NUL_')
  assert.equal(portableFileName('report. '), 'report')
  assert.equal(portableFileName('  '), 'file')
  assert.equal(isWindowsReservedName('COM1.tar.gz'), true)
  assert.equal(isWindowsReservedName('console.log'), false)
  assert.equal(isWindowsReservedName('aux'), true)
})

await check('S11: the run diff refuses a ".." rel with either separator', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-diff-'))
  const runDir = join(dir, '.purr', 'undo', 'r1')
  await fs.mkdir(runDir, { recursive: true })
  await fs.writeFile(join(dir, 'secret.txt'), 'outside\n')
  const sub = join(dir, 'w')
  await fs.mkdir(join(sub, '.purr', 'undo', 'r1'), { recursive: true })
  for (const rel of ['..\\secret.txt', '../secret.txt']) {
    await fs.writeFile(join(sub, '.purr', 'undo', 'r1', 'manifest.json'), JSON.stringify({ entries: [{ op: 'edit', path: rel, backup: 'b1' }] }))
    assert.equal(await diffRunFile(sub, 'r1', rel), null, rel)
  }
  await fs.rm(dir, { recursive: true, force: true })
})

/* ---------------- row 79: S checks of the row 78 open items ---------------- */

await check('S12 (O2): the editor keeps a file\'s line endings: CRLF is read as LF (not dirty), saved back as CRLF; LF stays LF', () => {
  assert.equal(detectLineEnding('a\r\nb\r\n'), '\r\n')
  assert.equal(detectLineEnding('a\nb\r\n'), '\n', 'the first line break decides')
  assert.equal(detectLineEnding('no break'), '\n')
  const disk = 'one\r\ntwo\r\n'
  const baseline = toLf(disk)
  // what the textarea's value gives back for the same text (LF only)
  assert.equal(baseline, 'one\ntwo\n')
  assert.equal(baseline === 'one\ntwo\n', true, 'an untouched CRLF tab compares equal: not dirty')
  assert.equal(withLineEnding('one\nTWO\nnew\n', detectLineEnding(disk)), 'one\r\nTWO\r\nnew\r\n')
  assert.equal(withLineEnding('a\nb\n', '\n'), 'a\nb\n')
  assert.equal(withLineEnding('a\r\nb\n', '\r\n'), 'a\r\nb\r\n', 'no CRCRLF from a mixed draft')
  // the editor uses them: LF baseline + remembered ending on read, the ending back on save
  const ed = readSrc('src/renderer/src/explorerEditor.ts')
  assert.match(ed, /baseline: toLf\(res\.text\), eol: detectLineEnding\(res\.text\)/)
  assert.match(ed, /content: withLineEnding\(content, tab\.eol \?\? '\\n'\)/)
  assert.match(ed, /tab\.eol = fresh\.eol/)
})

await check('S13 (O3): Windows refuses reserved device names, ":" and a trailing dot or space in a model- or skill-chosen name, with a plain message; Linux/macOS refuse nothing', () => {
  assert.match(windowsNameProblem('NUL.txt'), /reserved device name/)
  assert.match(windowsNameProblem('com1'), /reserved device name/)
  assert.match(windowsNameProblem('a:b.txt'), /character ':'/)
  assert.match(windowsNameProblem('notes.'), /space or a period/)
  assert.match(windowsNameProblem('notes '), /space or a period/)
  assert.match(windowsNameProblem('tab\there'), /code 9/)
  // positive controls
  for (const ok of ['notes.txt', 'console.log', '.env', 'con-tracts.md', 'LPT10.txt', '..']) assert.equal(windowsNameProblem(ok), null, ok)
  assert.equal(newNameError('src\\aux\\x.ts', 'win32'), 'File name "aux" cannot be used: it is a reserved device name on Windows. Choose another name.')
  assert.equal(newNameError('reports/q3: final.md', 'win32'), 'File name "q3: final.md" cannot be used: the character \':\' is not allowed in a Windows file name. Choose another name.')
  assert.equal(newNameError('src/app.ts', 'win32'), null)
  for (const platform of ['linux', 'darwin']) assert.equal(newNameError('NUL.txt', platform), null, platform)
  // the tool helper (write_file, write_report, move_file, rename_file)
  assert.throws(() => assertPortableNewName('C:\\proj', 'C:\\proj\\out\\CON.md', 'win32'), /File name "CON\.md" cannot be used/)
  assert.doesNotThrow(() => assertPortableNewName('/home/u/p', '/home/u/p/CON.md', 'linux'))
  // skills: the folder name (a valid agentskills name may be "con") and every file path
  assert.match(portableSkillError('con', [], 'win32'), /Skill name "con" cannot be used/)
  assert.match(portableSkillError('my-skill', ['SKILL.md', 'scripts/aux.py'], 'win32'), /"aux\.py"/)
  assert.equal(portableSkillError('my-skill', ['SKILL.md', 'scripts/run.py'], 'win32'), null)
  assert.equal(portableSkillError('con', ['scripts/aux.py'], 'linux'), null)
  // wired in the four tools and the skill install paths
  const ft = readSrc('src/main/domains/agent-runtime/internal/tools/fileTools.ts')
  assert.equal((ft.match(/assertPortableNewName\(workRoot, (to|p)\)/g) ?? []).length, 4)
  const su = readSrc('src/main/domains/extensions/internal/skillsUrl.ts')
  assert.equal((su.match(/portableSkillError\(/g) ?? []).length, 4, 'definition + preview + install + create')
})

await check('S14 (O4): EPERM/EBUSY are retried briefly on Windows only; other errors and other OSes fail at once', async () => {
  const busy = (code) => Object.assign(new Error(code), { code })
  const waits = []
  const sleep = async (ms) => { waits.push(ms) }
  let calls = 0
  const flaky = async () => { calls++; if (calls <= 2) throw busy(calls === 1 ? 'EBUSY' : 'EPERM'); return 'done' }
  assert.equal(await fsRetry.retryBusy(flaky, { platform: 'win32', sleep }), 'done')
  assert.equal(calls, 3)
  assert.deepEqual(waits, [fsRetry.RETRY_STEP_MS, fsRetry.RETRY_STEP_MS * 2], 'a linear wait')
  // the same failure on Linux / macOS: reported at once (no delay added)
  for (const platform of ['linux', 'darwin']) {
    calls = 0
    await assert.rejects(fsRetry.retryBusy(flaky, { platform, sleep }), /EBUSY/)
    assert.equal(calls, 1, platform)
  }
  // a non-transient error is not retried on Windows either
  calls = 0
  await assert.rejects(fsRetry.retryBusy(async () => { calls++; throw busy('ENOENT') }, { platform: 'win32', sleep }), /ENOENT/)
  assert.equal(calls, 1)
  // a lock that never clears: RETRY_COUNT retries, then the last error
  calls = 0
  await assert.rejects(fsRetry.retryBusy(async () => { calls++; throw busy('EPERM') }, { platform: 'win32', sleep }), /EPERM/)
  assert.equal(calls, fsRetry.RETRY_COUNT + 1)
  // Node's own retries for recursive removals (fsPromises.rm maxRetries/retryDelay)
  assert.deepEqual(fsRetry.RM_RETRY, { maxRetries: fsRetry.RETRY_COUNT, retryDelay: fsRetry.RETRY_STEP_MS })
  assert.match(readSrc('src/main/lib/atomicWrite.ts'), /await renameRetry\(tmp, file\)/)
  for (const f of ['src/main/domains/safety/internal/undoRun.ts', 'src/main/domains/extensions/internal/skillsUrl.ts', 'src/main/domains/setup/internal/installers.ts', 'src/main/domains/setup/internal/archive.ts']) {
    const t = readSrc(f)
    assert.ok(!/\{ recursive: true, force: true \}/.test(t), `${f} still has a recursive rm without retries`)
  }
})

await check('S15 (O5): macOS appends /opt/homebrew/bin and /usr/local/bin to PATH when missing; other OSes unchanged', () => {
  assert.deepEqual([...MAC_EXTRA_PATH], ['/opt/homebrew/bin', '/usr/local/bin'])
  assert.equal(withMacToolPaths('/usr/bin:/bin:/usr/sbin:/sbin', 'darwin'), '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin')
  // already there (in any position, with a trailing slash): not added twice, order kept
  assert.equal(withMacToolPaths('/usr/local/bin/:/usr/bin:/opt/homebrew/bin', 'darwin'), '/usr/local/bin/:/usr/bin:/opt/homebrew/bin')
  assert.equal(withMacToolPaths(undefined, 'darwin'), '/opt/homebrew/bin:/usr/local/bin')
  assert.equal(withMacToolPaths('/usr/bin:/bin', 'linux'), '/usr/bin:/bin')
  assert.equal(withMacToolPaths('C:\\Windows', 'win32'), 'C:\\Windows')
  const idx = readSrc('src/main/index.ts')
  assert.ok(idx.indexOf("withMacToolPaths(process.env['PATH'], process.platform)") < idx.indexOf('void app.whenReady()'), 'PATH is fixed at module load, before anything spawns')
})

await check('S16 (O7): macOS asks xcode-select -p before git and never runs git without the Command Line Tools; git calls wait for the answer', async () => {
  const runs = []
  const fake = (codes) => async (file, args) => { runs.push([file, ...args].join(' ')); return codes[file] ?? null }
  assert.equal(await gitPresence.probeGit('darwin', fake({ '/usr/bin/xcode-select': 2, git: 0 })), false)
  assert.deepEqual(runs, ['/usr/bin/xcode-select -p'], 'git itself is never spawned (that is what pops the dialog)')
  runs.length = 0
  assert.equal(await gitPresence.probeGit('darwin', fake({ '/usr/bin/xcode-select': 0, git: 0 })), true)
  assert.deepEqual(runs, ['/usr/bin/xcode-select -p', 'git --version'])
  runs.length = 0
  assert.equal(await gitPresence.probeGit('linux', fake({ git: 0 })), true)
  assert.deepEqual(runs, ['git --version'], 'no xcode-select outside macOS')
  assert.equal(await gitPresence.probeGit('win32', fake({})), false, 'git not spawnable (ENOENT) = missing')
  // every git spawn of the main process is behind gitAvailable()
  for (const f of ['src/main/domains/documents/internal/gitScm.ts', 'src/main/domains/documents/internal/explorer.ts']) {
    const t = readSrc(f)
    const spawnAt = t.indexOf("spawn('git'")
    const guardAt = t.lastIndexOf('if (!(await gitAvailable())) return null', spawnAt)
    assert.ok(spawnAt > 0 && guardAt > 0 && spawnAt - guardAt < 400, `${f}: git is spawned without asking gitAvailable() first`)
  }
  assert.match(readSrc('src/main/domains/documents/internal/gitScm.ts'), /if \(!\(await gitAvailable\(\)\)\) return \{ \.\.\.empty, gitMissing: true \}/)
  // the panel says it
  const sc = readSrc('src/renderer/src/sourceControl.ts')
  assert.match(sc, /missing \? 'git not found' : '-'/)
  assert.match(sc, /xcode-select --install/)
})

await check('S17 (O8): Windows lists each fixed drive once (Win32_LogicalDisk DriveType 3), by letter', () => {
  const G = 1024 ** 3
  const lines = parseWindowsDiskRows([`d:,${500 * G},${100 * G}`, `C:,${256 * G},${56 * G}`, `C:,${256 * G},${56 * G}`, 'E:,,', 'garbage', ''].join('\r\n'))
  assert.deepEqual(lines, [
    'Disk C:\\: 256.0 GiB total, 200.0 GiB used (78%), 56.0 GiB free',
    'Disk D:\\: 500.0 GiB total, 400.0 GiB used (80%), 100.0 GiB free',
  ])
  assert.deepEqual(parseWindowsDiskRows(''), [])
  const si = readSrc('src/main/domains/agent-runtime/internal/tools/systemInfo.ts')
  assert.match(si, /Win32_LogicalDisk -Filter 'DriveType=3'/)
})

await check('S18 (O10): Add to context joins in the folder\'s own separators, and one file is one entry however it is spelled', () => {
  assert.equal(joinWorkRel('C:\\proj', 'src/a.ts'), 'C:\\proj\\src\\a.ts')
  assert.equal(joinWorkRel('D:\\', 'src/a.ts'), 'D:\\src\\a.ts', 'drive root: no doubled separator')
  assert.equal(joinWorkRel('\\\\srv\\share\\p', 'a b/c.md'), '\\\\srv\\share\\p\\a b\\c.md')
  assert.equal(joinWorkRel('/home/u/p/', 'src/a.ts'), '/home/u/p/src/a.ts')
  assert.equal(joinWorkRel('/', 'etc/x'), '/etc/x')
  assert.equal(isWindowsStylePath('C:/proj'), true)
  assert.equal(isWindowsStylePath('/home/u'), false)
  // the dialog's spelling and the Explorer's old one are the same key on Windows
  assert.equal(attachKey('C:\\Proj\\src\\a.ts'), attachKey('c:\\proj/src\\\\a.ts'))
  assert.equal(attachKey('\\\\srv\\share\\x'), attachKey('\\\\SRV/share/x'))
  // Linux paths are case sensitive: two files
  assert.notEqual(attachKey('/home/u/A.ts'), attachKey('/home/u/a.ts'))
  assert.match(readSrc('src/renderer/src/explorerEditor.ts'), /h\.attachFiles\(\[joinWorkRel\(s\.workFolder, rel\)\]\)/)
  assert.match(readSrc('src/renderer/src/domains/workspace/internal/folder.ts'), /s\.files\.find\(\(f\) => attachKey\(f\) === key\)/)
})

await check('S19 (O12): the shipped menu has no Reload, devtools or Close; Edit roles stay; macOS keeps its app menu; dev builds keep devtools', () => {
  const edit = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']
  for (const platform of ['linux', 'win32', 'darwin']) {
    const roles = menuRoles(appMenuTemplate(platform, true))
    for (const bad of FORBIDDEN_PACKAGED_ROLES) assert.ok(!roles.includes(bad), `${platform}: ${bad} in the shipped menu`)
    for (const r of edit) assert.ok(roles.includes(r), `${platform}: ${r} missing`)
    assert.equal(roles.includes('appMenu'), platform === 'darwin', platform)
    // the window / file menu roles carry Close (Ctrl/Cmd+W): none of them
    for (const r of ['windowMenu', 'fileMenu', 'viewMenu']) assert.ok(!roles.includes(r), `${platform}: ${r}`)
    // positive control: a dev build keeps reload and devtools
    const dev = menuRoles(appMenuTemplate(platform, false))
    assert.ok(dev.includes('reload') && dev.includes('toggleDevTools'), platform)
  }
  const idx = readSrc('src/main/index.ts')
  assert.match(idx, /Menu\.setApplicationMenu\(Menu\.buildFromTemplate\(appMenuTemplate\(process\.platform, app\.isPackaged\)\)\)/)
  assert.ok(idx.indexOf('Menu.setApplicationMenu') < idx.indexOf('createWindow()\n'), 'the menu is set before the window exists')
})

await check('S20 (O13): Windows session-end runs the before-quit work at once (processes, engines with a short grace, MCP, writes), then the ordinary quit without starting it twice', async () => {
  const log = []
  const timers = []
  const deps = {
    stopProcesses: () => log.push('processes'),
    stopUpdates: () => log.push('updates'),
    stopEngines: (g) => { log.push(`engines:${g ?? 'default'}`); return Promise.resolve() },
    queuedWrites: () => { log.push('writes'); return Promise.resolve() },
    hasLiveServers: () => true,
    shutdownServers: () => { log.push('mcp'); return Promise.resolve() },
    quit: () => log.push('quit'),
    closeWindows: () => log.push('close-windows'),
    setTimer: (fn, ms) => timers.push(ms),
  }
  const ev = () => { const e = { prevented: false, preventDefault() { e.prevented = true } }; return e }
  const seq = createQuitSequence(deps)
  seq.onSessionEnd()
  // synchronous: everything signalled before the handler returns
  assert.deepEqual(log, ['processes', 'updates', 'engines:1000', 'mcp', 'writes', 'close-windows'])
  seq.onSessionEnd()
  assert.equal(log.filter((l) => l === 'close-windows').length, 1, 'a second session-end does nothing')
  // the quit it started: before-quit holds for that started work (8 s cap)
  // without stopping the engines or the MCP servers a second time
  log.length = 0
  const bq = ev()
  seq.onBeforeQuit(bq)
  assert.equal(bq.prevented, true)
  assert.deepEqual(log, ['processes', 'updates', 'writes'])
  assert.deepEqual(timers, [8000])
  await sleep(10)
  assert.ok(log.includes('quit'), 'the hold ends in app.quit()')
  // the second before-quit lets the windows close; will-quit waits for their writes (2 s cap)
  log.length = 0
  const bq2 = ev()
  seq.onBeforeQuit(bq2)
  assert.equal(bq2.prevented, false)
  assert.ok(!log.includes('mcp') && !log.some((l) => l.startsWith('engines')), log.join(','))
  const wq = ev()
  seq.onWillQuit(wq)
  assert.equal(wq.prevented, true)
  assert.deepEqual(timers, [8000, 2000])
  // positive control: an ordinary quit holds before-quit (8 s cap) with the default engine grace
  log.length = 0
  timers.length = 0
  const plain = createQuitSequence(deps)
  const e1 = ev()
  plain.onBeforeQuit(e1)
  assert.equal(e1.prevented, true)
  assert.deepEqual(timers, [8000])
  assert.ok(log.includes('engines:default') && log.includes('mcp') && log.includes('writes'))
  await sleep(10)
  assert.ok(log.includes('quit'), 'the hold ends in app.quit()')
  // wired on the main window
  assert.match(readSrc('src/main/index.ts'), /win\.on\('session-end', \(\) => quitSequence\.onSessionEnd\(\)\)/)
  // 0.1.3 (owner, macOS update 'Restart' left purr open): once will-quit's
  // hold is done the process ends with exit(), not a second quit()
  log.length = 0
  const withExit = createQuitSequence({ ...deps, exit: () => log.push('exit') })
  withExit.onWillQuit(ev())
  await sleep(10)
  assert.ok(log.includes('exit') && !log.includes('quit'), log.join(','))
  assert.match(readSrc('src/main/index.ts'), /exit: \(\) => app\.exit\(0\)/)
  assert.match(readSrc('src/main/domains/updates/internal/wire.ts'), /setTimeout\(\(\) => app\.exit\(0\), 15_000\)/)
})

await check('S20b (0.1.4): the will-quit hold exits only after the writes queued while it waited land; a write that never lands still exits at the cap', async () => {
  // a real write chain like store.ts (each write appended to the tail)
  const log = []
  let chain = Promise.resolve()
  const queue = (name, ms) => { chain = chain.then(() => new Promise((r) => setTimeout(() => { log.push(name); r() }, ms))) }
  const ev = () => { const e = { prevented: false, preventDefault() { e.prevented = true } }; return e }
  const deps = {
    stopProcesses() {}, stopUpdates() {}, stopEngines: () => undefined,
    queuedWrites: () => chain,
    hasLiveServers: () => false, shutdownServers: () => Promise.resolve(),
    quit: () => log.push('quit'), closeWindows() {}, exit: () => log.push('exit'),
    setTimer: (fn, ms) => { setTimeout(fn, ms) },
  }
  const seq = createQuitSequence(deps, { shutdownCapMs: 8000, writesCapMs: 2000, sessionEndEngineGraceMs: 1000 })
  queue('first', 20)
  const wq = ev()
  seq.onWillQuit(wq)
  assert.equal(wq.prevented, true)
  // the closing window's save reaches main while the hold already waits
  setTimeout(() => queue('late', 30), 10)
  await sleep(200)
  assert.deepEqual(log, ['first', 'late', 'exit'], log.join(','))
  // the guarantee stays: writes that never land do not keep the app open
  log.length = 0
  const stuck = createQuitSequence({ ...deps, queuedWrites: () => new Promise(() => undefined) }, { shutdownCapMs: 8000, writesCapMs: 50, sessionEndEngineGraceMs: 1000 })
  stuck.onWillQuit(ev())
  await sleep(150)
  assert.deepEqual(log, ['exit'], log.join(','))
})

await check('S21 (O1): engines end with their whole tree on Windows (taskkill /t /f); POSIX keeps child.kill(signal)', () => {
  const calls = []
  const child = { pid: 4321, kill: (sig) => { calls.push(`kill:${sig}`); return true } }
  os.endChildTree(child, 'SIGTERM', { platform: 'win32', killTreeFn: (pid) => { calls.push(`tree:${pid}`); return true } })
  assert.deepEqual(calls, ['tree:4321'])
  calls.length = 0
  os.endChildTree(child, 'SIGKILL', { platform: 'win32', killTreeFn: () => false })
  assert.deepEqual(calls, ['kill:SIGKILL'], 'taskkill could not start: child.kill() still runs')
  calls.length = 0
  os.endChildTree(child, 'SIGTERM', { platform: 'linux', killTreeFn: () => { throw new Error('not on POSIX') } })
  assert.deepEqual(calls, ['kill:SIGTERM'])
  // every kill of the engine runner goes through it (row 70 merged on main)
  const runner = readSrc('src/main/domains/setup/internal/runner.ts')
  // owner 2026-12-17: the one allowed direct kill is the POSIX group kill
  // of a detached engine (process.kill(-child.pid, ...))
  assert.ok(!/\.kill\(/.test(runner.replace(/endChildTree\(|process\.kill\(-child\.pid/g, '')), 'runner.ts still calls child.kill() directly')
  assert.ok((runner.match(/endChildTree\(/g) ?? []).length >= 7)
})

/* ================= R: real OS ================= */

const NODE = `"${process.execPath}"`
const ctxFor = (workFolder) => ({ workFolder, attachedFiles: [], sessionId: 'xp-session' })
const call = (name, args) => ({ id: 'c-' + name, name, args })

await check('R1: run_shell runs npm (a .cmd shim on Windows) and reports its version', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-npm-'))
  const r = await executeTool(call('run_shell', { command: 'npm --version' }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  assert.match(r.observation, /exited with code 0\.\n\d+\.\d+\.\d+/, r.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('R2: run_shell passes an OS path with this OS separators to the program unchanged', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-sep-'))
  await fs.mkdir(join(dir, 'sub dir'))
  await fs.writeFile(join(dir, 'sub dir', 'echo.js'), 'console.log("ARG=" + process.argv[2])\n')
  const rel = ['sub dir', 'echo.js'].join(path.sep)
  const r = await executeTool(call('run_shell', { command: `${NODE} "${rel}" ${['a', 'b'].join(path.sep)}` }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes(`ARG=${['a', 'b'].join(path.sep)}`), r.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('R3: run_shell runs a cmd built-in (type) on Windows [win32 only]', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-type-'))
  await fs.mkdir(join(dir, 'src'))
  await fs.writeFile(join(dir, 'src', 'a.txt'), 'HELLO-TYPE\r\n')
  const r = await executeTool(call('run_shell', { command: 'type src\\a.txt' }), ctxFor(dir))
  assert.ok(r.observation.includes('HELLO-TYPE'), r.observation)
  // the cmd-metacharacter guard: refused, nothing runs
  const bad = await executeTool(call('run_shell', { command: 'type "a&b.txt"' }), ctxFor(dir))
  assert.equal(bad.ok, false)
  assert.match(bad.observation, /cmd\.exe would interpret/)
  await fs.rm(dir, { recursive: true, force: true })
}, ['win32'])

await check('R4: stop_process ends the whole tree (the process and the child it started), on this OS', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-tree-'))
  const pidFile = join(dir, 'child.pid')
  await fs.writeFile(join(dir, 'parent.js'), [
    "const { spawn } = require('node:child_process')",
    "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`,
    "console.log('parent up')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const reg = new ProcessRegistry()
  const entry = reg.start({ sessionId: 'xp', command: `${NODE} parent.js`, workFolder: dir })
  let childPid = 0
  try {
    assert.ok(entry.pid > 0, 'the parent started')
    assert.ok(await waitFor(async () => {
      try {
        childPid = Number(readFileSync(pidFile, 'utf8'))
        return childPid > 0
      } catch {
        return false
      }
    }, 10_000), 'the parent started its child')
    // positive control: both are alive before the stop
    assert.equal(alive(entry.pid), true, 'parent alive before stop')
    assert.equal(alive(childPid), true, 'child alive before stop')
    reg.stop(entry.id)
    assert.ok(await waitFor(() => !alive(entry.pid), 10_000), 'the parent is gone')
    assert.ok(await waitFor(() => !alive(childPid), 10_000), 'the child of the parent is gone too (no orphan)')
  } finally {
    // only what this check started
    for (const pid of [entry.pid, childPid]) if (pid > 0 && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    reg.stopAll()
    await sleep(200)
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

await check('R5: start_process runs npm (a .cmd shim on Windows) and logs its output', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-npmproc-'))
  const reg = new ProcessRegistry()
  const entry = reg.start({ sessionId: 'xp', command: 'npm --version', workFolder: dir })
  try {
    assert.ok(await waitFor(() => entry.exited, 30_000), 'npm --version ended')
    assert.equal(entry.exitCode, 0, entry.lines.join('\n'))
    assert.ok(entry.lines.some((l) => /^\d+\.\d+\.\d+$/.test(l)), entry.lines.join('\n'))
  } finally {
    reg.stopAll()
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

await check('R6: edit_file edits a CRLF file with an LF oldText and keeps CRLF; read_file shows no stray \\r', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-crlf-'))
  await fs.writeFile(join(dir, 'notes.md'), 'one\r\ntwo\r\nthree\r\n')
  const ctx = { ...ctxFor(dir), mode: 'code' }
  const r = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'one\ntwo', newText: 'one\nTWO\nextra' }), ctx)
  assert.equal(r.ok, true, r.observation)
  assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), 'one\r\nTWO\r\nextra\r\nthree\r\n')
  const rd = await executeTool(call('read_file', { path: 'notes.md' }), ctx)
  assert.equal(rd.ok, true, rd.observation)
  assert.ok(!rd.observation.includes('\r'), JSON.stringify(rd.observation))
  await fs.rm(dir, { recursive: true, force: true })
})

await check('R7: path module of this OS: the containment helpers see the work folder of this OS (absolute, sep)', () => {
  const root = tmpdir()
  assert.equal(path.isAbsolute(root), true)
  if (PLATFORM === 'win32') assert.match(root, /^[A-Za-z]:\\/)
  else assert.ok(root.startsWith('/'))
})

/* ---------------- row 79: R checks ---------------- */

await check('R8 (O3): write_file refuses NUL.txt and "a:b.txt" on Windows with a plain message and writes nothing [win32 only]', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-names-'))
  const ctx = { ...ctxFor(dir), mode: 'code' }
  for (const name of ['NUL.txt', 'a:b.txt', 'notes.']) {
    const r = await executeTool(call('write_file', { path: name, content: 'x' }), ctx)
    assert.equal(r.ok, false, name)
    // on Windows 'a:' is a drive: 'a:b.txt' is a path on drive A:, refused
    // by the containment check before the name check (seen on the
    // windows-latest runner); either refusal is correct, nothing is written
    const re = name === 'a:b.txt' ? /cannot be used: .*Choose another name\.|Path rejected/ : /cannot be used: .*Choose another name\./
    assert.match(r.observation, re, r.observation)
  }
  assert.deepEqual(await fs.readdir(dir), [], 'nothing was written')
  const ok = await executeTool(call('write_file', { path: 'notes.txt', content: 'x' }), ctx)
  assert.equal(ok.ok, true, ok.observation)
  await fs.rm(dir, { recursive: true, force: true })
}, ['win32'])

await check('R9 (O3): on Linux/macOS the same names are ordinary files (nothing refused) [posix only]', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-names-'))
  const r = await executeTool(call('write_file', { path: 'NUL.txt', content: 'x' }), { ...ctxFor(dir), mode: 'code' })
  assert.equal(r.ok, true, r.observation)
  assert.equal(await fs.readFile(join(dir, 'NUL.txt'), 'utf8'), 'x')
  await fs.rm(dir, { recursive: true, force: true })
}, POSIX)

await check('R10 (O4): writeFileAtomic replaces a file another process holds open without sharing, once it lets go [win32 only]', async () => {
  const { spawn } = await import('node:child_process')
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-lock-'))
  const target = join(dir, 'state.json')
  const ready = join(dir, 'locked.flag')
  await fs.writeFile(target, 'old')
  const q = (p) => `'${p.replace(/'/g, "''")}'`
  // FileShare.None: like an antivirus scan, nobody may rename over or delete it for 400 ms
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = [System.IO.File]::Open(${q(target)}, 'Open', 'Read', 'None'); Set-Content -LiteralPath ${q(ready)} -Value 1; Start-Sleep -Milliseconds 400; $f.Close()`], { stdio: 'ignore', windowsHide: true })
  try {
    assert.ok(await waitFor(async () => { try { await fs.access(ready); return true } catch { return false } }, 15_000), 'the lock was taken')
    // positive control: a plain rename over the locked file is refused right now
    const tmp = join(dir, 'probe.tmp')
    await fs.writeFile(tmp, 'probe')
    await assert.rejects(fs.rename(tmp, target), (e) => ['EPERM', 'EBUSY', 'EACCES'].includes(e.code))
    await writeFileAtomic(target, 'new')
    assert.equal(await fs.readFile(target, 'utf8'), 'new')
  } finally {
    if (ps.exitCode === null) try { ps.kill() } catch { /* gone */ }
    await sleep(200)
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, ['win32'])

await check('R11 (O4): writeFileAtomic and rmRetry still work on this OS (no retry needed)', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-rm-'))
  await writeFileAtomic(join(dir, 'a.json'), '{"a":1}')
  assert.equal(await fs.readFile(join(dir, 'a.json'), 'utf8'), '{"a":1}')
  await fs.mkdir(join(dir, 'tree', 'deep'), { recursive: true })
  await fs.writeFile(join(dir, 'tree', 'deep', 'x'), 'x')
  await fsRetry.rmRetry(join(dir, 'tree'), { recursive: true, force: true })
  await fsRetry.rmRetry(join(dir, 'a.json'), { force: true })
  assert.deepEqual(await fs.readdir(dir), [])
  await fs.rm(dir, { recursive: true, force: true })
})

await check('R12 (O7): git is found on this runner (on macOS through xcode-select -p first); a plain folder is "not a repository", not "git missing"', async () => {
  gitPresence.resetGitAvailable()
  assert.equal(await gitPresence.gitAvailable(), true)
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-git-'))
  const st = await scmStatus(dir)
  assert.equal(st.available, false)
  assert.equal(st.gitMissing, undefined)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('R13 (O8): system_info lists this OS\'s disks (Windows: each fixed drive once, by letter)', async () => {
  const text = await collectSystemInfo()
  const disks = text.split('\n').filter((l) => l.startsWith('Disk '))
  assert.ok(disks.length >= 1, text)
  const labels = disks.map((l) => l.slice(5, l.indexOf(': ')))
  assert.equal(new Set(labels.map((l) => l.toUpperCase())).size, labels.length, 'a drive listed twice')
  if (PLATFORM === 'win32') for (const l of labels) assert.match(l, /^[A-Z]:\\$/)
  else assert.equal(labels[0], '/')
})

await check('R14 (O1): an engine-style child that started its own worker ends with the worker [win32 only]', async () => {
  const { spawn } = await import('node:child_process')
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-xp-eng-'))
  const pidFile = join(dir, 'worker.pid')
  await fs.writeFile(join(dir, 'engine.js'), [
    "const { spawn } = require('node:child_process')",
    "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(w.pid))`,
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const engine = spawn(process.execPath, [join(dir, 'engine.js')], { stdio: 'ignore', windowsHide: true })
  let workerPid = 0
  try {
    assert.ok(await waitFor(async () => { try { workerPid = Number(readFileSync(pidFile, 'utf8')); return workerPid > 0 } catch { return false } }, 10_000))
    assert.equal(alive(workerPid), true, 'worker alive before the stop (control)')
    os.endChildTree(engine)
    assert.ok(await waitFor(() => !alive(engine.pid), 10_000), 'the engine is gone')
    assert.ok(await waitFor(() => !alive(workerPid), 10_000), 'its worker is gone too')
  } finally {
    for (const pid of [engine.pid, workerPid]) if (pid > 0 && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    await sleep(200)
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, ['win32'])

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped (${PLATFORM})`)
process.exit(failed === 0 ? 0 : 1)
