/* ============================================================
   web_search (row 11, continuity design §5 + §5.3): the
   read-only search tool. Next to fetch_url it is the ONE tool
   that may leave the machine, and only to a fixed destination:
   DuckDuckGo HTML Lite when Settings.searchEndpoint is empty,
   the user's SearXNG-compatible JSON endpoint otherwise.
   Global fetch (Node built-in), no cookies and no credentials
   (credentials: 'omit'), redirect: 'manual' (a 3xx is an error
   observation), one AbortController deadline (15 s), the body
   read as a STREAM and cut at 256 KB (a cut prefix is parsed,
   never an error), the observation cut at 8 KB.
   §5.3.1: the result never throws - every failure, the disabled
   gate and a missing query included, is a 'TOOL ERROR: ...'
   observation; executeTool returns it as it is.
   ============================================================ */
import { TRUNCATION_MARKER } from '../../../../shared/truncate'

export const WEB_SEARCH_TIMEOUT_MS = 15_000
export const WEB_SEARCH_MAX_RESULTS = 5
export const WEB_SEARCH_MAX_RESPONSE_BYTES = 256 * 1024
export const WEB_SEARCH_MAX_OBSERVATION_BYTES = 8 * 1024
export const WEB_SEARCH_QUERY_MAX = 200
export const DDG_LITE_URL = 'https://lite.duckduckgo.com/lite/'

/** The display cut of §5.3.3: the run card shows the query cut to 80 chars. */
const QUERY_PREVIEW_MAX = 80

export interface SearchResult { title: string; url: string; snippet: string }

export interface WebSearchOptions {
  /** Settings.fetchUrls !== false; false refuses with NO request made */
  enabled: boolean
  /** Settings.searchEndpoint; '' means DuckDuckGo HTML Lite */
  endpoint: string
  /** test seam only: the loop always runs with WEB_SEARCH_TIMEOUT_MS */
  timeoutMs?: number
}

export interface WebSearchResult {
  ok: boolean
  observation: string
  error?: string
}

/** §5.3.1: every ok: false observation starts with 'TOOL ERROR: ', like
    every other tool failure (fail() in tools.ts builds the same shape). */
function errObservation(msg: string): WebSearchResult {
  return { ok: false, observation: `TOOL ERROR: ${msg}`, error: msg }
}

/** The query as it is sent: trimmed, cut to WEB_SEARCH_QUERY_MAX. Shared
    by webSearch and by the loop's step detail (§5.3.3), so the card shows
    exactly what left the machine. */
function sentQuery(args: Record<string, unknown>): string {
  const q = typeof args['query'] === 'string' ? (args['query'] as string).trim() : ''
  return q.slice(0, WEB_SEARCH_QUERY_MAX)
}

/** §5.3.3: the query shown in the run card's step detail: the query as
    sent (after the 200-char cut), displayed cut to 80 chars with '...'. */
export function searchQueryPreview(args: Record<string, unknown>): string {
  const q = sentQuery(args)
  return q.length > QUERY_PREVIEW_MAX ? q.slice(0, QUERY_PREVIEW_MAX) + '...' : q
}

/** §5.3.3: the loop's step_end detail for a web_search call: the query as
    sent, in quotes. The loop appends the usual thought/compaction notes to
    it; every other tool keeps its '<tool> done' detail. */
export function webSearchStepDetail(args: Record<string, unknown>): string {
  return `web_search: "${searchQueryPreview(args)}"`
}

/** §5.3.1: a non-number means 5; a number is truncated to an integer and
    clamped to 1..5. */
function sentMaxResults(args: Record<string, unknown>): number {
  const raw = args['maxResults']
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return WEB_SEARCH_MAX_RESULTS
  return Math.min(WEB_SEARCH_MAX_RESULTS, Math.max(1, Math.trunc(raw)))
}

/**
 * Row 11 (§5.1): a fragment -> plain text for the model. Tags stripped,
 * entities decoded (&amp; &lt; &gt; &quot; &#39; &nbsp; and the numeric
 * &#NN; / &#xNN; forms), whitespace collapsed to single spaces. This is
 * the FRAGMENT cleaner (titles and snippets are one line each); the page
 * cleaner cleanHtmlToText in tools.ts stays for fetch_url's whole-page
 * case. &amp; is decoded LAST so "&amp;lt;" decodes once, never to "<".
 * Pure: no I/O.
 */
export function htmlToPlain(fragment: string): string {
  let s = typeof fragment === 'string' ? fragment : String(fragment ?? '')
  // every tag goes (a title/snippet fragment has no blocks to keep apart)
  s = s.replace(/<[^>]*>/g, '')
  s = s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/gi, '\u00a0')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
  // \s matches U+00A0 in JS regexes, so &nbsp; collapses to a plain space
  return s.replace(/\s+/g, ' ').trim()
}

