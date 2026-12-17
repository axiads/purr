#!/usr/bin/env node
/**
 * Unit tests for row 67 (update check and self-install): the pure rules of
 * src/shared/updateCheck.ts (semver, the release payload, the asset choice
 * per platform / arch / install kind, the URL allow-list and the redirect
 * policy, SHA256SUMS.txt parsing and the checksum verdict, the pill and
 * skip-this-version, the test-only env), the install steps of
 * src/main/domains/updates/internal/install.ts with the OS stubbed (the
 * AppImage swap on a temp file standing in for the running AppImage, the
 * silent NSIS run, the macOS extract / codesign / Team ID / swap path) and
 * the UpdateService end to end against scripts/fake-releases-server.mjs on
 * an ephemeral loopback port. No check touches the internet, the real
 * api.github.com, the default engine ports or the owner's purr profile.
 * Every check has a positive control where an empty pass would be possible.
 * Zero external dependencies.
 * Run: node scripts/test-update-check.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, readFileSync, statSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* the sources import without extensions (the bundler's resolution); the
   hook adds .ts for a relative specifier that does not resolve as is */
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) return nextResolve(specifier + '.ts', context)
      throw e
    }
  },
})
const U = await import('../src/shared/updateCheck.ts')
const S = await import('../src/shared/settings.ts')
const I = await import('../src/main/domains/updates/internal/install.ts')
const { UpdateService } = await import('../src/main/domains/updates/internal/service.ts')
const N = await import('../src/main/domains/updates/internal/net.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
    passed++
  } catch (e) {
    console.log(`FAIL ${name} :: ${e instanceof Error ? e.message : String(e)}`)
    failed++
  }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-update-test-'))
process.on('exit', () => { try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* gone */ } })

/* ---------------- semver ---------------- */
await check('semver: parse and compare (prerelease before release, numeric order)', () => {
  assert.deepEqual(U.parseSemver('v1.2.3'), { major: 1, minor: 2, patch: 3, pre: '' })
  assert.equal(U.parseSemver('1.2'), null)
  assert.equal(U.parseSemver('latest'), null)
  const c = (a, b) => Math.sign(U.compareSemver(U.parseSemver(a), U.parseSemver(b)))
  assert.equal(c('0.1.10', '0.1.9'), 1)
  assert.equal(c('0.2.0', '0.10.0'), -1)
  assert.equal(c('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(c('v0.1.1', '0.1.1'), 0)
})
await check('semver: only a newer release counts (same, older and prereleases do not)', () => {
  assert.equal(U.isNewerRelease('v0.1.1', '0.1.0'), true)
  assert.equal(U.isNewerRelease('v0.1.0', '0.1.0'), false)
  assert.equal(U.isNewerRelease('v0.0.9', '0.1.0'), false)
  assert.equal(U.isNewerRelease('v0.2.0-beta.1', '0.1.0'), false)
  assert.equal(U.isNewerRelease('garbage', '0.1.0'), false)
})

/* ---------------- the release payload ---------------- */
const sample = {
  tag_name: 'v0.1.1',
  html_url: 'https://github.com/axiads/purr/releases/tag/v0.1.1',
  body: '## Notes\n\n- **fix**',
  draft: false,
  prerelease: false,
  published_at: '2026-12-20T10:00:00Z',
  assets: [
    { name: 'purr-0.1.1-linux-x86_64.AppImage', browser_download_url: 'https://github.com/axiads/purr/releases/download/v0.1.1/purr-0.1.1-linux-x86_64.AppImage', size: 123 },
    { name: 'purr-0.1.1-linux-arm64.AppImage', browser_download_url: 'https://github.com/axiads/purr/releases/download/v0.1.1/purr-0.1.1-linux-arm64.AppImage', size: 1 },
    { name: 'purr_0.1.1_amd64.deb', browser_download_url: 'https://github.com/axiads/purr/releases/download/v0.1.1/purr_0.1.1_amd64.deb', size: 1 },
    { name: 'purr-0.1.1-linux-x64.tar.gz', browser_download_url: 'https://github.com/x/y/z.tgz', size: 1 },
    { name: 'purr-0.1.1-win-x64-setup.exe', browser_download_url: 'https://github.com/axiads/purr/releases/download/v0.1.1/purr-0.1.1-win-x64-setup.exe', size: 1 },
    { name: 'purr-0.1.1-win-x64.zip', browser_download_url: 'https://github.com/x/win.zip', size: 1 },
    { name: 'purr-0.1.1-mac-arm64.dmg', browser_download_url: 'https://github.com/x/arm.dmg', size: 1 },
    { name: 'purr-0.1.1-mac-x64.dmg', browser_download_url: 'https://github.com/x/x64.dmg', size: 1 },
    { name: 'purr-0.1.1-mac-arm64.zip', browser_download_url: 'https://github.com/x/arm.zip', size: 1 },
    { name: 'purr-0.1.1-mac-x64.zip', browser_download_url: 'https://github.com/x/x64.zip', size: 1 },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/x/SHA256SUMS.txt', size: 1 },
    { bogus: true },
  ],
}
await check('payload: a sample latest-release payload parses (version, notes, date, assets)', () => {
  const r = U.parseRelease(sample)
  assert.equal(r.version, '0.1.1')
  assert.equal(r.tag, 'v0.1.1')
  assert.equal(r.htmlUrl, sample.html_url)
  assert.equal(r.notes, sample.body)
  assert.equal(r.publishedAt, '2026-12-20T10:00:00Z')
  assert.equal(r.assets.length, 11)
  assert.deepEqual(r.assets[0], { name: 'purr-0.1.1-linux-x86_64.AppImage', url: sample.assets[0].browser_download_url, size: 123 })
})
await check('payload: drafts, prereleases and a non-semver tag are ignored; notes capped at 8 KB', () => {
  assert.equal(U.parseRelease({ ...sample, draft: true }), null)
  assert.equal(U.parseRelease({ ...sample, prerelease: true }), null)
  assert.equal(U.parseRelease({ ...sample, tag_name: 'nightly' }), null)
  assert.equal(U.parseRelease(null), null)
  const big = U.parseRelease({ ...sample, body: 'ă'.repeat(10000) })
  assert.ok(Buffer.byteLength(big.notes) <= 8192 && big.notes.length > 4000)
  // positive control: a body under the cap is kept whole
  assert.equal(U.parseRelease({ ...sample, body: 'x'.repeat(8000) }).notes.length, 8000)
})

/* ---------------- asset choice ---------------- */
const rel = U.parseRelease(sample)
const nameOf = (a) => a?.name ?? null
await check('assets: Download picks the right file per platform / arch / install kind', () => {
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'linux', 'x64', 'manual')), 'purr-0.1.1-linux-x86_64.AppImage')
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'linux', 'arm64', 'appimage')), 'purr-0.1.1-linux-arm64.AppImage')
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'linux', 'x64', 'deb')), 'purr_0.1.1_amd64.deb')
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'win32', 'x64', 'nsis')), 'purr-0.1.1-win-x64-setup.exe')
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'darwin', 'arm64', 'mac')), 'purr-0.1.1-mac-arm64.dmg')
  assert.equal(nameOf(U.pickDownloadAsset(rel.assets, 'darwin', 'x64', 'manual')), 'purr-0.1.1-mac-x64.dmg')
  assert.equal(U.pickDownloadAsset(rel.assets, 'win32', 'arm64', 'nsis'), null)
  assert.equal(U.pickDownloadAsset(rel.assets, 'freebsd', 'x64', 'manual'), null)
})
await check('assets: the self-install picks AppImage / -setup.exe / -mac-<arch>.zip, nothing for deb or manual', () => {
  assert.equal(nameOf(U.pickInstallAsset(rel.assets, 'x64', 'appimage')), 'purr-0.1.1-linux-x86_64.AppImage')
  assert.equal(nameOf(U.pickInstallAsset(rel.assets, 'x64', 'nsis')), 'purr-0.1.1-win-x64-setup.exe')
  assert.equal(nameOf(U.pickInstallAsset(rel.assets, 'arm64', 'mac')), 'purr-0.1.1-mac-arm64.zip')
  assert.equal(nameOf(U.pickInstallAsset(rel.assets, 'x64', 'mac')), 'purr-0.1.1-mac-x64.zip')
  assert.equal(U.pickInstallAsset(rel.assets, 'x64', 'deb'), null)
  assert.equal(U.pickInstallAsset(rel.assets, 'x64', 'manual'), null)
})
await check('install kind: AppImage / deb / archive, NSIS / zip, writable bundle / dmg / read-only, dev run', () => {
  const k = (f) => U.installKindFor({ packaged: true, execPath: '/x/purr', ...f })
  assert.equal(k({ platform: 'linux', appImage: '/home/u/Apps/purr.AppImage' }), 'appimage')
  assert.equal(k({ platform: 'linux', execPath: '/opt/purr/purr' }), 'deb')
  assert.equal(k({ platform: 'linux', execPath: '/usr/lib/purr/purr' }), 'deb')
  assert.equal(k({ platform: 'linux', execPath: '/home/u/purr-0.1.0/purr' }), 'manual')
  assert.equal(k({ platform: 'win32', hasNsisUninstaller: true }), 'nsis')
  assert.equal(k({ platform: 'win32', hasNsisUninstaller: false }), 'manual')
  assert.equal(k({ platform: 'darwin', macBundle: '/Applications/purr.app', macBundleWritable: true }), 'mac')
  assert.equal(k({ platform: 'darwin', macBundle: '/Volumes/purr/purr.app', macBundleWritable: true }), 'manual')
  assert.equal(k({ platform: 'darwin', macBundle: '/Applications/purr.app', macBundleWritable: false }), 'manual')
  assert.equal(U.installKindFor({ packaged: false, platform: 'linux', appImage: '/a.AppImage', execPath: '/x' }), 'manual')
  assert.ok(U.manualReason('deb').includes('package manager'))
  assert.equal(U.manualReason('appimage'), null)
})

