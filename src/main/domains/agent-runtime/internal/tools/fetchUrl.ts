/* Refactor C2: fetch_url (the one tool that may leave the machine), moved verbatim from tools.ts. */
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
  try {
    let current = target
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
