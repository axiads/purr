/**
 * Row 67: the update service in main. It checks the latest release (10 s
 * after start, then every 24 h, or on 'Check now'), downloads the asset for
 * this platform on request, verifies its SHA-256 against the release's
 * SHA256SUMS.txt and installs it only when the user asks ('Restart to
 * update'). The renderer can only ask check / download / install / cancel
 * (and open the asset or release page in the browser); every URL, path and
 * decision stays here.
 *
 * Failures of the check are silent for the user (no toast; the About line
 * says what happened in plain words) and logged once per distinct reason.
 *
 * Row 74: when the API fails (a rate limit above all: 60 unauthenticated
 * requests per hour per IP), the check falls back to the releases/latest web
 * redirect (releaseFromLatestRedirect); after a rate limit the API is not
 * asked again before its Retry-After / x-ratelimit-reset time, and when both
 * routes fail on a rate limit one more check is scheduled for that time.
 */
import { join, basename } from 'node:path'
import { promises as fs } from 'node:fs'
import {
  CHECK_INTERVAL_MS,
  RELEASES_PAGE,
  SHA256SUMS_NAME,
  checksumVerdict,
  combineProblems,
  isAllowedDownloadUrl,
  isNewerRelease,
  manualReason,
  parseRelease,
  parseSha256Sums,
  pickDownloadAsset,
  pickInstallAsset,
  releaseFromLatestRedirect,
  webLatestUrlFor,
  type CheckProblem,
  type InstallKind,
  type ReleaseInfo,
  type UpdateStatus,
} from '../../../../shared/updateCheck'
import { UpdateNetError, downloadToFile, fetchAllowedText, fetchLatestRedirect, fetchReleaseJson, problemOf, sha256File, type FetchFn } from './net'
import { installAppImage, installMac, installNsis, type InstallOps } from './install'

export interface UpdateDeps {
  current: string
  platform: string
  arch: string
  installKind: InstallKind
  /** null: never contact anything (hidden test mode without the fake) */
  endpoint: string | null
  loopbackTest: boolean
  firstDelayMs: number
  /** <userData>/updates */
  workDir: string
  enabled: () => boolean
  push: (s: UpdateStatus) => void
  ops: InstallOps
  runningAppImage: string
  macBundle: string
  fetchFn?: FetchFn
  /** the clock (tests move it past a rate-limit reset) */
  now?: () => number
}

export class UpdateService {
  private status: UpdateStatus
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private interval: ReturnType<typeof setInterval> | null = null
  /** row 74: one check scheduled for the end of a rate limit */
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** row 74: the API is not asked before this time (epoch ms) */
  private apiRetryAt = 0
  private checkAbort: AbortController | null = null
  private dlAbort: AbortController | null = null
  private verified: { path: string; sha256: string; version: string } | null = null
  private loggedReasons = new Set<string>()
  private lastProgressPush = 0

  private readonly d: UpdateDeps

  constructor(d: UpdateDeps) {
    this.d = d
    this.status = {
      enabled: d.enabled(),
      current: d.current,
      state: d.enabled() ? 'idle' : 'off',
      latest: null,
      lastChecked: null,
      problem: null,
      installKind: d.installKind,
      manualReason: manualReason(d.installKind),
      download: { state: 'idle', version: null, received: 0, total: 0, error: '' },
    }
  }

  getStatus(): UpdateStatus {
    return structuredClone(this.status)
  }

  private emit(): void {
    this.d.push(this.getStatus())
  }

  private logOnce(reason: string): void {
    if (this.loggedReasons.has(reason)) return
    this.loggedReasons.add(reason)
    this.d.ops.log(`update: ${reason}`)
  }

  /** Starts the schedule (first check after the delay, then every 24 h). */
  start(): void {
    this.setEnabled(this.d.enabled(), true)
  }