/* ---------------- allow-list and redirects ---------------- */
await check('allow-list: https on github.com / objects / release-assets only', () => {
  assert.equal(U.isAllowedDownloadUrl('https://github.com/axiads/purr/releases/download/v1/x'), true)
  assert.equal(U.isAllowedDownloadUrl('https://objects.githubusercontent.com/a'), true)
  assert.equal(U.isAllowedDownloadUrl('https://release-assets.githubusercontent.com/a'), true)
  assert.equal(U.isAllowedDownloadUrl('http://github.com/a'), false)
  assert.equal(U.isAllowedDownloadUrl('https://github.com.evil.example/a'), false)
  assert.equal(U.isAllowedDownloadUrl('https://evil.example/github.com'), false)
  assert.equal(U.isAllowedDownloadUrl('https://user:pw' + String.fromCharCode(64) + 'github.com/a'), false)
  assert.equal(U.isAllowedDownloadUrl('https://github.com:8443/a'), false)
  assert.equal(U.isAllowedDownloadUrl('javascript:alert(1)'), false)
  assert.equal(U.isAllowedDownloadUrl('http://127.0.0.1:5000/a'), false)
  assert.equal(U.isAllowedDownloadUrl('http://127.0.0.1:5000/a', true), true)
})
await check('redirects: allowed hops follow, off-list hosts / missing location / too many hops refuse', () => {
  assert.deepEqual(U.nextRedirect('https://github.com/a', 'https://objects.githubusercontent.com/b', 0), { url: 'https://objects.githubusercontent.com/b' })
  assert.deepEqual(U.nextRedirect('https://github.com/a/b', '/c/d', 1), { url: 'https://github.com/c/d' })
  assert.ok('error' in U.nextRedirect('https://github.com/a', 'https://example.com/b', 0))
  assert.ok('error' in U.nextRedirect('https://github.com/a', 'http://objects.githubusercontent.com/b', 0))
  assert.ok('error' in U.nextRedirect('https://github.com/a', null, 0))
  assert.ok('error' in U.nextRedirect('https://github.com/a', 'https://github.com/b', U.MAX_REDIRECTS))
})

/* ---------------- checksums ---------------- */
const H = 'a'.repeat(64)
await check('SHA256SUMS: text and binary mode lines parse; junk is skipped', () => {
  const m = U.parseSha256Sums(`${H}  purr-0.1.1-linux-x86_64.AppImage\r\n${'B'.repeat(64)} *purr_0.1.1_amd64.deb\nnot a line\n${'c'.repeat(63)}  short.bin\n`)
  assert.equal(m.size, 2)
  assert.equal(m.get('purr-0.1.1-linux-x86_64.AppImage'), H)
  assert.equal(m.get('purr_0.1.1_amd64.deb'), 'b'.repeat(64))
})
await check('SHA256SUMS: a match passes; a mismatch, a missing entry or a missing file refuses', () => {
  const m = U.parseSha256Sums(`${H}  x.AppImage\n`)
  assert.deepEqual(U.checksumVerdict(m, 'x.AppImage', H.toUpperCase()), { ok: true })
  assert.equal(U.checksumVerdict(m, 'x.AppImage', 'b'.repeat(64)).ok, false)
  assert.match(U.checksumVerdict(m, 'x.AppImage', 'b'.repeat(64)).error, /mismatch/i)
  assert.equal(U.checksumVerdict(m, 'y.AppImage', H).ok, false)
  assert.equal(U.checksumVerdict(null, 'x.AppImage', H).ok, false)
})

