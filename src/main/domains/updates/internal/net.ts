/**
 * Row 67: the network half of the update check, global fetch only (zero
 * dependencies). Every request carries the plain User-Agent and nothing
 * else about the user (no cookies: Node's fetch keeps none).
 */
import { createHash } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import { CHECK_TIMEOUT_MS, MAX_ASSET_BYTES, UPDATE_USER_AGENT, isAllowedDownloadUrl, nextRedirect } from '../../../../shared/updateCheck'

export type FetchFn = typeof fetch

/** An error whose message is safe to show the user. */
export class UpdateNetError extends Error {
  readonly status: number | null
  constructor(message: string, status: number | null = null) {
    super(message)
    this.status = status
  }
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
  if (!res.ok) throw new UpdateNetError(`The releases endpoint answered ${res.status}`, res.status)
  return res.json()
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
  let received = 0
  try {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > MAX_ASSET_BYTES) throw new UpdateNetError('The download is too large')
      hash.update(value)
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()))
      opts.onProgress?.(received, total)
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
    await fs.rename(part, dest)
  } catch (e) {
    out.destroy()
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
