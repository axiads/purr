/**
 * Row 67: the network half of the update check, global fetch only (zero
 * dependencies). Every request carries the plain User-Agent and nothing
 * else about the user (no cookies: Node's fetch keeps none).
 */
import { createHash } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import { renameRetry } from '../../../lib/fsRetry'
import {
  CHECK_TIMEOUT_MS,
  MAX_ASSET_BYTES,
  UPDATE_USER_AGENT,
  isAllowedDownloadUrl,
  nextRedirect,
  rateLimitRetryAt,
  type CheckProblem,
} from '../../../../shared/updateCheck'

export type FetchFn = typeof fetch

/** An error whose message is safe to show the user. */
export class UpdateNetError extends Error {
  readonly status: number | null
  /** row 74: set when the answer was a GitHub rate limit (epoch ms of the next try) */
  readonly retryAt: number | null
  constructor(message: string, status: number | null = null, retryAt: number | null = null) {
    super(message)
    this.status = status
    this.retryAt = retryAt
  }
}

/** The error codes of a request that never reached a server. */
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'])

function causeCode(e: unknown): string {
  for (let cur: unknown = e, i = 0; cur && typeof cur === 'object' && i < 4; i++) {
    const code = (cur as { code?: unknown }).code
    if (typeof code === 'string') return code
    cur = (cur as { cause?: unknown }).cause
  }
  return ''
}

/** Row 74: what a failed request means for the user. */
export function problemOf(e: unknown): CheckProblem {
  if (e instanceof UpdateNetError) {
    if (e.retryAt !== null) return { kind: 'rate-limited', reason: e.message, retryAt: e.retryAt }
    if (e.status !== null) return { kind: 'failed', reason: `GitHub answered ${e.status}`, retryAt: null }
    return { kind: 'failed', reason: e.message.slice(0, 120), retryAt: null }
  }
  const name = e instanceof Error ? e.name : ''
  if (name === 'TimeoutError') return { kind: 'timeout', reason: 'timeout', retryAt: null }
  const code = causeCode(e)
  if (OFFLINE_CODES.has(code)) return { kind: 'offline', reason: code, retryAt: null }
  const msg = e instanceof Error ? e.message : String(e)
  return { kind: 'failed', reason: (code ? `${msg} (${code})` : msg).slice(0, 120), retryAt: null }
}

/** A signal that fires on the caller's abort or after `ms`. */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, t]) : t
}

/** GET the latest-release JSON (15 s timeout). A non-2xx answer (404 while
    the repository is private, 403 rate limit) throws UpdateNetError. */
export async function fetchReleaseJson(url: string, opts: { fetchFn?: FetchFn; signal?: AbortSignal } = {}): Promise<unknown> {
  const f = opts.fetchFn ?? fetch
  const res = await f(url, {
    method: 'GET',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': UPDATE_USER_AGENT },
    redirect: 'error',
    signal: withTimeout(opts.signal, CHECK_TIMEOUT_MS),
  })
  if (!res.ok) {
    try { await res.body?.cancel() } catch { /* drained */ }
    throw new UpdateNetError(`The releases endpoint answered ${res.status}`, res.status, rateLimitRetryAt(res.status, res.headers, Date.now()))
  }
  return res.json()
}

/** Row 74, the fallback route: GET the releases/latest web page WITHOUT
    following the redirect and answer its Location header (GitHub answers
    302 to /releases/tag/vX.Y.Z). `url` must be inside the download
    allow-list; a non-redirect answer throws UpdateNetError (a rate limit
    carries its retry time). */
export async function fetchLatestRedirect(url: string, opts: { fetchFn?: FetchFn; signal?: AbortSignal; loopbackTest?: boolean } = {}): Promise<string | null> {
  const f = opts.fetchFn ?? fetch
  if (!isAllowedDownloadUrl(url, opts.loopbackTest === true)) throw new UpdateNetError('Release page address outside the allow-list')
  const res = await f(url, {
    method: 'GET',
    headers: { 'User-Agent': UPDATE_USER_AGENT },
    redirect: 'manual',
    signal: withTimeout(opts.signal, CHECK_TIMEOUT_MS),
  })
  try { await res.body?.cancel() } catch { /* drained */ }
  if (res.status >= 300 && res.status < 400) return res.headers.get('location')
  if (!res.ok) throw new UpdateNetError(`The release page answered ${res.status}`, res.status, rateLimitRetryAt(res.status, res.headers, Date.now()))
  throw new UpdateNetError('GitHub did not point to a release')
}