/* ---------------- pill, skip, settings, env ---------------- */
const st = (over = {}) => ({
  enabled: true, current: '0.1.0', state: 'available', latest: rel, lastChecked: 1, problem: null, installKind: 'appimage', manualReason: null,
  download: { state: 'idle', version: null, received: 0, total: 0, error: '' }, ...over,
})
await check('pill: shown for a newer version; hidden when off, up to date, older, or skipped', () => {
  assert.equal(U.pillVersion(st(), null), '0.1.1')
  assert.equal(U.pillLabel(st(), '0.1.1'), 'Update v0.1.1')
  assert.equal(U.pillVersion(st({ enabled: false }), null), null)
  assert.equal(U.pillVersion(st({ state: 'up-to-date' }), null), null)
  assert.equal(U.pillVersion(st({ current: '0.1.1' }), null), null)
  assert.equal(U.pillVersion(st({ current: '0.2.0' }), null), null)
  assert.equal(U.pillVersion(st(), '0.1.1'), null)
  // a skip of an older version does not hide a newer one
  assert.equal(U.pillVersion(st(), '0.1.0'), '0.1.1')
  assert.equal(U.pillLabel(st({ download: { state: 'downloading', version: '0.1.1', received: 50, total: 200, error: '' } }), '0.1.1'), 'Updating 25%')
  assert.equal(U.pillLabel(st({ download: { state: 'ready', version: '0.1.1', received: 1, total: 1, error: '' } }), '0.1.1'), 'Restart to update')
})
await check('about line: up to date / available / could not check / off', () => {
  assert.equal(U.aboutStatusText(st({ state: 'up-to-date', current: '0.1.1' })), 'Up to date (v0.1.1)')
  assert.equal(U.aboutStatusText(st()), 'Update available (v0.1.1)')
  assert.equal(U.aboutStatusText(st({ state: 'error' })), 'Could not check')
  assert.equal(U.aboutStatusText(st({ enabled: false, state: 'off' })), 'Update checks are off')
})
await check('settings: checkUpdates defaults on, skippedUpdateVersion keeps only a plain X.Y.Z', () => {
  assert.equal(S.DEFAULT_SETTINGS.checkUpdates, true)
  assert.equal(S.normalizeSettings({}).checkUpdates, true)
  assert.equal(S.normalizeSettings({ checkUpdates: false }).checkUpdates, false)
  assert.equal(S.normalizeSettings({ checkUpdates: 'no' }).checkUpdates, true)
  assert.equal(S.normalizeSettings({ skippedUpdateVersion: '0.1.1' }).skippedUpdateVersion, '0.1.1')
  assert.equal(S.normalizeSettings({ skippedUpdateVersion: 'v0.1.1' }).skippedUpdateVersion, null)
  assert.equal(S.normalizeSettings({ skippedUpdateVersion: 5 }).skippedUpdateVersion, null)
})
await check('env: production uses the real endpoint; hidden mode only the loopback override, else nothing', () => {
  assert.deepEqual(U.updateEndpointFromEnv({}), { url: U.UPDATE_ENDPOINT, loopbackTest: false })
  assert.deepEqual(U.updateEndpointFromEnv({ PURR_TEST_UPDATE_URL: 'http://127.0.0.1:9/x' }), { url: U.UPDATE_ENDPOINT, loopbackTest: false })
  assert.deepEqual(U.updateEndpointFromEnv({ PURR_TEST_HIDDEN: '1' }), { url: null, loopbackTest: false })
  assert.deepEqual(U.updateEndpointFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_UPDATE_URL: 'https://api.github.com/x' }), { url: null, loopbackTest: false })
  assert.deepEqual(U.updateEndpointFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_UPDATE_URL: 'http://127.0.0.1:9/x' }), { url: 'http://127.0.0.1:9/x', loopbackTest: true })
  assert.equal(U.firstCheckDelayFromEnv({}), 10000)
  assert.equal(U.firstCheckDelayFromEnv({ PURR_TEST_UPDATE_DELAY_MS: '500' }), 10000)
  assert.equal(U.firstCheckDelayFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_UPDATE_DELAY_MS: '500' }), 500)
  assert.ok(U.UPDATE_ENDPOINT === 'https://api.github.com/repos/axiads/purr/releases/latest')
})
await check('codesign: TeamIdentifier parses; ad-hoc (not set) and missing give null', () => {
  assert.equal(U.parseTeamId('Executable=/a\nTeamIdentifier=ABCDE12345\n'), 'ABCDE12345')
  assert.equal(U.parseTeamId('Signature=adhoc\nTeamIdentifier=not set\n'), null)
  assert.equal(U.parseTeamId('nothing'), null)
})

/* ---------------- install steps with stubbed OS ---------------- */
import { promises as fsp } from 'node:fs'
function stubOps(over = {}) {
  const calls = []
  const ops = {
    copyFile: (a, b) => { calls.push(['copyFile', a, b]); return fsp.copyFile(a, b) },
    chmod: (p, m) => { calls.push(['chmod', p, m]); return fsp.chmod(p, m) },
    rename: (a, b) => { calls.push(['rename', a, b]); return fsp.rename(a, b) },
    rm: (p) => { calls.push(['rm', p]); return fsp.rm(p, { recursive: true, force: true }) },
    mkdtemp: (p) => fsp.mkdtemp(p),
    readdir: (p) => fsp.readdir(p),
    writeFile: (p, d) => fsp.writeFile(p, d),
    run: async (cmd, args) => { calls.push(['run', cmd, ...args]); return { code: 0, stdout: '', stderr: '' } },
    spawnDetached: (cmd, args) => { calls.push(['spawnDetached', cmd, ...args]) },
    relaunch: (o) => { calls.push(['relaunch', o]) },
    quit: () => { calls.push(['quit']) },
    log: () => {},
    ...over,
  }
  return { ops, calls }
}

await check('AppImage: the verified file replaces the running AppImage (755, atomic rename), relaunch + quit', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'appimage-'))
  const running = join(dir, 'purr.AppImage')
  writeFileSync(running, 'OLD', { mode: 0o755 })
  const verified = join(dir, 'download.AppImage')
  writeFileSync(verified, 'NEW-VERSION', { mode: 0o600 })
  const { ops, calls } = stubOps()
  await I.installAppImage(verified, running, ops)
  assert.equal(readFileSync(running, 'utf8'), 'NEW-VERSION')
  assert.equal(statSync(running).mode & 0o777, 0o755)
  assert.deepEqual(readdirSync(dir).sort(), ['download.AppImage', 'purr.AppImage'])
  const rn = calls.find((c) => c[0] === 'rename')
  assert.ok(rn[1].startsWith(join(dir, '.purr.AppImage.update-')) && rn[2] === running)
  assert.deepEqual(calls.slice(-2), [['relaunch', { execPath: running }], ['quit']])
})
await check('AppImage: a failed rename keeps the running file, removes the temp, never relaunches', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'appimage-fail-'))
  const running = join(dir, 'purr.AppImage')
  writeFileSync(running, 'OLD')
  const verified = join(dir, 'v.AppImage')
  writeFileSync(verified, 'NEW')
  const { ops, calls } = stubOps({ rename: async () => { throw new Error('EBUSY') } })
  await assert.rejects(() => I.installAppImage(verified, running, ops), /Could not replace/)
  assert.equal(readFileSync(running, 'utf8'), 'OLD')
  assert.deepEqual(readdirSync(dir).sort(), ['purr.AppImage', 'v.AppImage'])
  assert.ok(!calls.some((c) => c[0] === 'relaunch' || c[0] === 'quit'))
})
await check('Windows: the verified -setup.exe runs detached with /S --updated --force-run, then quit', async () => {
  const { ops, calls } = stubOps()
  await I.installNsis('C:\\Users\\u\\AppData\\Roaming\\purr\\updates\\purr-0.1.1-win-x64-setup.exe', ops)
  assert.deepEqual(calls, [['spawnDetached', 'C:\\Users\\u\\AppData\\Roaming\\purr\\updates\\purr-0.1.1-win-x64-setup.exe', '/S', '--updated', '--force-run'], ['quit']])
  const { ops: o2, calls: c2 } = stubOps()
  await assert.rejects(() => I.installNsis('C:\\x\\purr.zip', o2))
  assert.equal(c2.length, 0)
})