function fromCodePoint(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return ''
  try {
    return String.fromCodePoint(n)
  } catch {
    return ''
  }
}

/**
 * Row 11 (§5.1/§5.2): DuckDuckGo Lite page -> results; [] for anything it
 * cannot read. Never throws. The page structure checked on 2026-12-14:
 * each result is an anchor `<a rel="nofollow" href="<url>" class='result-link'>title</a>`
 * (single or double quotes) followed, in document order, by a
 * `<td class='result-snippet'>...</td>` whose text carries <b> highlights
 * and entities such as &#x27;. Only http(s) URLs that are not on
 * duckduckgo.com are kept (internal and ad links), deduped by URL, in
 * document order; the maxResults cap is applied by the caller because the
 * §5.1 signature takes the page alone.
 */
export function parseDuckDuckGoLite(html: string): SearchResult[] {
  const src = typeof html === 'string' ? html : ''
  const results: SearchResult[] = []
  const seen = new Set<string>()
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  const snippetRe = /<td\b[^>]*class\s*=\s*['"][^'"]*\bresult-snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i
  let m: RegExpExecArray | null
  while ((m = anchorRe.exec(src)) !== null) {
    const attrs = m[1]
    const classMatch = /class\s*=\s*['"]([^'"]*)['"]/i.exec(attrs)
    if (!classMatch || !/(^|\s)result-link(\s|$)/.test(classMatch[1])) continue
    const hrefMatch = /href\s*=\s*['"]([^'"]*)['"]/i.exec(attrs)
    if (!hrefMatch) continue
    // an attribute value carries HTML entities (a query string's '&' is
    // '&amp;' in the page): decode them before the URL is used (review row 11)
    const href = htmlToPlain(hrefMatch[1])
    let resolved: URL
    try {
      // a relative href resolves against the Lite page; the check below
      // keeps only real http(s) targets
      resolved = new URL(href, DDG_LITE_URL)
    } catch {
      continue
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue
    const host = resolved.hostname.toLowerCase()
    if (host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) continue
    const url = href
    if (seen.has(url)) continue
    seen.add(url)
    // the snippet pairs with the NEXT result-snippet cell after the anchor
    const snippetMatch = snippetRe.exec(src.slice(m.index + m[0].length))
    results.push({
      title: htmlToPlain(m[2]),
      url,
      snippet: snippetMatch ? htmlToPlain(snippetMatch[1]) : '',
    })
  }
  return results
}

/**
 * Row 11 (§5.1): SearXNG JSON ({ results: [{ title, url, content }] }) ->
 * results; [] on invalid JSON, a non-object or a missing/invalid
 * `results`. An entry without an http(s) url string is skipped. Pure.
 */
export function parseSearxJson(text: string): SearchResult[] {
  let data: unknown
  try {
    data = JSON.parse(typeof text === 'string' ? text : '')
  } catch {
    return []
  }
  if (!data || typeof data !== 'object') return []
  const list = (data as { results?: unknown }).results
  if (!Array.isArray(list)) return []
  const results: SearchResult[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const url = typeof r['url'] === 'string' ? (r['url'] as string).trim() : ''
    // only http(s) result URLs reach the model, like the DuckDuckGo parser
    // (review row 11: a javascript: or file: URL is not a web result)
    if (!/^https?:\/\//i.test(url)) continue
    results.push({
      title: typeof r['title'] === 'string' ? (r['title'] as string) : '',
      url,
      snippet: typeof r['content'] === 'string' ? (r['content'] as string) : '',
    })
  }
  return results
}

/** Cuts s to max BYTES (UTF-8), appending TRUNCATION_MARKER only when it
    was longer; the cut never splits a code point. Row 63: exported so the
    three research helpers (tools/webResearch.ts) cut their observations with
    the ONE function, not a copy. */
export function cutAtBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  const budget = maxBytes - Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
  let cut = 0
  let bytes = 0
  while (cut < s.length) {
    const ch = String.fromCodePoint(s.codePointAt(cut) ?? 0x20)
    const b = Buffer.byteLength(ch, 'utf8')
    if (bytes + b > budget) break
    bytes += b
    cut += ch.length
  }
  return s.slice(0, cut) + TRUNCATION_MARKER
}

/**
 * Row 11 (§5.1): 'Web results for "<q>" (n):' then one block per result
 * ('1. Title', the URL and the snippet indented), cut at
 * WEB_SEARCH_MAX_OBSERVATION_BYTES with the truncate marker. Pure.
 */
export function formatSearchObservation(query: string, results: SearchResult[]): string {
  const lines = [`Web results for "${query}" (${results.length}):`]
  results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`)
    lines.push(`   ${r.url}`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
  })
  return cutAtBytes(lines.join('\n'), WEB_SEARCH_MAX_OBSERVATION_BYTES)
}

/**
 * Row 11 (§5.2, §5.3.5): the body read as a STREAM and cut at
 * WEB_SEARCH_MAX_RESPONSE_BYTES; at the cap the reader is cancelled and
 * the prefix read so far is returned (a cut is not an error). Decoding
 * happens ONCE after the cut: a character split by the cut becomes
 * U+FFFD, never a throw.
 */
export async function readCappedText(res: Response): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    const room = WEB_SEARCH_MAX_RESPONSE_BYTES - total
    if (value.length >= room) {
      if (room > 0) chunks.push(value.subarray(0, room))
      total = WEB_SEARCH_MAX_RESPONSE_BYTES
      await reader.cancel().catch(() => undefined)
      break
    }
    chunks.push(value)
    total += value.length
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
  return new TextDecoder('utf-8').decode(buf)
}

const SUGGESTION = 'try fetch_url on a known URL, or answer without the web'

/**
 * The web_search tool body. Never throws: the disabled gate, a missing or
 * blank query, a bad endpoint, a non-2xx status, a timeout, a network
 * error and zero parsed results are all error observations (§5.3.1);
 * executeTool returns the result as it is. timeoutMs is a test seam only.
 */
export async function webSearch(
  args: Record<string, unknown>,
  opts: WebSearchOptions,
): Promise<WebSearchResult> {
  // §5.3.1: the Settings gate (fetchUrls) refuses BEFORE any request
  if (opts.enabled === false) {
    return errObservation('web_search is disabled in Settings (Allow web access)')
  }
  const query = sentQuery(args)
  if (!query) {
    return errObservation('web_search: missing or blank "query"')
  }
  const maxResults = sentMaxResults(args)
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint.trim() : ''
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WEB_SEARCH_TIMEOUT_MS

  // the request: DuckDuckGo Lite POST when no endpoint is configured, the
  // user's SearXNG-compatible endpoint (GET ?q=...&format=json) otherwise
  let url: URL
  let method: string
  let body: string | undefined
  let headers: Record<string, string> | undefined
  if (!endpoint) {
    url = new URL(DDG_LITE_URL)
    method = 'POST'
    body = `q=${encodeURIComponent(query)}`
    headers = { 'content-type': 'application/x-www-form-urlencoded' }
  } else {
    try {
      url = new URL(endpoint)
    } catch {
      return errObservation(`web_search: the configured search endpoint is not a valid URL (${endpoint.slice(0, 120)})`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return errObservation(`web_search: the configured search endpoint must be http(s), got "${url.protocol}"`)
    }
    method = 'GET'
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')
  }

  // one AbortController is the single deadline for the whole call
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      body,
      headers,
      // §5.2: a search endpoint has no reason to redirect; with
      // redirect: 'manual' a 3xx lands in the status check below and
      // becomes an error observation. No cookies, no credentials.
      redirect: 'manual',
      credentials: 'omit',
      signal: ctrl.signal,
    })
    // non-2xx (a 3xx included): an error observation naming the status
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined)
      return errObservation(`web_search got HTTP ${res.status} from the search service; ${SUGGESTION}`)
    }
    const text = await readCappedText(res)
    const results = (endpoint ? parseSearxJson(text) : parseDuckDuckGoLite(text)).slice(0, maxResults)
    // §5.2: zero parsed results is an error observation that names the
    // cause and suggests the way out (the 202/rate-limit example of §5.2)
    if (results.length === 0) {
      return errObservation(`web_search returned no results (HTTP ${res.status}); the search service may be rate-limiting. ${SUGGESTION}`)
    }
    return { ok: true, observation: formatSearchObservation(query, results) }
  } catch (err) {
    if (timedOut || ctrl.signal.aborted) {
      return errObservation(`web_search timed out after ${timeoutMs / 1000}s; ${SUGGESTION}`)
    }
    if (err instanceof TypeError) {
      // undici's "fetch failed" carries the real reason (ECONNREFUSED,
      // ENOTFOUND, a TLS error) in err.cause: name it, like fetch_url does
      const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause
      let detail = ''
      if (typeof cause?.code === 'string') detail = cause.code
      else if (typeof cause?.message === 'string') detail = cause.message
      const suffix = detail ? ` (${detail})` : ''
      return errObservation(`web_search could not reach the search service: ${err.message}${suffix}. ${SUGGESTION}`)
    }
    return errObservation(`web_search failed: ${err instanceof Error ? err.message : String(err)}. ${SUGGESTION}`)
  } finally {
    clearTimeout(timer)
  }
}