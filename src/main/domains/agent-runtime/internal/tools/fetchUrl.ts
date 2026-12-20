/* Refactor C2: fetch_url (the one tool that may leave the machine), moved verbatim from tools.ts. */
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { TRUNCATION_MARKER } from '../../../../../shared/truncate'
import { type ContainmentContext } from '../../../safety/index'
import { FETCH_URL_MAX_BYTES, FETCH_URL_MAX_REDIRECTS, FETCH_URL_TIMEOUT_MS, type ToolResult } from './common'

/* ---------------- row 06: fetch_url ---------------- */
/* The ONE tool that may leave the machine, and only to the URL it was given
    (plan 2.2/2.3). Global fetch (Node built-in), no cookies or credentials
    attached (Node's fetch has no cookie jar and no Authorization header is
    set). Decis de Claude, checked before launch:
    (a) ONE AbortController is the single deadline for the WHOLE call - every
        redirect hop and the body read share it - so the call always stays
        under the loop's 30 s CALL_TIMEOUT_MS, and a timeout is an error
        observation, never a throw;
    (b) redirects use redirect: 'manual' and are followed BY HAND, at most
        FETCH_URL_MAX_REDIRECTS hops, each hop http(s) only; a relative
        Location resolves against the current URL and a 3xx without Location
        is an error observation;
    (c) the body is read as a STREAM and cut at FETCH_URL_MAX_BYTES BYTES;
        decoding happens ONCE after the cut (non-fatal UTF-8, a character
        split by the cut becomes U+FFFD) and the shared TRUNCATION_MARKER is
        appended only when the body was cut.
    Pure string helper cleanHtmlToText below is exported for the unit tests
    in scripts/test-fetch-url.mjs. */

/**
 * Row 06 (plan 2.2): HTML -> plain text for the model. Strips the
 * script/style/noscript/svg blocks WITH their content, turns br/p/li/tr into
 * newlines, strips every remaining tag, decodes the five basic entities
 * (&amp; &lt; &gt; &quot; &#39;, &amp; LAST so "&amp;lt;" decodes once) and
 * collapses blank runs: a run of two or more blank lines becomes one blank
 * line, leading/trailing whitespace is trimmed. Pure: no I/O.
 */
export function cleanHtmlToText(html: string): string {
  let s = html.replace(/\r\n?/g, '\n')
  // HTML comments go whole first: a '>' inside one would otherwise end the
  // generic tag strip early and leak the comment's tail into the text
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
  // the four content blocks go WITH their content
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
  s = s.replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
  s = s.replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, ' ')
  s = s.replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ')
  // block-level tags become newlines
  s = s.replace(/<br\s*\/?\s*>/gi, '\n')
  s = s.replace(/<\/?p\b[^>]*>/gi, '\n')
  s = s.replace(/<\/?li\b[^>]*>/gi, '\n')
  s = s.replace(/<\/?tr\b[^>]*>/gi, '\n')
  // every remaining tag goes
  s = s.replace(/<[^>]*>/g, '')
  // the five basic entities; &amp; is decoded LAST so "&amp;lt;" becomes
  // "&lt;" (one decode), never "<"
  s = s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
  // collapse blank runs: drop spaces/tabs around newlines, then a run of
  // three or more newlines (two or more blank lines) becomes one blank line
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

/* ---------------- row 85 (F01): where a redirect may lead ---------------- */
/* A public page must not be able to bounce fetch_url into this machine or
   its network (SSRF): every hop, the first URL included, is classified by
   its host. 'link-local' (169.254/16, fe80::/10 and the cloud metadata
   addresses) is never reached; 'local' (loopback, private LAN ranges,
   CGNAT, localhost, *.local) is reached only when the call STARTED at a
   local address (a dev server the user named), never through a redirect
   from a public or unresolvable one. A host name is resolved (every
   address counts) so a public name pointing at 127.0.0.1 is local too. */

export type FetchHostClass = 'public' | 'local' | 'link-local' | 'unresolved'