/** A stubbed macOS: ditto -x -k writes a fake purr.app into the target; codesign answers per the scenario. */
function macOps(scn) {
  return stubOps({
    run: async (cmd, args) => {
      scn.calls.push([cmd, ...args])
      if (cmd === 'ditto' && args[0] === '-x') {
        await fsp.mkdir(join(args[3], 'purr.app', 'Contents'), { recursive: true })
        await fsp.writeFile(join(args[3], 'purr.app', 'Contents', 'v'), 'NEW')
        return { code: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'codesign' && args[0] === '--verify') return { code: scn.verify, stdout: '', stderr: '' }
      if (cmd === 'codesign' && args[0] === '-dv') {
        const team = args[2].includes('extract-') ? scn.newTeam : scn.curTeam
        return { code: 0, stdout: '', stderr: `Executable=${args[2]}\nTeamIdentifier=${team}\n` }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
  })
}
async function macFixture(tag) {
  const dir = mkdtempSync(join(tmpRoot, `mac-${tag}-`))
  const apps = join(dir, 'Applications')
  const bundle = join(apps, 'purr.app')
  await fsp.mkdir(join(bundle, 'Contents'), { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'v'), 'OLD')
  const work = join(dir, 'updates')
  await fsp.mkdir(work)
  const zip = join(work, 'purr-0.1.1-mac-arm64.zip')
  writeFileSync(zip, 'zip')
  return { dir, apps, bundle, work, zip }
}
await check('macOS: ditto, codesign --verify --deep --strict, same Team ID -> the bundle is swapped (backup kept), relaunch', async () => {
  const f = await macFixture('ok')
  const scn = { verify: 0, newTeam: 'TEAM123456', curTeam: 'TEAM123456', calls: [] }
  const { ops, calls } = macOps(scn)
  await I.installMac(f.zip, f.bundle, f.work, ops)
  assert.equal(readFileSync(join(f.bundle, 'Contents', 'v'), 'utf8'), 'NEW')
  assert.deepEqual(scn.calls[0].slice(0, 3), ['ditto', '-x', '-k'])
  assert.ok(scn.calls.some((c) => c.join(' ').startsWith('codesign --verify --deep --strict')))
  const backups = readdirSync(f.apps).filter((n) => n.startsWith('.purr.app.backup-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(f.apps, backups[0], 'Contents', 'v'), 'utf8'), 'OLD')
  assert.deepEqual(calls.slice(-2), [['relaunch', {}], ['quit']])
  // the next start removes the backup
  await I.cleanupMacBackup(f.work, { rm: (p) => fsp.rm(p, { recursive: true, force: true }), readFile: (p) => fsp.readFile(p, 'utf8') })
  assert.equal(readdirSync(f.apps).filter((n) => n.startsWith('.purr.app.backup-')).length, 0)
  assert.equal(existsSync(join(f.work, 'mac-backup.json')), false)
})
for (const [label, scn] of [
  ['a failed codesign verification', { verify: 1, newTeam: 'TEAM123456', curTeam: 'TEAM123456' }],
  ['a Team ID mismatch', { verify: 0, newTeam: 'EVIL000000', curTeam: 'TEAM123456' }],
  ['an ad-hoc signature (no Team ID)', { verify: 0, newTeam: 'not set', curTeam: 'not set' }],
]) {
  await check(`macOS: ${label} refuses; the running bundle is untouched, nothing relaunches`, async () => {
    const f = await macFixture('bad')
    const s = { ...scn, calls: [] }
    const { ops, calls } = macOps(s)
    await assert.rejects(() => I.installMac(f.zip, f.bundle, f.work, ops), /nothing was installed/)
    assert.equal(readFileSync(join(f.bundle, 'Contents', 'v'), 'utf8'), 'OLD')
    assert.ok(!calls.some((c) => c[0] === 'rename' || c[0] === 'relaunch' || c[0] === 'quit'))
    assert.deepEqual(readdirSync(f.apps), ['purr.app'])
    assert.deepEqual(readdirSync(f.work), ['purr-0.1.1-mac-arm64.zip'])
  })
}
await check('macOS: a failed move-in restores the old bundle', async () => {
  const f = await macFixture('restore')
  const s = { verify: 0, newTeam: 'T1', curTeam: 'T1', calls: [] }
  const base = macOps(s)
  let n = 0
  const ops = { ...base.ops, rename: async (a, b) => { n += 1; if (n === 2) throw new Error('EACCES'); return fsp.rename(a, b) } }
  await assert.rejects(() => I.installMac(f.zip, f.bundle, f.work, ops), /old one was restored/)
  assert.equal(readFileSync(join(f.bundle, 'Contents', 'v'), 'utf8'), 'OLD')
  assert.deepEqual(readdirSync(f.apps), ['purr.app'])
})

/* ---------------- row 74: the fallback route, rate limits, plain words ---------------- */
// the Location below is what `curl -sI https://github.com/axiads/purr/releases/latest`
// answered on 2026-12-16 (HTTP/2 302); no test reaches github.com
const REAL_LOCATION = 'https://github.com/axiads/purr/releases/tag/v0.1.2'
await check('row74: artifact names follow electron-builder (x86_64 AppImage, amd64 deb, x64 elsewhere)', () => {
  assert.equal(U.artifactArch('x64', 'AppImage'), 'x86_64')
  assert.equal(U.artifactArch('x64', 'deb'), 'amd64')
  assert.equal(U.artifactArch('x64', 'tar.gz'), 'x64')
  assert.equal(U.artifactArch('arm64', 'AppImage'), 'arm64')
  assert.equal(U.artifactArch('arm64', 'deb'), 'arm64')
  assert.equal(U.artifactArch('ia32', 'deb'), 'i386')
  assert.deepEqual(U.fallbackAssetNames('0.1.2', 'linux', 'x64'), ['purr-0.1.2-linux-x86_64.AppImage', 'purr_0.1.2_amd64.deb', 'purr-0.1.2-linux-x64.tar.gz', 'SHA256SUMS.txt'])
  assert.deepEqual(U.fallbackAssetNames('0.1.2', 'win32', 'x64'), ['purr-0.1.2-win-x64-setup.exe', 'purr-0.1.2-win-x64.zip', 'SHA256SUMS.txt'])
  assert.deepEqual(U.fallbackAssetNames('0.1.2', 'darwin', 'arm64'), ['purr-0.1.2-mac-arm64.dmg', 'purr-0.1.2-mac-arm64.zip', 'SHA256SUMS.txt'])
  // the names the API path sees for the same release (the fake mirrors the release workflow)
  for (const n of U.fallbackAssetNames('0.1.1', 'linux', 'x64').slice(0, 3)) assert.ok(sample.assets.some((a) => a.name === n) || n.endsWith('.tar.gz'), n)
})
await check('row74: the releases/latest redirect -> a release with releases/download/<tag>/<name> URLs', () => {
  const r = U.releaseFromLatestRedirect(REAL_LOCATION, U.RELEASES_PAGE, 'linux', 'x64')
  assert.equal(r.version, '0.1.2')
  assert.equal(r.tag, 'v0.1.2')
  assert.equal(r.htmlUrl, REAL_LOCATION)
  assert.equal(r.notes, `[Read the release notes on GitHub](${REAL_LOCATION})`)
  assert.equal(r.publishedAt, '')
  const sums = r.assets.find((a) => a.name === 'SHA256SUMS.txt')
  assert.equal(sums.url, 'https://github.com/axiads/purr/releases/download/v0.1.2/SHA256SUMS.txt')
  const inst = U.pickInstallAsset(r.assets, 'x64', 'appimage')
  assert.equal(inst.url, 'https://github.com/axiads/purr/releases/download/v0.1.2/purr-0.1.2-linux-x86_64.AppImage')
  assert.ok(r.assets.every((a) => U.isAllowedDownloadUrl(a.url)))
  assert.equal(U.pickDownloadAsset(r.assets, 'linux', 'x64', 'deb').name, 'purr_0.1.2_amd64.deb')
  const mac = U.releaseFromLatestRedirect(REAL_LOCATION, U.RELEASES_PAGE, 'darwin', 'arm64')
  assert.equal(U.pickInstallAsset(mac.assets, 'arm64', 'mac').name, 'purr-0.1.2-mac-arm64.zip')
  assert.equal(U.pickDownloadAsset(mac.assets, 'darwin', 'arm64', 'mac').name, 'purr-0.1.2-mac-arm64.dmg')
  const win = U.releaseFromLatestRedirect('/axiads/purr/releases/tag/v0.1.2', U.RELEASES_PAGE, 'win32', 'x64')
  assert.equal(U.pickInstallAsset(win.assets, 'x64', 'nsis').url, 'https://github.com/axiads/purr/releases/download/v0.1.2/purr-0.1.2-win-x64-setup.exe')
})
await check('row74: a redirect off the repository, off the hosts, to a prerelease or to nothing is refused', () => {
  const R = (loc, loop = false) => U.releaseFromLatestRedirect(loc, U.RELEASES_PAGE, 'linux', 'x64', loop)
  assert.equal(R(null), null)
  assert.equal(R(''), null)
  assert.equal(R('https://github.com/axiads/purr/releases'), null)
  assert.equal(R('https://github.com/someone/purr/releases/tag/v0.1.2'), null)
  assert.equal(R('https://evil.example/axiads/purr/releases/tag/v0.1.2'), null)
  assert.equal(R('http://github.com/axiads/purr/releases/tag/v0.1.2'), null)
  assert.equal(R('https://github.com/axiads/purr/releases/tag/v0.2.0-beta.1'), null)
  assert.equal(R('https://github.com/axiads/purr/releases/tag/nightly'), null)
  assert.equal(R('https://github.com/axiads/purr/releases/tag/v0.1.2?x=1'), null)
  assert.equal(R('https://github.com/axiads/purr/releases/tag/v0.1.2/extra'), null)
  assert.equal(R('http://127.0.0.1:9/axiads/purr/releases/tag/v0.1.2'), null)
  // positive control: the loopback form only in test mode
  assert.equal(R('http://127.0.0.1:9/axiads/purr/releases/tag/v0.1.2', true).assets[0].url, 'http://127.0.0.1:9/axiads/purr/releases/download/v0.1.2/purr-0.1.2-linux-x86_64.AppImage')
  assert.equal(U.webLatestUrlFor(U.UPDATE_ENDPOINT, false), 'https://github.com/axiads/purr/releases/latest')
  assert.equal(U.webLatestUrlFor('http://127.0.0.1:9/repos/axiads/purr/releases/latest', true), 'http://127.0.0.1:9/axiads/purr/releases/latest')
})
await check('row74: rate-limit detection and the retry time (Retry-After, x-ratelimit-reset, 1 min to 24 h)', () => {
  const H = (o) => new Headers(o)
  const now = 1_800_000_000_000
  assert.equal(U.rateLimitRetryAt(403, H({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 600) }), now), now + 600_000)
  assert.equal(U.rateLimitRetryAt(429, H({ 'retry-after': '120' }), now), now + 120_000)
  assert.equal(U.rateLimitRetryAt(403, H({ 'retry-after': new Date(now + 300_000).toUTCString() }), now), now + 300_000)
  assert.equal(U.rateLimitRetryAt(429, H({}), now), now + 60_000)
  assert.equal(U.rateLimitRetryAt(403, H({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' }), now), now + 60_000)
  assert.equal(U.rateLimitRetryAt(429, H({ 'retry-after': '999999' }), now), now + U.CHECK_INTERVAL_MS)
  // not a rate limit: a plain 403, a 403 with quota left, a 404, a 500
  assert.equal(U.rateLimitRetryAt(403, H({}), now), null)
  assert.equal(U.rateLimitRetryAt(403, H({ 'x-ratelimit-remaining': '12' }), now), null)
  assert.equal(U.rateLimitRetryAt(404, H({ 'retry-after': '5' }), now), null)
  assert.equal(U.rateLimitRetryAt(500, H({}), now), null)
})
await check('row74: plain words: GitHub is busy / No internet connection / the short reason', () => {
  const now = 1_800_000_000_000
  const busy = { kind: 'rate-limited', reason: 'x', retryAt: now + 11 * 60_000 + 1 }
  assert.equal(U.checkProblemText(busy, now), 'GitHub is busy, will try again in 12 min')
  assert.equal(U.checkProblemText({ ...busy, retryAt: now + 1000 }, now), 'GitHub is busy, will try again in 1 min')
  assert.equal(U.checkProblemText({ ...busy, retryAt: null }, now), 'GitHub is busy, will try again later')
  assert.equal(U.checkProblemText({ kind: 'offline', reason: 'ENOTFOUND', retryAt: null }), 'No internet connection')
  assert.equal(U.checkProblemText({ kind: 'timeout', reason: '', retryAt: null }), 'Could not check: GitHub did not answer in time')
  assert.equal(U.checkProblemText({ kind: 'failed', reason: 'GitHub answered 500', retryAt: null }), 'Could not check: GitHub answered 500')
  assert.equal(U.aboutStatusText(st({ state: 'error', problem: busy }), now), 'GitHub is busy, will try again in 12 min')
  assert.equal(U.aboutStatusText(st({ state: 'available', problem: busy }), now), 'Update available (v0.1.1). Last check: GitHub is busy, will try again in 12 min')
  assert.equal(U.pillTitle(st({ problem: busy }), '0.1.1', now), 'Update available: v0.1.1. Last check: GitHub is busy, will try again in 12 min')
  assert.equal(U.pillTitle(st(), '0.1.1', now), 'Update available: v0.1.1')
  // combining the two routes
  const off = { kind: 'offline', reason: 'ECONNREFUSED', retryAt: null }
  const f404 = { kind: 'failed', reason: 'GitHub answered 404', retryAt: null }
  assert.equal(U.combineProblems(busy, off).kind, 'offline')
  assert.equal(U.combineProblems(busy, f404).kind, 'rate-limited')
  assert.equal(U.combineProblems(busy, { ...busy, retryAt: now + 1 }).retryAt, busy.retryAt)
  assert.deepEqual(U.combineProblems(f404, { kind: 'failed', reason: 'GitHub answered 500', retryAt: null }), f404)
  assert.equal(U.combineProblems(null, null), null)
})
await check('row74: problemOf: a refused connection is offline, a timeout is a timeout, an HTTP answer a short reason', async () => {
  const net = await import('node:net')
  const port = await new Promise((r) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)) }) })
  let err = null
  try { await fetch(`http://127.0.0.1:${port}/`) } catch (e) { err = e }
  assert.ok(err)
  assert.equal(N.problemOf(err).kind, 'offline')
  assert.equal(N.problemOf(new DOMException('The operation was aborted due to timeout', 'TimeoutError')).kind, 'timeout')
  assert.deepEqual(N.problemOf(new N.UpdateNetError('x', 503)), { kind: 'failed', reason: 'GitHub answered 503', retryAt: null })
  assert.deepEqual(N.problemOf(new N.UpdateNetError('x', 403, 42)), { kind: 'rate-limited', reason: 'x', retryAt: 42 })
})

/* ---------------- the service against the loopback fake ---------------- */
const fake = spawn(process.execPath, [join(scriptDir, 'fake-releases-server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] })
process.on('exit', () => { try { fake.kill() } catch { /* gone */ } })
const fakePort = await new Promise((resolve, reject) => {
  let buf = ''
  const timer = setTimeout(() => reject(new Error('fake-releases-server did not report its port')), 10_000)
  fake.stdout.on('data', (d) => {
    buf += d
    const m = /PURR_FAKE_READY fake-releases-server (\d+)/.exec(buf)
    if (m) { clearTimeout(timer); resolve(Number(m[1])) }
  })
  fake.on('exit', (code) => reject(new Error(`fake-releases-server exited with ${code}`)))
})
const FAKE = `http://127.0.0.1:${fakePort}`
const setFake = (tag, mode = 'ok') => fetch(`${FAKE}/__set?tag=${tag}&mode=${mode}`).then((r) => r.json())
const hits = () => fetch(`${FAKE}/__hits`).then((r) => r.json())

/** fetch through a recorder: every URL the service asked for */
const asked = []
const recFetch = (url, init) => { asked.push(String(url)); return fetch(url, init) }

function makeService(over = {}) {
  const work = mkdtempSync(join(tmpRoot, 'svc-'))
  const running = join(work, 'running', 'purr.AppImage')
  mkdtempSync(join(tmpRoot, 'x-'))
  const { ops, calls } = stubOps()
  let enabled = true
  const pushes = []
  const svc = new UpdateService({
    current: '0.1.0', platform: 'linux', arch: 'x64', installKind: 'appimage',
    endpoint: `${FAKE}/repos/axiads/purr/releases/latest`, loopbackTest: true, firstDelayMs: 60_000,
    workDir: join(work, 'updates'), enabled: () => enabled, push: (s) => pushes.push(s), ops,
    runningAppImage: running, macBundle: '', fetchFn: recFetch, ...over,
  })
  return { svc, calls, pushes, running, work, setEnabled: (v) => { enabled = v; svc.setEnabled(v) } }
}

await check('service: a newer tag -> available; same and older -> up to date; 404 -> could not check', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0')
  assert.equal((await svc.checkNow()).state, 'available')
  await setFake('v0.1.0')
  assert.equal((await svc.checkNow()).state, 'up-to-date')
  await setFake('v0.0.9')
  assert.equal((await svc.checkNow()).state, 'up-to-date')
  await setFake('v99.0.0', '404')
  const nf = await svc.checkNow()
  assert.equal(nf.state, 'error')
  // row 74: the API 404 fell back to the web route, which 404s too: a short reason
  assert.deepEqual(nf.problem, { kind: 'failed', reason: 'GitHub answered 404', retryAt: null })
  assert.equal(U.aboutStatusText(nf), 'Could not check: GitHub answered 404')
  svc.stop()
})
await check('service: the check sends the documented Accept header and the plain User-Agent only', async () => {
  let seen = null
  const { svc } = makeService({ fetchFn: (url, init) => { seen = init; return fetch(url, init) } })
  await setFake('v99.0.0')
  await svc.checkNow()
  assert.equal(seen.headers.Accept, 'application/vnd.github+json')
  assert.equal(seen.headers['User-Agent'], 'purr-update-check')
  assert.deepEqual(Object.keys(seen.headers).sort(), ['Accept', 'User-Agent'])
  svc.stop()
})
await check('service: download follows the redirect, verifies SHA-256, install swaps the fake running AppImage', async () => {
  const { svc, calls, running } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD-APPIMAGE', { mode: 0o755 })
  await setFake('v99.0.0')
  await svc.checkNow()
  const s = await svc.download()
  assert.equal(s.download.state, 'ready', s.download.error)
  assert.ok(s.download.received > 300 * 1024)
  assert.ok(asked.some((u) => u.includes('/download/purr-99.0.0-linux-x86_64.AppImage')) && asked.some((u) => u.includes('/objects/purr-99.0.0-linux-x86_64.AppImage')))
  const after = await svc.install()
  assert.equal(after.download.state, 'installing')
  const content = readFileSync(running)
  assert.ok(content.toString('utf8', 0, 60).startsWith('FAKE-ASSET purr-99.0.0-linux-x86_64.AppImage v99.0.0'))
  const sums = await fetch(`${FAKE}/objects/SHA256SUMS.txt`).then((r) => r.text())
  assert.ok(sums.includes(createHash('sha256').update(content).digest('hex')))
  assert.deepEqual(calls.slice(-2), [['relaunch', { execPath: running }], ['quit']])
  svc.stop()
})
for (const [mode, re] of [['badsum', /mismatch/i], ['nosums', /no SHA256SUMS/i]]) {
  await check(`service: ${mode} -> clear error, the download is deleted, install refuses`, async () => {
    const { svc, calls, running, work } = makeService()
    await fsp.mkdir(join(running, '..'), { recursive: true })
    writeFileSync(running, 'OLD-APPIMAGE')
    await setFake('v99.0.0', mode)
    await svc.checkNow()
    const s = await svc.download()
    assert.equal(s.download.state, 'error')
    assert.match(s.download.error, re)
    const left = existsSync(join(work, 'updates')) ? readdirSync(join(work, 'updates')) : []
    assert.deepEqual(left, [])
    const i = await svc.install()
    assert.equal(i.download.state, 'error')
    assert.equal(readFileSync(running, 'utf8'), 'OLD-APPIMAGE')
    assert.ok(!calls.some((c) => c[0] === 'relaunch' || c[0] === 'quit'))
    svc.stop()
  })
}
await check('service: a redirect off the allow-list is refused before it is followed', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'offhost')
  await svc.checkNow()
  const n0 = asked.length
  const s = await svc.download()
  assert.equal(s.download.state, 'error')
  assert.match(s.download.error, /allow-list/)
  assert.ok(!asked.slice(n0).some((u) => u.includes('example.com')))
  svc.stop()
})
await check('service: a file changed after verification is never installed', async () => {
  const { svc, calls, running, work } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD')
  await setFake('v99.0.0')
  await svc.checkNow()
  assert.equal((await svc.download()).download.state, 'ready')
  writeFileSync(join(work, 'updates', 'purr-99.0.0-linux-x86_64.AppImage'), 'TAMPERED')
  const i = await svc.install()
  assert.match(i.download.error, /changed after it was verified/)
  assert.equal(readFileSync(running, 'utf8'), 'OLD')
  assert.ok(!calls.some((c) => c[0] === 'relaunch'))
  svc.stop()
})
await check('service: cancel stops a download and leaves no file', async () => {
  const slowFetch = async (url, init) => {
    const res = await fetch(url, init)
    if (!String(url).includes('/objects/purr-')) return res
    const reader = res.body.getReader()
    let pending = new Uint8Array(0)
    const body = new ReadableStream({
      async pull(c) {
        await new Promise((r) => setTimeout(r, 30))
        if (pending.length === 0) {
          const { done, value } = await reader.read()
          if (done) { c.close(); return }
          pending = value
        }
        c.enqueue(pending.subarray(0, 8192))
        pending = pending.subarray(8192)
      },
      cancel() { reader.cancel() },
    })
    return new Response(body, { status: res.status, headers: res.headers })
  }
  const { svc, work } = makeService({ fetchFn: slowFetch })
  await setFake('v99.0.0')
  await svc.checkNow()
  const p = svc.download()
  await new Promise((r) => setTimeout(r, 200))
  svc.cancel()
  const s = await p
  assert.equal(s.download.state, 'idle', s.download.error)
  const left = existsSync(join(work, 'updates')) ? readdirSync(join(work, 'updates')) : []
  assert.deepEqual(left, [])
  svc.stop()
})
await check('service: a deb / manual copy never downloads; Download opens the right asset or the release page', async () => {
  const { svc } = makeService({ installKind: 'deb' })
  await setFake('v99.0.0')
  await svc.checkNow()
  const n0 = asked.length
  const s = await svc.download()
  assert.equal(s.download.state, 'error')
  assert.match(s.download.error, /package manager/)
  assert.equal(asked.length, n0)
  assert.ok(svc.externalUrl('download').endsWith('/download/purr_99.0.0_amd64.deb'))
  assert.ok(svc.externalUrl('release').endsWith('/release-page/v99.0.0'))
  svc.stop()
  const win = makeService({ installKind: 'nsis', platform: 'win32', arch: 'arm64' })
  await win.svc.checkNow()
  assert.ok(win.svc.externalUrl('download').endsWith('/release-page/v99.0.0'))
  win.svc.stop()
})
await check('service: with the setting off nothing is requested (check now, schedule, download)', async () => {
  await setFake('v99.0.0')
  const h0 = await hits()
  const { svc, setEnabled } = makeService({ firstDelayMs: 300 })
  setEnabled(false)
  svc.start()
  const s = await svc.checkNow()
  assert.equal(s.state, 'off')
  await svc.download()
  await new Promise((r) => setTimeout(r, 700))
  const h1 = await hits()
  assert.deepEqual(h1, h0)
  // positive control: the same service, switched on, checks after the delay
  setEnabled(true)
  await new Promise((r) => setTimeout(r, 700))
  const h2 = await hits()
  assert.equal(h2.latest, h0.latest + 1)
  assert.equal(svc.getStatus().state, 'available')
  // and off again aborts at once
  setEnabled(false)
  assert.equal(svc.getStatus().state, 'off')
  svc.stop()
})
await check('service: hidden test mode without the fake endpoint contacts nothing', async () => {
  const n0 = asked.length
  const { svc } = makeService({ endpoint: null })
  await svc.checkNow()
  assert.equal(asked.length, n0)
  svc.stop()
})

/* ---------------- row 74: the service falls back to the web route ---------------- */
await check('row74 service: API ok -> no fallback request', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'ok')
  const h0 = await hits()
  const s = await svc.checkNow()
  const h1 = await hits()
  assert.equal(s.state, 'available')
  assert.equal(s.problem, null)
  assert.equal(h1.latest, h0.latest + 1)
  assert.equal(h1.web, h0.web)
  assert.ok(s.latest.notes.includes("What's new"))
  svc.stop()
})
await check('row74 service: API 403 rate-limited -> the web route finds the release; download verifies and installs', async () => {
  const { svc, calls, running } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD-APPIMAGE', { mode: 0o755 })
  await setFake('v99.0.0', 'ratelimit')
  const h0 = await hits()
  const s = await svc.checkNow()
  const h1 = await hits()
  assert.equal(s.state, 'available')
  assert.equal(s.problem, null)
  assert.equal(h1.latest, h0.latest + 1)
  assert.equal(h1.web, h0.web + 1)
  assert.equal(s.latest.version, '99.0.0')
  assert.equal(s.latest.htmlUrl, `${FAKE}/axiads/purr/releases/tag/v99.0.0`)
  assert.equal(s.latest.notes, `[Read the release notes on GitHub](${FAKE}/axiads/purr/releases/tag/v99.0.0)`)
  assert.equal(U.aboutStatusText(s), 'Update available (v99.0.0)')
  const n0 = asked.length
  const d = await svc.download()
  assert.equal(d.download.state, 'ready', d.download.error)
  const urls = asked.slice(n0)
  assert.ok(urls.includes(`${FAKE}/axiads/purr/releases/download/v99.0.0/SHA256SUMS.txt`), urls.join(' '))
  assert.ok(urls.includes(`${FAKE}/axiads/purr/releases/download/v99.0.0/purr-99.0.0-linux-x86_64.AppImage`), urls.join(' '))
  const after = await svc.install()
  assert.equal(after.download.state, 'installing')
  assert.ok(readFileSync(running).toString('utf8', 0, 60).startsWith('FAKE-ASSET purr-99.0.0-linux-x86_64.AppImage v99.0.0'))
  assert.deepEqual(calls.slice(-2), [['relaunch', { execPath: running }], ['quit']])
  assert.equal(svc.externalUrl('release'), `${FAKE}/axiads/purr/releases/tag/v99.0.0`)
  svc.stop()
})
await check('row74 service: after a rate limit the API waits for x-ratelimit-reset; past it the API is asked again', async () => {
  let offset = 0
  const { svc } = makeService({ now: () => Date.now() + offset })
  await setFake('v99.0.0', 'ratelimit')
  await svc.checkNow()
  await setFake('v99.0.1', 'ok')
  const h0 = await hits()
  const s = await svc.checkNow()
  const h1 = await hits()
  assert.equal(h1.latest, h0.latest, 'the API was asked before its reset')
  assert.equal(h1.web, h0.web + 1)
  assert.equal(s.latest.version, '99.0.1')
  offset = 11 * 60_000
  const s2 = await svc.checkNow()
  const h2 = await hits()
  assert.equal(h2.latest, h1.latest + 1)
  assert.equal(h2.web, h1.web)
  assert.ok(s2.latest.notes.includes("What's new"))
  svc.stop()
})
await check('row74 service: a 429 with Retry-After falls back too', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'ratelimit429')
  const s = await svc.checkNow()
  assert.equal(s.state, 'available')
  assert.equal(s.latest.htmlUrl, `${FAKE}/axiads/purr/releases/tag/v99.0.0`)
  svc.stop()
})
await check('row74 service: both rate limited -> "GitHub is busy, will try again in 12 min", and a retry runs at the reset', async () => {
  let offset = 0
  const { svc, pushes } = makeService({ now: () => Date.now() + offset })
  await setFake('v99.0.0', 'busy')
  const s = await svc.checkNow()
  assert.equal(s.state, 'error')
  assert.equal(s.problem.kind, 'rate-limited')
  assert.equal(U.aboutStatusText(s, Date.now()), 'GitHub is busy, will try again in 12 min')
  assert.equal(U.pillVersion(s, null), null)
  // the scheduled retry: move the clock to the reset; the timer fires about 1 s later
  await setFake('v99.0.0', 'ok')
  const h0 = await hits()
  offset = 12 * 60_000
  svc.stop() // stop() clears the timer: re-arm it through one more busy check at the moved clock
  await setFake('v99.0.0', 'busy')
  const again = await svc.checkNow()
  assert.equal(again.state, 'error')
  const hBusy = await hits()
  assert.equal(hBusy.latest, h0.latest + 1, 'past the reset the API is asked again')
  await setFake('v99.0.0', 'ok')
  offset = 30 * 60_000
  const p0 = pushes.length
  await new Promise((r) => setTimeout(r, 2200))
  const h1 = await hits()
  assert.equal(h1.latest, hBusy.latest + 1, 'the retry at the reset did not run')
  assert.ok(pushes.slice(p0).some((p) => p.state === 'available' && p.problem === null))
  svc.stop()
})
await check('row74 service: a known newer version stays offered when a later check is rate limited (pill + tooltip)', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'ok')
  await svc.checkNow()
  await setFake('v99.0.0', 'busy')
  const s = await svc.checkNow()
  assert.equal(s.state, 'available')
  assert.equal(U.pillVersion(s, null), '99.0.0')
  assert.match(U.pillTitle(s, '99.0.0'), /^Update available: v99\.0\.0\. Last check: GitHub is busy, will try again in 1[12] min$/)
  assert.match(U.aboutStatusText(s), /Last check: GitHub is busy/)
  svc.stop()
})
await check('row74 service: both routes down -> the short reason; no connection -> "No internet connection"', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'down')
  const s = await svc.checkNow()
  assert.equal(s.state, 'error')
  assert.equal(U.aboutStatusText(s), 'Could not check: GitHub answered 500')
  svc.stop()
  const net = await import('node:net')
  const port = await new Promise((r) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)) }) })
  const off = makeService({ endpoint: `http://127.0.0.1:${port}/repos/axiads/purr/releases/latest` })
  const n0 = asked.length
  const o = await off.svc.checkNow()
  assert.equal(o.state, 'error')
  assert.equal(U.aboutStatusText(o), 'No internet connection')
  // both routes were tried, both on the loopback port only
  assert.deepEqual(asked.slice(n0), [`http://127.0.0.1:${port}/repos/axiads/purr/releases/latest`, `http://127.0.0.1:${port}/axiads/purr/releases/latest`])
  off.svc.stop()
})
await check('row74 service: a web redirect off the repository is refused (nothing to download)', async () => {
  const { svc } = makeService()
  await setFake('v99.0.0', 'badlocation')
  const s = await svc.checkNow()
  assert.equal(s.state, 'error')
  assert.equal(s.latest?.version ?? null, null)
  // the API was rate limited, so the line says so; the refused redirect gave no release
  assert.equal(s.problem.kind, 'rate-limited')
  assert.equal(s.latest, null)
  assert.ok(!asked.some((u) => u.includes('/someone/else/')), 'the off-repository location was followed')
  svc.stop()
})
await check('row74 service: a fallback release without SHA256SUMS.txt is never installed', async () => {
  const { svc, calls, running, work } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD-APPIMAGE')
  await setFake('v99.0.0', 'ratelimit')
  await svc.checkNow()
  await setFake('v99.0.0', 'nosums')
  const d = await svc.download()
  assert.equal(d.download.state, 'error')
  assert.match(d.download.error, /404/)
  const left = existsSync(join(work, 'updates')) ? readdirSync(join(work, 'updates')) : []
  assert.deepEqual(left, [])
  assert.equal((await svc.install()).download.state, 'error')
  assert.equal(readFileSync(running, 'utf8'), 'OLD-APPIMAGE')
  assert.ok(!calls.some((c) => c[0] === 'relaunch' || c[0] === 'quit'))
  svc.stop()
})
await check('row74 service: a fallback release with a wrong checksum is deleted, not installed', async () => {
  const { svc, running, work } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD-APPIMAGE')
  await setFake('v99.0.0', 'ratelimit')
  await svc.checkNow()
  await setFake('v99.0.0', 'badsum')
  const d = await svc.download()
  assert.equal(d.download.state, 'error')
  assert.match(d.download.error, /mismatch/i)
  const left = existsSync(join(work, 'updates')) ? readdirSync(join(work, 'updates')) : []
  assert.deepEqual(left, [])
  assert.equal(readFileSync(running, 'utf8'), 'OLD-APPIMAGE')
  svc.stop()
})

