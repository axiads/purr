/**
 * Row 67 (update-check, extended to self-install): the pure rules of the
 * update check. No runtime imports: main, preload, renderer and the unit
 * tests (scripts/test-update-check.mjs) share them.
 *
 * The check reads GitHub's "latest release" endpoint
 * (GET /repos/{owner}/{repo}/releases/latest; the latest release is the
 * most recent non-prerelease, non-draft release). The fields used are the
 * documented ones: tag_name, html_url, body, published_at, draft,
 * prerelease and assets[] (name, browser_download_url, size).
 *
 * Row 74: when that endpoint fails (an unauthenticated client gets 60
 * requests per hour per IP; over the limit it answers 403 or 429), the check
 * falls back to the web route: GET https://github.com/axiads/purr/releases/latest
 * answers 302 with Location https://github.com/axiads/purr/releases/tag/vX.Y.Z
 * (checked with curl on 2026-12-16). The asset URLs are then built as
 * .../releases/download/vX.Y.Z/<name> with the names electron-builder gives
 * (the artifactName patterns of package.json), SHA256SUMS.txt included, so the
 * checksum verification of the download is the same on both routes.
 */

/** The one endpoint the update check contacts (when the setting is on). */
export const UPDATE_ENDPOINT = 'https://api.github.com/repos/axiads/purr/releases/latest'
/** The release page used when no asset matches; also the fallback route of
    the check (row 74): GitHub answers it with a redirect to the latest tag. */
export const RELEASES_PAGE = 'https://github.com/axiads/purr/releases/latest'
/** The repository path on github.com (the fallback route and its asset URLs). */
export const REPO_PATH = '/axiads/purr'
/** The checksum asset the release workflow uploads (`sha256sum * > SHA256SUMS.txt`). */
export const SHA256SUMS_NAME = 'SHA256SUMS.txt'
/** Release notes are capped at 8 KB. */
export const NOTES_CAP = 8 * 1024
/** First check 10 s after start, then every 24 h while running. */
export const FIRST_CHECK_DELAY_MS = 10_000
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
/** The request timeout of the check (and of the checksum file). */
export const CHECK_TIMEOUT_MS = 15_000
/** The User-Agent: a plain name, no user data, no identifiers. */
export const UPDATE_USER_AGENT = 'purr-update-check'
/** The hosts a download (and every redirect hop of it) may reach. */
export const DOWNLOAD_HOSTS: readonly string[] = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']
/** At most this many redirect hops per download. */
export const MAX_REDIRECTS = 5
/** A downloaded asset larger than this is refused (an installer is ~150 MB). */
export const MAX_ASSET_BYTES = 1024 * 1024 * 1024

/* ---------------- semver ---------------- */

export interface SemVer {
  major: number
  minor: number
  patch: number
  /** the prerelease part after '-', '' for a release */
  pre: string
}

/** 'v1.2.3', '1.2.3', '1.2.3-beta.1' (build metadata after '+' ignored); null otherwise. */
export function parseSemver(raw: unknown): SemVer | null {
  if (typeof raw !== 'string') return null
  const m = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? '' }
}

/** Compares two versions: negative when a < b, 0 when equal, positive when a > b.
    A prerelease sorts before its release (1.0.0-rc.1 < 1.0.0). */
export function compareSemver(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.pre === b.pre) return 0
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  return a.pre < b.pre ? -1 : 1
}

/** True when `latest` is a release (no prerelease part) newer than `current`. */
export function isNewerRelease(latest: unknown, current: unknown): boolean {
  const l = parseSemver(latest)
  const c = parseSemver(current)
  if (!l || !c || l.pre !== '') return false
  return compareSemver(l, c) > 0
}

/** '1.2.3' from 'v1.2.3' (no prefix, no build metadata); null when not semver. */
export function plainVersion(raw: unknown): string | null {
  const v = parseSemver(raw)
  if (!v) return null
  return `${v.major}.${v.minor}.${v.patch}${v.pre ? '-' + v.pre : ''}`
}

/* ---------------- the release payload ---------------- */

export interface ReleaseAsset {
  name: string
  url: string
  size: number
}