const LINK_LOCAL_NETS = new BlockList()
LINK_LOCAL_NETS.addSubnet('169.254.0.0', 16, 'ipv4')
LINK_LOCAL_NETS.addSubnet('fe80::', 10, 'ipv6')
// cloud metadata endpoints outside 169.254/16 (AWS IPv6, Alibaba)
LINK_LOCAL_NETS.addAddress('fd00:ec2::254', 'ipv6')
LINK_LOCAL_NETS.addAddress('100.100.100.200', 'ipv4')

const LOCAL_NETS = new BlockList()
/* the private ranges as [first octet, second octet, prefix]: unspecified,
   RFC 1918, CGNAT, loopback, IETF, benchmarking, multicast, reserved */
for (const [a, b, bits] of [
  [0, 0, 8], [10, 0, 8], [100, 64, 10], [127, 0, 8], [172, 16, 12],
  [192, 0, 24], [192, 168, 16], [198, 18, 15], [224, 0, 4], [240, 0, 4],
] as const) LOCAL_NETS.addSubnet(`${a}.${b}.0.0`, bits, 'ipv4')
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['ff00::', 8]] as const) LOCAL_NETS.addSubnet(net, bits, 'ipv6')

const METADATA_NAMES = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'instance-data.ec2.internal'])

/** The class of one IP address literal (IPv4-mapped IPv6 counts as its IPv4). */
function classifyIp(ip: string): FetchHostClass {
  const family = isIP(ip) === 6 ? 'ipv6' : 'ipv4'
  if (LINK_LOCAL_NETS.check(ip, family)) return 'link-local'
  if (LOCAL_NETS.check(ip, family)) return 'local'
  return 'public'
}

export type HostLookup = (hostname: string) => Promise<string[]>

const defaultLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address)

/** Row 85 (F01): the class of a URL host name. Literal IPs and the known
    local names are decided without DNS; any other name is resolved and the
    worst of its addresses wins; a name that does not resolve is
    'unresolved'. Exported for the unit gate (lookup injectable). */
export async function classifyFetchHost(hostname: string, lookup: HostLookup = defaultLookup): Promise<FetchHostClass> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (isIP(host) !== 0) return classifyIp(host)
  if (METADATA_NAMES.has(host)) return 'link-local'
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return 'local'
  let addrs: string[]
  try {
    addrs = await lookup(host)
  } catch {
    return 'unresolved'
  }
  if (addrs.length === 0) return 'unresolved'
  const classes = addrs.map((a) => (isIP(a) !== 0 ? classifyIp(a) : 'unresolved'))
  if (classes.includes('link-local')) return 'link-local'
  if (classes.includes('local')) return 'local'
  if (classes.includes('unresolved')) return 'unresolved'
  return 'public'
}

/** Test seam of fetchUrlTool: the host classifier (default: classifyFetchHost). */
export interface FetchUrlOptions {
  classify?: (url: URL) => Promise<FetchHostClass>
}

/** Rejects when the signal aborts first (a DNS lookup cannot be cancelled). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

/**
 * The fetch_url tool body. timeoutMs is a parameter only so the unit tests
 * can exercise the timeout path in milliseconds; the loop always runs with
 * the default FETCH_URL_TIMEOUT_MS (15 s, one deadline for the whole call).
 * Every failure path throws, and executeTool turns the throw into the error
 * observation - the tool itself never throws at the loop.
 */