/* ---------------- row 85 (bug hunt): F03, F21, F22 ---------------- */

await check('row85 F03: a write-stream error during the download (backpressured) rejects; no uncaught exception, no hang', async () => {
  const uncaught = []
  const onUncaught = (e) => uncaught.push(e)
  process.on('uncaughtException', onUncaught)
  try {
    // a body far above the stream's buffer, so the first write backpressures;
    // the .part path sits under a FILE, so opening it fails (ENOTDIR)
    const dir = mkdtempSync(join(tmpRoot, 'f03-'))
    writeFileSync(join(dir, 'not-a-dir'), 'x')
    const dest = join(dir, 'not-a-dir', 'purr.AppImage')
    const body = new Uint8Array(1024 * 1024)
    const fetchFn = async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
    const out = await Promise.race([
      N.downloadToFile('http://127.0.0.1:9/x', dest, { fetchFn, loopbackTest: true }).then(() => 'resolved', (e) => e),
      new Promise((r) => setTimeout(() => r('hang'), 3000)),
    ])
    await new Promise((r) => setTimeout(r, 50))
    assert.notEqual(out, 'hang', 'downloadToFile never settled')
    assert.notEqual(out, 'resolved')
    assert.match(String(out?.message ?? out), /ENOTDIR/)
    assert.deepEqual(uncaught.map((e) => e.message), [], 'the stream error escaped as an uncaught exception')
    assert.equal(existsSync(dest + '.part'), false)
  } finally {
    process.off('uncaughtException', onUncaught)
  }
})