export interface ReleaseInfo {
  /** the version without the leading v ('0.1.1') */
  version: string
  tag: string
  htmlUrl: string
  /** the release notes (markdown), capped at NOTES_CAP bytes */
  notes: string
  /** ISO date-time or '' */
  publishedAt: string
  assets: ReleaseAsset[]
}

/** Cuts a string to at most `cap` UTF-8 bytes without splitting a character. */
export function capUtf8(s: string, cap: number): string {
  if (new TextEncoder().encode(s).length <= cap) return s
  let out = ''
  let used = 0
  for (const ch of s) {
    const n = new TextEncoder().encode(ch).length
    if (used + n > cap) break
    out += ch
    used += n
  }
  return out
}

/** Parses the latest-release JSON. Null for a draft, a prerelease, a tag
    that is not semver (vX.Y.Z) or a payload that is not an object. */
export function parseRelease(json: unknown): ReleaseInfo | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null
  const r = json as Record<string, unknown>
  if (r.draft === true || r.prerelease === true) return null
  const tag = typeof r.tag_name === 'string' ? r.tag_name.trim() : ''
  const sv = parseSemver(tag)
  if (!sv || sv.pre !== '') return null
  const version = plainVersion(tag) as string
  const htmlUrl = typeof r.html_url === 'string' ? r.html_url : ''
  const notes = typeof r.body === 'string' ? capUtf8(r.body, NOTES_CAP) : ''
  const publishedAt = typeof r.published_at === 'string' ? r.published_at : ''
  const assets: ReleaseAsset[] = []
  if (Array.isArray(r.assets)) {
    for (const a of r.assets) {
      if (!a || typeof a !== 'object') continue
      const x = a as Record<string, unknown>
      if (typeof x.name !== 'string' || typeof x.browser_download_url !== 'string') continue
      const size = typeof x.size === 'number' && Number.isFinite(x.size) && x.size >= 0 ? x.size : 0
      assets.push({ name: x.name, url: x.browser_download_url, size })
    }
  }
  return { version, tag, htmlUrl, notes, publishedAt, assets }
}

/* ---------------- the URL allow-list ---------------- */

/** True for an https URL on one of DOWNLOAD_HOSTS (no credentials, default
    port). With `loopbackTest` (hidden test mode with the fake endpoint),
    an http(s) URL on 127.0.0.1 / localhost is accepted too. */