export async function fetchUrlTool(
  ctx: ContainmentContext,
  args: Record<string, unknown>,
  timeoutMs: number = FETCH_URL_TIMEOUT_MS,
  opts: FetchUrlOptions = {},
): Promise<ToolResult> {
  // the Settings gate (row 06): refused BEFORE anything touches the network
  if (ctx.fetchUrls === false) throw new Error('fetch_url is disabled in Settings')
  const raw = typeof args['url'] === 'string' ? args['url'].trim() : ''
  if (!raw) throw new Error('Missing or invalid argument "url"')
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    throw new Error(`fetch_url: invalid URL "${raw.slice(0, 120)}"`)
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`fetch_url only supports http and https URLs, got "${target.protocol}"`)
  }
  // decision (a): one AbortController = one deadline for every hop AND the
  // body read; the 15 s keeps the whole call under the loop's 30 s race
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  const classify = opts.classify ?? ((u: URL) => classifyFetchHost(u.hostname))
  try {
    let current = target
    // row 85 (F01): the first URL may be local (the user named it), never
    // link-local / cloud metadata
    const startClass = await raceAbort(classify(target), ctrl.signal)
    if (startClass === 'link-local') {
      throw new Error(`fetch_url does not reach link-local or cloud metadata addresses (${target.hostname})`)
    }
    if (startClass === 'unresolved') {
      throw new Error(`fetch_url: the host does not resolve (${target.hostname})`)
    }
    // decision (b): manual redirects, followed by hand, at most 3 hops
    let res = await fetch(current, { redirect: 'manual', signal: ctrl.signal })
    let hops = 0
    while (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      // free the socket before the next hop
      await res.body?.cancel().catch(() => undefined)
      if (!location) {
        throw new Error(`fetch_url: the ${res.status} redirect from ${current.href} has no Location header`)
      }
      let next: URL
      try {
        // a relative Location resolves against the current URL
        next = new URL(location, current)
      } catch {
        throw new Error(`fetch_url: invalid redirect Location "${location.slice(0, 120)}" from ${current.href}`)
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error(`fetch_url: the redirect from ${current.href} points to a non-http(s) URL (${next.protocol})`)
      }
      if (hops >= FETCH_URL_MAX_REDIRECTS) {
        throw new Error(`fetch_url: more than ${FETCH_URL_MAX_REDIRECTS} redirects starting at ${target.href}`)
      }
      // row 85 (F01): every hop is checked against the same rules as the
      // first URL, and a hop into a local address needs a local start
      const hopClass = await raceAbort(classify(next), ctrl.signal)
      if (hopClass === 'link-local') {
        throw new Error(`fetch_url: the redirect from ${current.href} points to a link-local or cloud metadata address (${next.hostname}); not followed`)
      }
      if (hopClass === 'local' && startClass !== 'local') {
        throw new Error(`fetch_url: the redirect from ${current.href} points to a local or private network address (${next.hostname}); not followed`)
      }
      if (hopClass === 'unresolved') {
        throw new Error(`fetch_url: the redirect from ${current.href} points to a host that does not resolve (${next.hostname}); not followed`)
      }
      hops += 1
      current = next
      res = await fetch(current, { redirect: 'manual', signal: ctrl.signal })
    }
    // non-2xx: an error observation naming the status, never a throw at the loop
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`fetch_url: HTTP ${res.status} from ${current.href}`)
    }
    // decision (c): stream read, cut at the byte cap, decode ONCE after the cut
    const chunks: Uint8Array[] = []
    let total = 0
    let cut = false
    const reader = res.body?.getReader()
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const room = FETCH_URL_MAX_BYTES - total
        if (value.length >= room) {
          if (room > 0) chunks.push(value.subarray(0, room))
          total = FETCH_URL_MAX_BYTES
          cut = true
          await reader.cancel().catch(() => undefined)
          break
        }
        chunks.push(value)
        total += value.length
      }
    }
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    // non-fatal UTF-8: bytes cut mid-character decode to U+FFFD, never throw
    let text = new TextDecoder('utf-8').decode(buf)
    const contentType = res.headers.get('content-type') ?? ''
    if (/text\/html/i.test(contentType)) text = cleanHtmlToText(text)
    // the marker is appended AFTER the cleaning so it always survives
    if (cut) text += TRUNCATION_MARKER
    // observation = final URL + content type + text (plan 2.2)
    return { ok: true, observation: `Fetched ${current.href} (${contentType || 'unknown content type'}):\n${text}` }
  } catch (err) {
    if (timedOut || ctrl.signal.aborted) {
      throw new Error(`fetch_url timed out after ${timeoutMs / 1000}s`)
    }
    // a transport failure (DNS, refused connection, TLS) names the URL and
    // the reason; every other error already carries its own message
    if (err instanceof TypeError) {
      // undici's "fetch failed" carries the real reason (ECONNREFUSED,
      // ENOTFOUND, a TLS error) in err.cause: name it so the model can tell
      // a dead host from a typo
      const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause
      const detail = typeof cause?.code === 'string'
        ? cause.code
        : typeof cause?.message === 'string' ? cause.message : ''
      throw new Error(`fetch_url could not reach the URL: ${err.message}${detail ? ` (${detail})` : ''}`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