await check('row85 F21: macOS: the backup marker is written BEFORE the swap; a failed marker write installs nothing and cleans up', async () => {
  const f = await macFixture('f21')
  const s = { verify: 0, newTeam: 'T1', curTeam: 'T1', calls: [] }
  const base = macOps(s)
  const ops = { ...base.ops, writeFile: async (p, d) => { if (p.endsWith('mac-backup.json')) throw new Error('ENOSPC'); return fsp.writeFile(p, d) } }
  await assert.rejects(() => I.installMac(f.zip, f.bundle, f.work, ops), /nothing was installed/)
  assert.equal(readFileSync(join(f.bundle, 'Contents', 'v'), 'utf8'), 'OLD')
  assert.deepEqual(readdirSync(f.apps), ['purr.app'])
  assert.ok(!base.calls.some((c) => c[0] === 'rename' || c[0] === 'relaunch' || c[0] === 'quit'), JSON.stringify(base.calls))
  assert.deepEqual(readdirSync(f.work).filter((n) => n.startsWith('extract-')), [], 'the extract dir leaked')
  // positive control: the marker exists after a good install and names the backup
  const g = await macFixture('f21ok')
  const ok = macOps({ verify: 0, newTeam: 'T1', curTeam: 'T1', calls: [] })
  await I.installMac(g.zip, g.bundle, g.work, ok.ops)
  const marker = JSON.parse(readFileSync(join(g.work, 'mac-backup.json'), 'utf8'))
  assert.ok(existsSync(marker.backup), 'the marker does not name the kept backup')
  // a failed move-in removes the marker again (the backup was renamed back)
  const h = await macFixture('f21restore')
  const hb = macOps({ verify: 0, newTeam: 'T1', curTeam: 'T1', calls: [] })
  let n = 0
  const hops = { ...hb.ops, rename: async (a, b) => { n += 1; if (n === 2) throw new Error('EACCES'); return fsp.rename(a, b) } }
  await assert.rejects(() => I.installMac(h.zip, h.bundle, h.work, hops), /old one was restored/)
  assert.equal(existsSync(join(h.work, 'mac-backup.json')), false)
})

await check('row85 F22: download() during an install is refused; the verified file and the installing state stay', async () => {
  const { svc, running } = makeService()
  await fsp.mkdir(join(running, '..'), { recursive: true })
  writeFileSync(running, 'OLD-APPIMAGE', { mode: 0o755 })
  await setFake('v99.0.0')
  await svc.checkNow()
  assert.equal((await svc.download()).download.state, 'ready')
  const after = await svc.install()
  assert.equal(after.download.state, 'installing')
  const n0 = asked.length
  const again = await svc.download()
  assert.equal(again.download.state, 'installing')
  assert.equal(asked.length, n0, 'a second download started during the install')
  svc.stop()
})

console.log(`RESULT: ${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'UPDATE_CHECK_TESTS_PASSED' : 'UPDATE_CHECK_TESTS_FAILED')
try { fake.kill() } catch { /* gone */ }
process.exit(failed === 0 ? 0 : 1)