/** GET `url`, following redirects by hand: every hop must stay inside the
    download allow-list (nextRedirect). Answers the final 2xx response. */
export async function fetchAllowed(url: string, opts: { fetchFn?: FetchFn; signal?: AbortSignal; loopbackTest?: boolean; timeoutMs?: number } = {}): Promise<Response> {
  const f = opts.fetchFn ?? fetch
  const loop = opts.loopbackTest === true
  if (!isAllowedDownloadUrl(url, loop)) throw new UpdateNetError('Download address outside the allow-list')
  let current = url
  for (let hops = 0; ; hops++) {
    const res = await f(current, {
      method: 'GET',
      headers: { 'User-Agent': UPDATE_USER_AGENT, Accept: 'application/octet-stream' },
      redirect: 'manual',
      signal: opts.timeoutMs ? withTimeout(opts.signal, opts.timeoutMs) : opts.signal,
    })
    if (res.status >= 300 && res.status < 400) {
      const next = nextRedirect(current, res.headers.get('location'), hops, loop)
      try { await res.body?.cancel() } catch { /* drained */ }
      if ('error' in next) throw new UpdateNetError(next.error)
      current = next.url
      continue
    }
    if (!res.ok) throw new UpdateNetError(`The download answered ${res.status}`, res.status)
    return res
  }
}

/** Fetches a small text file (the checksum list) through the allow-list. */
export async function fetchAllowedText(url: string, opts: { fetchFn?: FetchFn; signal?: AbortSignal; loopbackTest?: boolean } = {}): Promise<string> {
  const res = await fetchAllowed(url, { ...opts, timeoutMs: CHECK_TIMEOUT_MS })
  const text = await res.text()
  if (text.length > 256 * 1024) throw new UpdateNetError('The checksum file is too large')
  return text
}

/** Streams `url` into `dest` (written as dest + '.part', renamed at the
    end), hashing on the way. Cancel through `signal`: the partial file is
    removed. */
export async function downloadToFile(
  url: string,
  dest: string,
  opts: { fetchFn?: FetchFn; signal?: AbortSignal; loopbackTest?: boolean; onProgress?: (received: number, total: number) => void; expectedSize?: number } = {},
): Promise<{ sha256: string; bytes: number }> {
  const part = dest + '.part'
  const res = await fetchAllowed(url, opts)
  const lenHeader = Number(res.headers.get('content-length'))
  const total = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : (opts.expectedSize ?? 0)
  if (total > MAX_ASSET_BYTES) throw new UpdateNetError('The download is too large')
  if (!res.body) throw new UpdateNetError('The download has no body')
  const hash = createHash('sha256')
  const out = createWriteStream(part, { mode: 0o600 })
  // row 85 (F03): a disk error (ENOSPC, EIO, a lock) is recorded here, never
  // an uncaught 'error' in the main process, and it ends a drain wait
  let streamError: Error | null = null
  let onStreamError: (e: Error) => void = () => undefined
  out.on('error', (e) => {
    streamError = e
    onStreamError(e)
  })
  const drained = (): Promise<void> => new Promise<void>((resolve, reject) => {
    if (streamError) { reject(streamError); return }
    onStreamError = reject
    out.once('drain', () => { onStreamError = () => undefined; resolve() })
  })
  let received = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      if (streamError) throw streamError
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > MAX_ASSET_BYTES) throw new UpdateNetError('The download is too large')
      hash.update(value)
      if (!out.write(value)) await drained()
      opts.onProgress?.(received, total)
    }
    if (streamError) throw streamError
    await new Promise<void>((resolve, reject) => {
      onStreamError = reject
      out.end((e?: Error | null) => (e ? reject(e) : resolve()))
    })
    // row 79 (O4): an antivirus scanning the fresh download holds it for a moment
    await renameRetry(part, dest)
  } catch (e) {
    out.destroy()
    await reader.cancel().catch(() => undefined)
    await fs.rm(part, { force: true }).catch(() => undefined)
    throw e
  }
  return { sha256: hash.digest('hex'), bytes: received }
}

/** The SHA-256 of a file on disk (hex). */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  const fh = await fs.open(path, 'r')
  try {
    const buf = Buffer.alloc(1024 * 1024)
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    await fh.close()
  }
  return hash.digest('hex')
}
