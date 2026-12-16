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
 */

/** The one endpoint the update check contacts (when the setting is on). */
export const UPDATE_ENDPOINT = 'https://api.github.com/repos/axiads/purr/releases/latest'
/** The release page used when no asset matches. */
export const RELEASES_PAGE = 'https://github.com/axiads/purr/releases/latest'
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

/** The About line: 'Up to date (v0.1.1)', 'Update available (v0.2.0)', 'Could not check', ... */
export function aboutStatusText(status: UpdateStatus | null): string {
  if (!status) return ''
  if (!status.enabled || status.state === 'off') return 'Update checks are off'
  if (status.state === 'checking') return 'Checking for updates...'
  if (status.state === 'available' && status.latest) return `Update available (v${status.latest.version})`
  if (status.state === 'up-to-date') return `Up to date (v${status.current})`
  if (status.state === 'error') return 'Could not check'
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