  /** The setting changed: off stops every request at once. */
  setEnabled(on: boolean, initial = false): void {
    const was = this.status.enabled
    this.status.enabled = on
    if (!on) {
      this.stopTimers()
      this.checkAbort?.abort()
      this.checkAbort = null
      if (this.dlAbort) {
        this.dlAbort.abort()
        this.dlAbort = null
        this.status.download = { state: 'idle', version: null, received: 0, total: 0, error: '' }
      }
      this.status.state = 'off'
      if (was || initial) this.emit()
      return
    }
    if (was && !initial) return
    if (this.status.state === 'off') this.status.state = this.status.latest ? (isNewerRelease(this.status.latest.version, this.d.current) ? 'available' : 'up-to-date') : 'idle'
    this.stopTimers()
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null
      void this.checkNow()
      this.interval = setInterval(() => { void this.checkNow() }, CHECK_INTERVAL_MS)
    }, this.d.firstDelayMs)
    if (!initial) this.emit()
  }

  private stopTimers(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer)
    if (this.interval) clearInterval(this.interval)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.firstTimer = null
    this.interval = null
    this.retryTimer = null
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now()
  }

  /** Row 74: the fallback route (the releases/latest web redirect). */
  private async checkViaWeb(endpoint: string, signal: AbortSignal): Promise<ReleaseInfo> {
    const url = webLatestUrlFor(endpoint, this.d.loopbackTest)
    const location = await fetchLatestRedirect(url, { fetchFn: this.d.fetchFn, signal, loopbackTest: this.d.loopbackTest })
    const rel = releaseFromLatestRedirect(location, url, this.d.platform, this.d.arch, this.d.loopbackTest)
    if (!rel) throw new UpdateNetError('The release page pointed to an unexpected address')
    return rel
  }

  stop(): void {
    this.stopTimers()
    this.checkAbort?.abort()
    this.dlAbort?.abort()
  }

  /** One check. Does nothing (and sends nothing) while the setting is off. */
  async checkNow(): Promise<UpdateStatus> {
    if (!this.status.enabled || !this.d.enabled()) {
      this.status.enabled = false
      this.status.state = 'off'
      return this.getStatus()
    }
    if (this.d.endpoint === null) return this.getStatus()
    if (this.checkAbort) return this.getStatus()
    const ac = new AbortController()
    this.checkAbort = ac
    this.status.state = 'checking'
    this.emit()
    const endpoint = this.d.endpoint
    try {
      let rel: ReleaseInfo | null = null
      let apiProblem: CheckProblem | null = null
      let webProblem: CheckProblem | null = null
      if (this.now() >= this.apiRetryAt) {
        try {
          const json = await fetchReleaseJson(endpoint, { fetchFn: this.d.fetchFn, signal: ac.signal })
          rel = parseRelease(json)
          if (!rel) apiProblem = { kind: 'failed', reason: 'the latest release is not a vX.Y.Z release', retryAt: null }
        } catch (e) {
          if (ac.signal.aborted) return this.getStatus()
          apiProblem = problemOf(e)
          if (apiProblem.kind === 'rate-limited' && apiProblem.retryAt !== null) this.apiRetryAt = apiProblem.retryAt
        }
        if (apiProblem) this.logOnce(`API check failed: ${apiProblem.kind} (${apiProblem.reason}); trying the release page`)
      } else {
        apiProblem = { kind: 'rate-limited', reason: 'rate limit (waiting for the reset)', retryAt: this.apiRetryAt }
      }
      if (ac.signal.aborted) return this.getStatus()
      if (!rel) {
        try {
          rel = await this.checkViaWeb(endpoint, ac.signal)
        } catch (e) {
          if (ac.signal.aborted) return this.getStatus()
          webProblem = problemOf(e)
        }
      }
      if (ac.signal.aborted || !this.status.enabled) return this.getStatus()
      this.status.lastChecked = this.now()
      if (rel) {
        this.status.latest = rel
        this.status.state = isNewerRelease(rel.version, this.d.current) ? 'available' : 'up-to-date'
        this.status.problem = null
      } else {
        const problem = combineProblems(apiProblem, webProblem) as CheckProblem
        this.status.problem = problem
        // a newer version already known stays offered (the pill stays); else the check failed
        this.status.state = this.latestNewer() ? 'available' : 'error'
        this.logOnce(`check failed: ${problem.kind} (${problem.reason})`)
        if (problem.kind === 'rate-limited' && problem.retryAt !== null) this.scheduleRetry(problem.retryAt)
      }
    } finally {
      if (this.checkAbort === ac) this.checkAbort = null
    }
    if (this.status.enabled) this.emit()
    return this.getStatus()
  }

  /** Row 74: one more check when the rate limit ends (the 24 h schedule goes on). */
  private scheduleRetry(at: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    const ms = Math.min(Math.max(at - this.now() + 1000, 1000), CHECK_INTERVAL_MS)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.checkNow()
    }, ms)
  }

  private latestNewer(): ReleaseInfo | null {
    const l = this.status.latest
    return l && isNewerRelease(l.version, this.d.current) ? l : null
  }

  private setDownloadError(version: string | null, error: string): void {
    this.status.download = { state: 'error', version, received: 0, total: 0, error }
    this.d.ops.log(`update: ${error}`)
    this.emit()
  }

  /** Downloads and verifies the install asset of the newer release. */
  async download(): Promise<UpdateStatus> {
    const rel = this.latestNewer()
    if (!this.status.enabled || !rel) return this.getStatus()
    // row 85 (F22): never while an install of the verified file runs
    if (this.dlAbort || this.status.download.state === 'verifying' || this.status.download.state === 'installing') return this.getStatus()
    if (this.status.download.state === 'ready' && this.verified?.version === rel.version) return this.getStatus()
    const kind = this.d.installKind
    const asset = pickInstallAsset(rel.assets, this.d.arch, kind)
    if (!asset) {
      this.setDownloadError(rel.version, manualReason(kind) ?? 'The release has no installer for this system; use Download instead.')
      return this.getStatus()
    }
    const sumsAsset = rel.assets.find((a) => a.name === SHA256SUMS_NAME)
    if (!sumsAsset) {
      this.setDownloadError(rel.version, `The release has no ${SHA256SUMS_NAME}; the update was not downloaded.`)
      return this.getStatus()
    }
    const loop = this.d.loopbackTest
    if (!isAllowedDownloadUrl(asset.url, loop) || !isAllowedDownloadUrl(sumsAsset.url, loop)) {
      this.setDownloadError(rel.version, 'The download address is outside the allowed GitHub hosts; nothing was downloaded.')
      return this.getStatus()
    }
    const ac = new AbortController()
    this.dlAbort = ac
    this.verified = null
    this.status.download = { state: 'downloading', version: rel.version, received: 0, total: asset.size, error: '' }
    this.emit()
    const dest = join(this.d.workDir, basename(asset.name).replace(/[^A-Za-z0-9._-]/g, '_'))
    try {
      await fs.mkdir(this.d.workDir, { recursive: true })
      this.d.ops.log(`update: fetching ${SHA256SUMS_NAME}`)
      const sums = parseSha256Sums(await fetchAllowedText(sumsAsset.url, { fetchFn: this.d.fetchFn, signal: ac.signal, loopbackTest: loop }))
      this.d.ops.log(`update: downloading ${asset.name}`)
      const got = await downloadToFile(asset.url, dest, {
        fetchFn: this.d.fetchFn,
        signal: ac.signal,
        loopbackTest: loop,
        expectedSize: asset.size,
        onProgress: (received, total) => {
          this.status.download.received = received
          this.status.download.total = total
          const now = Date.now()
          if (now - this.lastProgressPush > 150) {
            this.lastProgressPush = now
            this.emit()
          }
        },
      })
      this.status.download.state = 'verifying'
      this.emit()
      const verdict = checksumVerdict(sums, asset.name, got.sha256)
      if (!verdict.ok) {
        await fs.rm(dest, { force: true })
        this.setDownloadError(rel.version, verdict.error)
        return this.getStatus()
      }
      this.verified = { path: dest, sha256: got.sha256, version: rel.version }
      this.status.download = { state: 'ready', version: rel.version, received: got.bytes, total: got.bytes, error: '' }
      this.d.ops.log(`update: ${asset.name} verified (sha256 ${got.sha256.slice(0, 12)}...)`)
      this.emit()
    } catch (e) {
      await fs.rm(dest, { force: true }).catch(() => undefined)
      if (ac.signal.aborted) {
        this.status.download = { state: 'idle', version: null, received: 0, total: 0, error: '' }
        this.d.ops.log('update: download cancelled')
        this.emit()
      } else {
        this.setDownloadError(rel.version, `The download failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    } finally {
      if (this.dlAbort === ac) this.dlAbort = null
    }
    return this.getStatus()
  }

  /** Cancels a download in flight (the partial file is removed). */
  cancel(): UpdateStatus {
    this.dlAbort?.abort()
    return this.getStatus()
  }

  /** Installs the verified file; the app relaunches and quits. */
  async install(): Promise<UpdateStatus> {
    const rel = this.latestNewer()
    const v = this.verified
    if (!rel || !v || v.version !== rel.version || this.status.download.state !== 'ready') {
      this.setDownloadError(rel?.version ?? null, 'There is no verified update to install.')
      return this.getStatus()
    }
    if (!isNewerRelease(v.version, this.d.current)) {
      this.setDownloadError(v.version, 'That version is not newer than this one; nothing was installed.')
      return this.getStatus()
    }
    // the file must still be the one that was verified
    let now = ''
    try { now = await sha256File(v.path) } catch { /* missing: refused below */ }
    if (now !== v.sha256) {
      this.verified = null
      this.setDownloadError(v.version, 'The downloaded file changed after it was verified; nothing was installed.')
      return this.getStatus()
    }
    this.status.download.state = 'installing'
    this.emit()
    try {
      if (this.d.installKind === 'appimage') await installAppImage(v.path, this.d.runningAppImage, this.d.ops)
      else if (this.d.installKind === 'nsis') await installNsis(v.path, this.d.ops)
      else if (this.d.installKind === 'mac') await installMac(v.path, this.d.macBundle, this.d.workDir, this.d.ops)
      else throw new Error(manualReason(this.d.installKind) ?? 'This copy cannot update itself')
    } catch (e) {
      this.setDownloadError(v.version, e instanceof Error ? e.message : String(e))
    }
    return this.getStatus()
  }

  /** The URL the Download / Release page buttons open (allow-listed). */
  externalUrl(which: 'download' | 'release'): string {
    const rel = this.status.latest
    const page = rel && isAllowedDownloadUrl(rel.htmlUrl, this.d.loopbackTest) ? rel.htmlUrl : RELEASES_PAGE
    if (which === 'release' || !rel) return page
    const a = pickDownloadAsset(rel.assets, this.d.platform, this.d.arch, this.d.installKind)
    return a && isAllowedDownloadUrl(a.url, this.d.loopbackTest) ? a.url : page
  }
}
