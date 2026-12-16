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
  enabled: true, current: '0.1.0', state: 'available', latest: rel, lastChecked: 1, installKind: 'appimage', manualReason: null,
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
  assert.equal((await svc.checkNow()).state, 'error')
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

console.log(`RESULT: ${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'UPDATE_CHECK_TESTS_PASSED' : 'UPDATE_CHECK_TESTS_FAILED')
try { fake.kill() } catch { /* gone */ }
process.exit(failed === 0 ? 0 : 1)