export function isAllowedDownloadUrl(raw: unknown, loopbackTest = false): boolean {
  if (typeof raw !== 'string') return false
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (loopbackTest && (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true
  if (u.protocol !== 'https:' || u.port !== '') return false
  return DOWNLOAD_HOSTS.includes(u.hostname.toLowerCase())
}

/** The redirect policy of a download: the next URL when `location` (relative
    to `from`) is allowed and the hop budget is not spent; an Error
    message otherwise. */
export function nextRedirect(from: string, location: string | null, hops: number, loopbackTest = false): { url: string } | { error: string } {
  if (hops >= MAX_REDIRECTS) return { error: 'Too many redirects' }
  if (!location) return { error: 'Redirect without a location' }
  let next: string
  try {
    next = new URL(location, from).toString()
  } catch {
    return { error: 'Redirect to an invalid address' }
  }
  if (!isAllowedDownloadUrl(next, loopbackTest)) return { error: 'Redirect to a host outside the allow-list' }
  return { url: next }
}

/* ---------------- the fallback route (row 74) ---------------- */

/** The web URL of the latest release: RELEASES_PAGE, or in loopback test
    mode the same path on the fake's origin. */
export function webLatestUrlFor(endpoint: string, loopbackTest: boolean): string {
  if (!loopbackTest) return RELEASES_PAGE
  return new URL(`${REPO_PATH}/releases/latest`, endpoint).toString()
}

/** The ${arch} electron-builder puts in an artifact name (builder-util's
    getArtifactArchName): x64 is x86_64 in an AppImage and amd64 in a .deb;
    ia32 is i386 in both; anything else keeps the process.arch name. */
export function artifactArch(arch: string, ext: string): string {
  const appImage = ext.toLowerCase() === 'appimage'
  if (arch === 'x64') return appImage ? 'x86_64' : ext === 'deb' ? 'amd64' : 'x64'
  if (arch === 'ia32') return appImage || ext === 'deb' ? 'i386' : 'ia32'
  return arch
}

/** The asset names a release built by .github/workflows/release.yml carries
    for one platform and arch (the artifactName patterns of package.json),
    plus SHA256SUMS.txt. The same pick rules then choose among them. */
export function fallbackAssetNames(version: string, platform: string, arch: string): string[] {
  const v = version
  const out: string[] = []
  if (platform === 'linux') {
    out.push(`purr-${v}-linux-${artifactArch(arch, 'AppImage')}.AppImage`)
    out.push(`purr_${v}_${artifactArch(arch, 'deb')}.deb`)
    out.push(`purr-${v}-linux-${artifactArch(arch, 'tar.gz')}.tar.gz`)
  } else if (platform === 'win32') {
    out.push(`purr-${v}-win-${artifactArch(arch, 'exe')}-setup.exe`)
    out.push(`purr-${v}-win-${artifactArch(arch, 'zip')}.zip`)
  } else if (platform === 'darwin') {
    out.push(`purr-${v}-mac-${artifactArch(arch, 'dmg')}.dmg`)
    out.push(`purr-${v}-mac-${artifactArch(arch, 'zip')}.zip`)
  }
  out.push(SHA256SUMS_NAME)
  return out
}

/** The release the web route points to: `location` (the Location header of
    the releases/latest answer, relative to `from`) must be an allowed URL
    whose path is exactly REPO_PATH/releases/tag/vX.Y.Z (a release, not a
    prerelease). Null otherwise. Sizes are unknown (0); the notes are a link
    to the release page. */
export function releaseFromLatestRedirect(location: string | null, from: string, platform: string, arch: string, loopbackTest = false): ReleaseInfo | null {
  if (!location) return null
  let u: URL
  try {
    u = new URL(location, from)
  } catch {
    return null
  }
  if (!isAllowedDownloadUrl(u.toString(), loopbackTest) || u.search || u.hash) return null
  const m = new RegExp(`^${REPO_PATH}/releases/tag/([^/]+)$`).exec(u.pathname)
  if (!m) return null
  let tag: string
  try {
    tag = decodeURIComponent(m[1])
  } catch {
    return null
  }
  const sv = parseSemver(tag)
  if (!sv || sv.pre !== '' || !/^v?\d+\.\d+\.\d+$/.test(tag)) return null
  const version = plainVersion(tag) as string
  const htmlUrl = u.toString()
  const base = `${u.origin}${REPO_PATH}/releases/download/${encodeURIComponent(tag)}/`
  const assets = fallbackAssetNames(version, platform, arch).map((name) => ({ name, url: base + encodeURIComponent(name), size: 0 }))
  return { version, tag, htmlUrl, notes: `[Read the release notes on GitHub](${htmlUrl})`, publishedAt: '', assets }
}

/* ---------------- rate limits and check problems (row 74) ---------------- */

/** A header reader (a fetch Headers object fits). */
export interface HeaderGet {
  get(name: string): string | null
}

/** The earliest time (epoch ms) to ask again when `status` + `headers` are
    a GitHub rate limit; null when they are not. A rate limit is a 429, or a
    403 with x-ratelimit-remaining: 0 or a retry-after header. The time comes
    from retry-after (seconds or an HTTP date), else x-ratelimit-reset (epoch
    seconds), else one minute; it is kept between 1 min and 24 h from now. */
export function rateLimitRetryAt(status: number, headers: HeaderGet, now: number): number | null {
  if (status !== 403 && status !== 429) return null
  const retryAfter = headers.get('retry-after')
  const remaining = headers.get('x-ratelimit-remaining')
  const reset = headers.get('x-ratelimit-reset')
  if (status === 403 && retryAfter === null && remaining?.trim() !== '0') return null
  let at: number | null = null
  if (retryAfter !== null) {
    const t = retryAfter.trim()
    if (/^\d+$/.test(t)) at = now + Number(t) * 1000
    else {
      const d = Date.parse(t)
      if (Number.isFinite(d)) at = d
    }
  }
  if (at === null && reset !== null && /^\d+$/.test(reset.trim())) at = Number(reset.trim()) * 1000
  if (at === null) at = now + 60_000
  return Math.min(Math.max(at, now + 60_000), now + CHECK_INTERVAL_MS)
}

/** Why the last check failed (both routes):
    - rate-limited: GitHub refused for now; retryAt says when the API is asked again;
    - offline: no connection at all (DNS, refused, unreachable);
    - timeout: GitHub did not answer within CHECK_TIMEOUT_MS;
    - failed: anything else, with a short reason ('GitHub answered 404'). */
export interface CheckProblem {
  kind: 'rate-limited' | 'offline' | 'timeout' | 'failed'
  reason: string
  retryAt: number | null
}

/** The plain words for a problem: 'GitHub is busy, will try again in 12 min',
    'No internet connection', 'Could not check: GitHub answered 404'. */
export function checkProblemText(p: CheckProblem, now: number = Date.now()): string {
  if (p.kind === 'rate-limited') {
    if (p.retryAt === null) return 'GitHub is busy, will try again later'
    const min = Math.max(1, Math.ceil((p.retryAt - now) / 60_000))
    return `GitHub is busy, will try again in ${min} min`
  }
  if (p.kind === 'offline') return 'No internet connection'
  if (p.kind === 'timeout') return 'Could not check: GitHub did not answer in time'
  return p.reason ? `Could not check: ${p.reason}` : 'Could not check'
}

/** The problem both routes add up to: no connection on the last route wins
    (nothing can be reached now), then a rate limit on either (the latest
    retry time), then a timeout, then the API's own failure, else the web's. */
export function combineProblems(api: CheckProblem | null, web: CheckProblem | null): CheckProblem | null {
  if (!api && !web) return null
  if (web?.kind === 'offline' || (!web && api?.kind === 'offline')) return { kind: 'offline', reason: 'no connection', retryAt: null }
  const limited = [api, web].filter((p): p is CheckProblem => p?.kind === 'rate-limited')
  if (limited.length) {
    const times = limited.map((p) => p.retryAt).filter((t): t is number => t !== null)
    return { kind: 'rate-limited', reason: 'rate limit', retryAt: times.length ? Math.max(...times) : null }
  }
  if (web?.kind === 'timeout' || api?.kind === 'timeout') return { kind: 'timeout', reason: 'timeout', retryAt: null }
  return (api ?? web) as CheckProblem
}

/* ---------------- assets per platform ---------------- */

/** How this copy of purr was installed, which decides whether it can
    update itself:
    - appimage: Linux, run from an AppImage (APPIMAGE set): self-install;
    - nsis: Windows, installed by the -setup.exe (its uninstaller sits next
      to purr.exe): self-install through the silent installer;
    - mac: macOS, a writable .app bundle outside a mounted image: self-install;
    - deb: Linux, run from /usr or /opt (the .deb): notify + Download;
    - manual: anything else (tar.gz, the Windows zip, a read-only bundle, a
      development run): notify + Download. */
export type InstallKind = 'appimage' | 'nsis' | 'mac' | 'deb' | 'manual'

export interface InstallFacts {
  platform: string
  /** process.env.APPIMAGE */
  appImage?: string
  /** process.execPath */
  execPath: string
  /** Windows: 'Uninstall purr.exe' exists next to purr.exe */
  hasNsisUninstaller?: boolean
  /** macOS: the .app bundle path ('' when not inside one) */
  macBundle?: string
  /** macOS: the bundle and its folder are writable */
  macBundleWritable?: boolean
  /** app.isPackaged */
  packaged: boolean
}

export function installKindFor(f: InstallFacts): InstallKind {
  if (!f.packaged) return 'manual'
  if (f.platform === 'linux') {
    if (typeof f.appImage === 'string' && f.appImage.trim() !== '') return 'appimage'
    if (/^\/(usr|opt)\//.test(f.execPath)) return 'deb'
    return 'manual'
  }
  if (f.platform === 'win32') return f.hasNsisUninstaller === true ? 'nsis' : 'manual'
  if (f.platform === 'darwin') {
    const b = f.macBundle ?? ''
    if (!b.endsWith('.app') || b.startsWith('/Volumes/') || f.macBundleWritable !== true) return 'manual'
    return 'mac'
  }
  return 'manual'
}

/** Why a copy cannot update itself (shown in the dialog); null for a self-install kind. */
export function manualReason(kind: InstallKind): string | null {
  if (kind === 'deb') return 'purr was installed from a package: update it with your package manager, or download the new version.'
  if (kind === 'manual') return 'This copy of purr cannot update itself (installed from an archive, a package or a read-only location): download the new version.'
  return null
}

/** The arch tokens an asset name may carry for one process.arch. */
export function archAliases(arch: string): string[] {
  if (arch === 'x64') return ['x64', 'x86_64', 'amd64']
  if (arch === 'arm64') return ['arm64', 'aarch64']
  if (arch === 'ia32') return ['ia32', 'i386', 'x86']
  return [arch]
}

function hasArchToken(name: string, arch: string): boolean {
  const lower = name.toLowerCase()
  return archAliases(arch).some((a) => new RegExp(`(^|[-_.])${a}([-_.]|$)`).test(lower))
}

function pickBy(assets: readonly ReleaseAsset[], arch: string, test: (lower: string) => boolean): ReleaseAsset | null {
  const cands = assets.filter((a) => test(a.name.toLowerCase()))
  return cands.find((a) => hasArchToken(a.name, arch)) ?? null
}

/** The asset the user downloads by hand (the Download button): Linux the
    .AppImage (the .deb when installed from it), Windows the -setup.exe,
    macOS the .dmg; always for this arch. Null: use the release page. */
export function pickDownloadAsset(assets: readonly ReleaseAsset[], platform: string, arch: string, kind: InstallKind): ReleaseAsset | null {
  if (platform === 'linux') {
    if (kind === 'deb') return pickBy(assets, arch, (n) => n.endsWith('.deb'))
    return pickBy(assets, arch, (n) => n.endsWith('.appimage'))
  }
  if (platform === 'win32') return pickBy(assets, arch, (n) => n.endsWith('-setup.exe'))
  if (platform === 'darwin') return pickBy(assets, arch, (n) => n.endsWith('.dmg'))
  return null
}

/** The asset the self-install uses: appimage the .AppImage, nsis the
    -setup.exe, mac the -mac-<arch>.zip; null for the other kinds. */
export function pickInstallAsset(assets: readonly ReleaseAsset[], arch: string, kind: InstallKind): ReleaseAsset | null {
  if (kind === 'appimage') return pickBy(assets, arch, (n) => n.endsWith('.appimage'))
  if (kind === 'nsis') return pickBy(assets, arch, (n) => n.endsWith('-setup.exe'))
  if (kind === 'mac') return pickBy(assets, arch, (n) => n.endsWith('.zip') && n.includes('-mac-'))
  return null
}

/* ---------------- SHA256SUMS.txt ---------------- */

/** Parses `sha256sum` output ('<64 hex>  <name>' or '<64 hex> *<name>').
    Returns name -> lowercase hex; malformed lines are skipped. */
export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim())
    if (!m) continue
    const name = m[2].trim().replace(/^\.\//, '')
    if (name) out.set(name, m[1].toLowerCase())
  }
  return out
}

/** The checksum decision for one downloaded asset. */
export function checksumVerdict(sums: Map<string, string> | null, assetName: string, actualHex: string): { ok: true } | { ok: false; error: string } {
  if (!sums) return { ok: false, error: `The release has no ${SHA256SUMS_NAME}; the update was not installed.` }
  const expected = sums.get(assetName)
  if (!expected) return { ok: false, error: `${SHA256SUMS_NAME} lists no checksum for ${assetName}; the update was not installed.` }
  if (expected !== actualHex.toLowerCase()) return { ok: false, error: `Checksum mismatch for ${assetName}; the download was deleted and nothing was installed.` }
  return { ok: true }
}

/* ---------------- macOS signature ---------------- */

/** The TeamIdentifier of `codesign -dv` output (it prints to stderr);
    null when missing or 'not set' (an ad-hoc signature). */
export function parseTeamId(codesignOutput: string): string | null {
  const m = /^TeamIdentifier=(.+)$/m.exec(codesignOutput)
  if (!m) return null
  const v = m[1].trim()
  if (!v || v === 'not set') return null
  return v
}

/* ---------------- the status shared with the renderer ---------------- */

export type CheckState = 'off' | 'idle' | 'checking' | 'up-to-date' | 'available' | 'error'
export type DownloadState = 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'

export interface UpdateStatus {
  enabled: boolean
  current: string
  state: CheckState
  latest: ReleaseInfo | null
  lastChecked: number | null
  /** row 74: why the last check failed (null after a good check) */
  problem: CheckProblem | null
  installKind: InstallKind
  /** why this copy cannot update itself; null when it can */
  manualReason: string | null
  download: {
    state: DownloadState
    version: string | null
    received: number
    total: number
    /** a clear error message for the dialog ('' when none) */
    error: string
  }
}

/** The version the title-bar pill offers, or null (check off, nothing
    newer, or the user skipped exactly this version). */
export function pillVersion(status: UpdateStatus | null, skipped: string | null | undefined): string | null {
  if (!status || !status.enabled || status.state !== 'available' || !status.latest) return null
  if (!isNewerRelease(status.latest.version, status.current)) return null
  if (skipped && skipped === status.latest.version) return null
  return status.latest.version
}

/** The pill's text for a status that shows it. */
export function pillLabel(status: UpdateStatus, version: string): string {
  const d = status.download
  if (d.version === version) {
    if (d.state === 'downloading') return d.total > 0 ? `Updating ${Math.floor((d.received / d.total) * 100)}%` : 'Updating'
    if (d.state === 'verifying') return 'Verifying'
    if (d.state === 'ready' || d.state === 'installing') return 'Restart to update'
  }
  return `Update v${version}`
}

/** The pill's tooltip: what the last check ran into while a newer
    version was already known (row 74), else the plain offer. */
export function pillTitle(status: UpdateStatus, version: string, now: number = Date.now()): string {
  return status.problem ? `Update available: v${version}. Last check: ${checkProblemText(status.problem, now)}` : `Update available: v${version}`
}

/** The About line: 'Up to date (v0.1.1)', 'Update available (v0.2.0)',
    'GitHub is busy, will try again in 12 min', 'No internet connection', ... */
export function aboutStatusText(status: UpdateStatus | null, now: number = Date.now()): string {
  if (!status) return ''
  if (!status.enabled || status.state === 'off') return 'Update checks are off'
  if (status.state === 'checking') return 'Checking for updates...'
  const problem = status.problem ? checkProblemText(status.problem, now) : ''
  if (status.state === 'available' && status.latest) return `Update available (v${status.latest.version})` + (problem ? `. Last check: ${problem}` : '')
  if (status.state === 'up-to-date') return `Up to date (v${status.current})`
  if (status.state === 'error') return problem || 'Could not check'
  return ''
}

/** Test-only endpoint override (PURR_TEST_UPDATE_URL): honoured ONLY with
    PURR_TEST_HIDDEN=1 and only for an http(s) URL on 127.0.0.1 / localhost.
    Hidden test mode WITHOUT the override checks nothing at all, so no test
    instance ever reaches the real api.github.com. */
export function updateEndpointFromEnv(env: Record<string, string | undefined>): { url: string | null; loopbackTest: boolean } {
  const hidden = env['PURR_TEST_HIDDEN'] === '1'
  if (!hidden) return { url: UPDATE_ENDPOINT, loopbackTest: false }
  const raw = env['PURR_TEST_UPDATE_URL']
  if (typeof raw !== 'string' || !raw) return { url: null, loopbackTest: false }
  try {
    const u = new URL(raw)
    if ((u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return { url: u.toString(), loopbackTest: true }
  } catch {
    /* refused below */
  }
  return { url: null, loopbackTest: false }
}

/** Test-only first-check delay (PURR_TEST_UPDATE_DELAY_MS, hidden mode only, 200 ms to 60 s). */
export function firstCheckDelayFromEnv(env: Record<string, string | undefined>): number {
  if (env['PURR_TEST_HIDDEN'] === '1') {
    const n = Number(env['PURR_TEST_UPDATE_DELAY_MS'])
    if (Number.isFinite(n) && n >= 200 && n <= 60_000) return Math.round(n)
  }
  return FIRST_CHECK_DELAY_MS
}
