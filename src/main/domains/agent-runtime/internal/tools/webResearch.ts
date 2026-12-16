/* ============================================================
   Row 63 (web-research): the three read-only research helpers
   that sit next to web_search and fetch_url in the shared tool
   registry and return CLEAN TEXT instead of raw HTML:

   - wikipedia_lookup: the Wikipedia REST page summary plus the
     article text (the MediaWiki action API 'extracts' endpoint
     with explaintext, plain text, every section); the language
     wiki comes from the user's language (loop.ts passes
     app.getLocale()), 'en' when it is absent or unparseable.
   - github_search: the PUBLIC GitHub search API
     (api.github.com/search/repositories|code|issues),
     unauthenticated by default. Rate-limit aware: unauthenticated
     search allows 10 requests per minute and code search needs a
     token (both recorded from the provider on 2026-12-16:
     docs.github.com/en/rest/search and a recorded 401
     {"message":"Requires authentication","status":"401"} from
     api.github.com/search/code). The optional Settings token
     (main-only, row 57/59 shape) is sent ONLY to api.github.com
     as a Bearer header.
   - stackoverflow_search: the Stack Exchange API 2.3
     (api.stackexchange.com/2.3/search/advanced, site=stackoverflow)
     with short excerpts from /2.3/questions/{ids} (filter=withbody,
     the 'body' field; recorded from the provider on 2026-12-16).

   Standing rules honoured (the project's caps): every call keeps the
   existing caps and deadlines - one AbortController deadline of
   15 s for the WHOLE call (like fetch_url), the body read as a
   stream cut at 256 KB (webSearch's readCappedText) and the
   observation cut at 8 KB (webSearch's cutAtBytes); no cookies
   and no credentials (credentials: 'omit'), redirect: 'manual'.
   Nothing leaves the machine beyond the three fixed API hosts
   the tool names. Like web_search (§5.3.1) the tools NEVER
   throw: the disabled gate, a missing query, a non-2xx status,
   a rate limit, a timeout and a network error are all error
   observations, and executeTool returns them as they are.
   ============================================================ */
import {
  cutAtBytes,
  htmlToPlain,
  readCappedText,
  WEB_SEARCH_MAX_OBSERVATION_BYTES,
  WEB_SEARCH_QUERY_MAX,
  WEB_SEARCH_TIMEOUT_MS,
} from '../webSearch'

/** The three search types github_search maps to GitHub's endpoints. */
export const GITHUB_SEARCH_TYPES = ['repositories', 'code', 'issues'] as const
export type GithubSearchType = (typeof GITHUB_SEARCH_TYPES)[number]

/** The default hosts (the only ones these tools may contact in production). */
export const WIKI_HOST_TEMPLATE = 'https://%s.wikipedia.org'
export const GITHUB_API_BASE = 'https://api.github.com'
export const STACK_EXCHANGE_BASE = 'https://api.stackexchange.com'

/** How many results github_search / stackoverflow_search return by default
    (the same default as web_search) and the most they ever return. */
export const RESEARCH_MAX_RESULTS = 5
export const RESEARCH_MAX_RESULTS_CAP = 10
/** The excerpt cut of a Stack Overflow question body (chars). */
export const SO_EXCERPT_MAX_CHARS = 240
/** The GitHub code-match fragment cut (chars). */
export const GH_FRAGMENT_MAX_CHARS = 200

export interface WebResearchOptions {
  /** Settings.fetchUrls !== false; false refuses with NO request made */
  enabled: boolean
  /** test seam only (PURR_TEST_* env, honoured with PURR_TEST_HIDDEN=1):
      the base origin of the Wikipedia fake (replaces the language wiki) */
  wikiBase?: string
  /** test seam only: the base origin of the GitHub search fake */
  githubBase?: string
  /** test seam only: the base origin of the Stack Exchange fake */
  stackBase?: string
  /** Settings.githubToken (main-only); '' or absent = unauthenticated */
  githubToken?: string
  /** the user's language (app.getLocale()); wikipedia_lookup reads it */
  userLanguage?: string
  /** test seam only: the loop always runs with WEB_SEARCH_TIMEOUT_MS */
  timeoutMs?: number
}

export interface WebResearchResult {
  ok: boolean
  observation: string
  error?: string
}

/** The same suggestion web_search gives: the way out of a failed search. */
const SUGGESTION = 'try fetch_url on a known URL, or answer without the web'

function errObservation(msg: string): WebResearchResult {
  return { ok: false, observation: `TOOL ERROR: ${msg}`, error: msg }
}

/** The result of one request inside a research call: the parsed JSON, or
    the reason it could not be read. `status` is 0 for a transport failure. */
interface FetchOutcome {
  status: number
  json: unknown
  headers: Headers | null
  /** the classification of a transport failure: 'timeout' | 'network' | null */
  failure: 'timeout' | 'network' | null
  failureDetail: string
}

/**
 * One JSON request inside a research call's shared deadline. Never throws:
 * a non-2xx, a transport failure and an unparseable body are all outcomes
 * the caller turns into error observations. redirect: 'manual' and
 * credentials: 'omit' like web_search; the body is read as a stream cut at
 * webSearch's response cap.
 */
async function fetchJsonOutcome(
  url: string,
  init: { signal: AbortSignal; headers?: Record<string, string> },
): Promise<FetchOutcome> {
  let res: Response
  try {
    res = await fetch(url, { ...init, redirect: 'manual', credentials: 'omit' })
  } catch (err) {
    if (init.signal.aborted) {
      return { status: 0, json: null, headers: null, failure: 'timeout', failureDetail: '' }
    }
    if (err instanceof TypeError) {
      // undici's "fetch failed" carries the real reason (ECONNREFUSED,
      // ENOTFOUND, a TLS error) in err.cause: name it, like webSearch does
      const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause
      let detail = ''
      if (typeof cause?.code === 'string') detail = cause.code
      else if (typeof cause?.message === 'string') detail = cause.message
      return { status: 0, json: null, headers: null, failure: 'network', failureDetail: detail }
    }
    return { status: 0, json: null, headers: null, failure: 'network', failureDetail: err instanceof Error ? err.message : String(err) }
  }
  // review fix: an abort (the shared deadline) or a reset while the body
  // streams makes reader.read() reject; that is an outcome, never a throw
  let text: string
  try {
    text = await readCappedText(res)
  } catch (err) {
    if (init.signal.aborted) {
      return { status: 0, json: null, headers: null, failure: 'timeout', failureDetail: '' }
    }
    return { status: 0, json: null, headers: null, failure: 'network', failureDetail: err instanceof Error ? err.message : String(err) }
  }
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, json, headers: res.headers, failure: null, failureDetail: '' }
}

/** The deadline of one whole call: every request and every read share it
    (decision (a) of fetch_url, row 06). */
function makeDeadline(timeoutMs: number): { signal: AbortSignal; stop: () => void } {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  return {
    signal: ctrl.signal,
    stop: () => clearTimeout(timer),
  }
}

/** A failed outcome -> the error observation of `tool`, naming the cause. */
function failureObservation(tool: string, out: FetchOutcome): WebResearchResult {
  if (out.failure === 'timeout') return errObservation(`${tool} timed out; ${SUGGESTION}`)
  if (out.failure === 'network') {
    const suffix = out.failureDetail ? ` (${out.failureDetail})` : ''
    return errObservation(`${tool} could not reach the service${suffix}; ${SUGGESTION}`)
  }
  return errObservation(`${tool} got HTTP ${out.status} from the service; ${SUGGESTION}`)
}

/** The JSON string message of a GitHub/Stack Exchange error body, when it
    carries one (GitHub: {"message": "..."}; recorded 2026-12-16). */
function jsonMessage(json: unknown): string {
  if (json && typeof json === 'object') {
    // GitHub: {"message"}; Stack Exchange: {"error_message"} (review fix)
    const o = json as { message?: unknown; error_message?: unknown }
    const m = typeof o.message === 'string' ? o.message : o.error_message
    if (typeof m === 'string' && m.trim()) return m.trim().slice(0, 200)
  }
  return ''
}

/** The query as it is sent: trimmed, cut to WEB_SEARCH_QUERY_MAX (the same
    cap as web_search). Empty means the caller refuses. */
function sentQuery(args: Record<string, unknown>): string {
  const q = typeof args['query'] === 'string' ? (args['query'] as string).trim() : ''
  return q.slice(0, WEB_SEARCH_QUERY_MAX)
}

/** A non-number means RESEARCH_MAX_RESULTS; a number is truncated to an
    integer and clamped to 1..RESEARCH_MAX_RESULTS_CAP. */
function sentMaxResults(args: Record<string, unknown>): number {
  const raw = args['maxResults']
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return RESEARCH_MAX_RESULTS
  return Math.min(RESEARCH_MAX_RESULTS_CAP, Math.max(1, Math.trunc(raw)))
}

/**
 * Row 63: the language of the user's locale as a Wikipedia subdomain
 * ('ro-RO' -> 'ro', 'en' -> 'en'); absent or unparseable means 'en'.
 * The result is only ever used inside the host template below, and the
 * pattern keeps it to letters (no path, no injection). Pure.
 */
export function wikiLangFromLocale(locale: unknown): string {
  const m = /^([A-Za-z]{2,3})(?:[-_]|$)/.exec(String(locale ?? '').trim())
  return m ? m[1].toLowerCase() : 'en'
}

/** The Wikipedia base of a language: 'https://ro.wikipedia.org', or the
    test seam base when one is given (the loopback fake). */
function wikiBaseOf(lang: string, opts: WebResearchOptions): string {
  if (typeof opts.wikiBase === 'string' && opts.wikiBase.trim()) return opts.wikiBase.trim().replace(/\/+$/, '')
  return WIKI_HOST_TEMPLATE.replace('%s', lang)
}

/** One Wikipedia attempt for one language: the REST summary, the action-API
    search fallback when the title misses, and the article text. `retryable`
    marks the failures worth trying 'en' for (a language wiki that does not
    exist or a transport failure), never a rate limit or a bad request. */
async function wikipediaOnce(
  query: string,
  opts: WebResearchOptions,
  lang: string,
  signal: AbortSignal,
): Promise<WebResearchResult & { retryable: boolean }> {
  const tool = 'wikipedia_lookup'
  const base = wikiBaseOf(lang, opts)
  const headers = { 'user-agent': 'purr' }

  // 1. the REST page summary (recorded shape 2026-12-16: type, title,
  //    description, extract, content_urls.desktop.page)
  let summary = await fetchJsonOutcome(`${base}/api/rest_v1/page/summary/${encodeURIComponent(query)}`, { signal, headers })
  let title = ''
  if (summary.status >= 200 && summary.status < 300 && summary.json && typeof summary.json === 'object') {
    const s = summary.json as { title?: unknown }
    title = typeof s.title === 'string' ? s.title : query
  } else if (summary.status === 404 || (summary.status >= 300 && summary.status < 400)) {
    // review fix: redirect is 'manual', so a 3xx (a redirect title) takes
    // the same search path as a miss instead of failing the call
    // not an exact title: resolve the best article through the action API
    // search (generator=list=search, srsearch=query)
    const found = await fetchJsonOutcome(
      `${base}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&format=json`,
      { signal, headers },
    )
    if (found.failure) return { ...failureObservation(tool, found), retryable: found.failure === 'network' }
    if (found.status < 200 || found.status >= 300) return { ...failureObservation(tool, found), retryable: false }
    let resolved = ''
    const pages = found.json && typeof found.json === 'object'
      ? (found.json as { query?: { search?: unknown } }).query?.search
      : undefined
    if (Array.isArray(pages) && pages.length > 0 && pages[0] && typeof pages[0] === 'object') {
      const t = (pages[0] as { title?: unknown }).title
      if (typeof t === 'string') resolved = t
    }
    if (!resolved) {
      return { ...errObservation(`${tool} found no Wikipedia article for "${query}" (${lang}); ${SUGGESTION}`), retryable: lang !== 'en' }
    }
    title = resolved
    // the summary of the resolved title (description + canonical URL); a
    // failure here is not fatal: the article text below still comes back
    summary = await fetchJsonOutcome(`${base}/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { signal, headers })
  } else if (summary.failure) {
    // a transport failure: retryable on 'en' when the user's wiki is not it
    return { ...failureObservation(tool, summary), retryable: summary.failure === 'network' && lang !== 'en' }
  } else if (summary.status >= 200 && summary.status < 300) {
    // a 2xx whose body is not the JSON summary shape
    return { ...errObservation(`${tool} could not read the Wikipedia summary for "${query}"; ${SUGGESTION}`), retryable: false }
  } else {
    // another status; review fix: a language wiki that answers 5xx (an alias
    // edition such as nb, recorded 500 on 2026-12-16) is worth one 'en' try
    return { ...failureObservation(tool, summary), retryable: lang !== 'en' && summary.status >= 500 }
  }

  // 2. the article text: the action API 'extracts' endpoint with
  //    explaintext (plain text, markup stripped, every section; recorded
  //    shape 2026-12-16: query.pages.<id>.{title, extract})
  const extracts = await fetchJsonOutcome(
    `${base}/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(title)}`,
    { signal, headers },
  )
  if (extracts.failure) return { ...failureObservation(tool, extracts), retryable: extracts.failure === 'network' && lang !== 'en' }
  if (extracts.status < 200 || extracts.status >= 300) return { ...failureObservation(tool, extracts), retryable: false }
  let articleTitle = title
  let articleText = ''
  const q = extracts.json && typeof extracts.json === 'object'
    ? (extracts.json as { query?: { pages?: unknown } }).query?.pages
    : undefined
  if (q && typeof q === 'object') {
    const first = Object.values(q as Record<string, unknown>)[0]
    if (first && typeof first === 'object') {
      const p = first as { title?: unknown; extract?: unknown }
      if (typeof p.title === 'string') articleTitle = p.title
      if (typeof p.extract === 'string') articleText = p.extract
    }
  }
  if (!articleText) {
    return { ...errObservation(`${tool} got no article text for "${articleTitle}" from Wikipedia; ${SUGGESTION}`), retryable: false }
  }

  // 3. the clean-text observation: header, URL, description, summary, text
  const s = summary.json && typeof summary.json === 'object' ? (summary.json as Record<string, unknown>) : {}
  const description = typeof s['description'] === 'string' ? (s['description'] as string) : ''
  const summaryExtract = typeof s['extract'] === 'string' ? (s['extract'] as string) : ''
  let pageUrl = ''
  const contentUrls = s['content_urls']
  if (contentUrls && typeof contentUrls === 'object') {
    const desktop = (contentUrls as { desktop?: { page?: unknown } }).desktop
    if (desktop && typeof desktop.page === 'string') pageUrl = desktop.page
  }
  if (!pageUrl) pageUrl = `${base}/wiki/${encodeURIComponent(articleTitle.replace(/ /g, '_'))}`
  const lines = [`Wikipedia (${lang}): ${articleTitle}`, `URL: ${pageUrl}`]
  if (description) lines.push(description)
  lines.push('', 'Summary:', summaryExtract || '(none)', '', 'Article text:', articleText)
  return { ok: true, observation: cutAtBytes(lines.join('\n'), WEB_SEARCH_MAX_OBSERVATION_BYTES), retryable: false }
}

/**
 * Row 63: wikipedia_lookup. The language wiki comes from opts.userLanguage
 * (the user's language); when that wiki cannot serve the query (it does not
 * exist, or the network fails) the call retries once on 'en'. Never throws.
 */
export async function wikipediaLookup(
  args: Record<string, unknown>,
  opts: WebResearchOptions,
): Promise<WebResearchResult> {
  if (opts.enabled === false) {
    return errObservation('wikipedia_lookup is disabled in Settings (Allow web access)')
  }
  const query = sentQuery(args)
  if (!query) return errObservation('wikipedia_lookup: missing or blank "query"')
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WEB_SEARCH_TIMEOUT_MS
  const deadline = makeDeadline(timeoutMs)
  try {
    // review fix: the model may name the language of the user's message
    // ("lang": "ro"); the OS locale is only the default (purr answers in the
    // language of the message, which need not be the OS language)
    const argLang = typeof args['lang'] === 'string' && /^[A-Za-z]{2,3}$/.test(args['lang'].trim()) ? args['lang'].trim() : ''
    const lang = wikiLangFromLocale(argLang || opts.userLanguage)
    const first = await wikipediaOnce(query, opts, lang, deadline.signal)
    if (first.ok || !first.retryable || lang === 'en') {
      return { ok: first.ok, observation: first.observation, error: first.error }
    }
    // the user's language wiki failed in a retryable way: try 'en' once
    const second = await wikipediaOnce(query, opts, 'en', deadline.signal)
    return { ok: second.ok, observation: second.observation, error: second.error }
  } finally {
    deadline.stop()
  }
}

/**
 * Row 63: github_search. The public GitHub search API, unauthenticated by
 * default; the Settings token (when one exists) goes ONLY to the GitHub
 * host as a Bearer header. Rate-limit aware: the unauthenticated limit is
 * 10 requests per minute and code search needs a token (both recorded from
 * the provider on 2026-12-16); a rate limit or an authentication refusal
 * names the cause and the way out. Never throws.
 */
export async function githubSearch(
  args: Record<string, unknown>,
  opts: WebResearchOptions,
): Promise<WebResearchResult> {
  if (opts.enabled === false) {
    return errObservation('github_search is disabled in Settings (Allow web access)')
  }
  const tool = 'github_search'
  const query = sentQuery(args)
  if (!query) return errObservation(`${tool}: missing or blank "query"`)
  const rawType = typeof args['type'] === 'string' ? args['type'].trim().toLowerCase() : ''
  const type: GithubSearchType = (GITHUB_SEARCH_TYPES as readonly string[]).includes(rawType)
    ? (rawType as GithubSearchType)
    : 'repositories'
  if (rawType && type !== rawType) {
    return errObservation(`${tool}: "type" must be one of ${GITHUB_SEARCH_TYPES.join(', ')} (got "${rawType.slice(0, 40)}")`)
  }
  const maxResults = sentMaxResults(args)
  const base = typeof opts.githubBase === 'string' && opts.githubBase.trim()
    ? opts.githubBase.trim().replace(/\/+$/, '')
    : GITHUB_API_BASE
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WEB_SEARCH_TIMEOUT_MS
  const headers: Record<string, string> = {
    'user-agent': 'purr',
    // review fix: text_matches (the code excerpt) only come back with the
    // text-match media type (docs.github.com/en/rest/search, text match metadata)
    'accept': 'application/vnd.github.text-match+json',
  }
  const token = typeof opts.githubToken === 'string' ? opts.githubToken.trim() : ''
  if (token) headers['authorization'] = `Bearer ${token}`
  const url = `${base}/search/${type}?q=${encodeURIComponent(query)}&per_page=${maxResults}`
  const deadline = makeDeadline(timeoutMs)
  try {
    const out = await fetchJsonOutcome(url, { signal: deadline.signal, headers })
    if (out.failure) return failureObservation(tool, out)
    // the rate limit and the authentication refusal, both recorded shapes
    if (out.status === 401 || out.status === 403 || out.status === 429) {
      const remaining = out.headers?.get('x-ratelimit-remaining') ?? ''
      const reset = out.headers?.get('x-ratelimit-reset') ?? ''
      const msg = jsonMessage(out.json)
      const rateLimited = remaining === '0' || /rate limit/i.test(msg)
      if (rateLimited) {
        let resetAt = ''
        const resetNum = Number(reset)
        if (Number.isFinite(resetNum) && resetNum > 0) resetAt = ` (resets at ${new Date(resetNum * 1000).toISOString()})`
        return errObservation(`${tool}: GitHub rate limit reached${resetAt}; unauthenticated search allows 10 requests per minute. A GitHub token in Settings raises the limit and enables code search. ${SUGGESTION}`)
      }
      if (out.status === 401 && /authenticat/i.test(msg)) {
        return errObservation(`${tool}: GitHub requires authentication for code search (unauthenticated: "${msg}"); add a GitHub token in Settings. ${SUGGESTION}`)
      }
      const suffix = msg ? ` (${msg})` : ''
      return errObservation(`${tool} got HTTP ${out.status} from GitHub${suffix}; ${SUGGESTION}`)
    }
    if (out.status < 200 || out.status >= 300) return failureObservation(tool, out)
    // 2xx: { total_count, incomplete_results, items[] } (recorded 2026-12-16)
    const data = out.json && typeof out.json === 'object' ? (out.json as Record<string, unknown>) : {}
    const items = Array.isArray(data['items']) ? (data['items'] as unknown[]) : []
    if (items.length === 0) {
      return errObservation(`${tool} returned no results for "${query}" (${type}); GitHub may be rate-limiting. ${SUGGESTION}`)
    }
    const total = typeof data['total_count'] === 'number' ? (data['total_count'] as number) : items.length
    const lines = [`GitHub ${type} results for "${query}" (${total} total):`]
    items.slice(0, maxResults).forEach((item, i) => {
      if (!item || typeof item !== 'object') return
      const it = item as Record<string, unknown>
      lines.push(...formatGithubItem(type, it, i + 1))
    })
    if (data['incomplete_results'] === true) {
      lines.push('(GitHub timed out its search; more matches may exist.)')
    }
    return { ok: true, observation: cutAtBytes(lines.join('\n'), WEB_SEARCH_MAX_OBSERVATION_BYTES) }
  } finally {
    deadline.stop()
  }
}

/** One GitHub item as observation lines, tolerant of every field being
    absent (the three types carry different shapes; recorded 2026-12-16). */
function formatGithubItem(type: GithubSearchType, it: Record<string, unknown>, n: number): string[] {
  const url = typeof it['html_url'] === 'string' ? (it['html_url'] as string) : ''
  const lines: string[] = []
  if (type === 'code') {
    const repo = it['repository']
    const repoName = repo && typeof repo === 'object' && typeof (repo as { full_name?: unknown }).full_name === 'string'
      ? (repo as { full_name: string }).full_name
      : ''
    const name = typeof it['name'] === 'string' ? (it['name'] as string) : ''
    const path = typeof it['path'] === 'string' ? (it['path'] as string) : ''
    lines.push(`${n}. ${name}${path ? ` (${path})` : ''}${repoName ? ` in ${repoName}` : ''}`)
    if (url) lines.push(`   ${url}`)
    // the first text match, cleaned of its markup (htmlToPlain, row 11)
    const matches = Array.isArray(it['text_matches']) ? (it['text_matches'] as unknown[]) : []
    const first = matches.find((m) => m && typeof m === 'object' && typeof (m as { fragment?: unknown }).fragment === 'string')
    if (first) {
      const frag = htmlToPlain((first as { fragment: string }).fragment)
      if (frag) lines.push(`   Excerpt: ${frag.slice(0, GH_FRAGMENT_MAX_CHARS)}`)
    }
    return lines
  }
  if (type === 'issues') {
    const title = typeof it['title'] === 'string' ? (it['title'] as string) : ''
    lines.push(`${n}. ${title}`)
    if (url) lines.push(`   ${url}`)
    const extra: string[] = []
    if (typeof it['state'] === 'string') extra.push(it['state'] as string)
    if (typeof it['comments'] === 'number') extra.push(`${it['comments']} comments`)
    if (extra.length) lines.push(`   ${extra.join(', ')}`)
    return lines
  }
  // repositories
  const fullName = typeof it['full_name'] === 'string' ? (it['full_name'] as string) : ''
  const name = typeof it['name'] === 'string' ? (it['name'] as string) : ''
  lines.push(`${n}. ${fullName || name}`)
  if (url) lines.push(`   ${url}`)
  const extra: string[] = []
  if (typeof it['description'] === 'string' && (it['description'] as string).trim()) extra.push((it['description'] as string).trim())
  if (typeof it['stargazers_count'] === 'number') extra.push(`${it['stargazers_count']} stars`)
  if (typeof it['language'] === 'string' && (it['language'] as string).trim()) extra.push(it['language'] as string)
  if (extra.length) lines.push(`   ${extra.join(' - ')}`)
  return lines
}

/**
 * Row 63: stackoverflow_search. The Stack Exchange API 2.3 search on
 * stackoverflow.com (recorded shape 2026-12-16: the envelope carries
 * items[] with title, link, score, answer_count, is_answered, tags and
 * question_id, plus has_more / quota_remaining / quota_max), with a short
 * excerpt per question from /2.3/questions/{ids} (filter=withbody returns
 * the 'body' HTML; recorded 2026-12-16). When the excerpt call fails the
 * results still come back, without excerpts. Never throws.
 */
export async function stackoverflowSearch(
  args: Record<string, unknown>,
  opts: WebResearchOptions,
): Promise<WebResearchResult> {
  if (opts.enabled === false) {
    return errObservation('stackoverflow_search is disabled in Settings (Allow web access)')
  }
  const tool = 'stackoverflow_search'
  const query = sentQuery(args)
  if (!query) return errObservation(`${tool}: missing or blank "query"`)
  const maxResults = sentMaxResults(args)
  const base = typeof opts.stackBase === 'string' && opts.stackBase.trim()
    ? opts.stackBase.trim().replace(/\/+$/, '')
    : STACK_EXCHANGE_BASE
  const headers = { 'user-agent': 'purr' }
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WEB_SEARCH_TIMEOUT_MS
  const deadline = makeDeadline(timeoutMs)
  try {
    // 1. the search itself
    const url = `${base}/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=${maxResults}`
    const out = await fetchJsonOutcome(url, { signal: deadline.signal, headers })
    if (out.failure) return failureObservation(tool, out)
    if (out.status < 200 || out.status >= 300) {
      const suffix = jsonMessage(out.json)
      return errObservation(`${tool} got HTTP ${out.status} from the Stack Exchange API${suffix ? ` (${suffix})` : ''}; ${SUGGESTION}`)
    }
    const data = out.json && typeof out.json === 'object' ? (out.json as Record<string, unknown>) : {}
    // an error envelope (error_id) is the API's way of saying no; quota
    // awareness: the envelope carries quota_remaining (recorded 2026-12-16)
    if (data['error_id'] !== undefined && data['error_id'] !== null && data['error_id'] !== 0) {
      const quota = typeof data['quota_remaining'] === 'number' ? ` (quota remaining: ${data['quota_remaining']})` : ''
      const msg = typeof data['error_message'] === 'string' ? ` (${data['error_message']})` : ''
      return errObservation(`${tool}: the Stack Exchange API refused the search${msg}${quota}; ${SUGGESTION}`)
    }
    const items = Array.isArray(data['items']) ? (data['items'] as unknown[]) : []
    if (items.length === 0) {
      return errObservation(`${tool} returned no results for "${query}" on stackoverflow.com; ${SUGGESTION}`)
    }
    // 2. the excerpts: the question bodies of the returned ids (best effort:
    //    a failure here never loses the search results)
    const bodies = new Map<number, string>()
    const ids: number[] = []
    for (const item of items) {
      if (item && typeof item === 'object') {
        const qid = (item as { question_id?: unknown }).question_id
        if (typeof qid === 'number' && Number.isFinite(qid)) ids.push(qid)
      }
    }
    if (ids.length > 0) {
      const bodyOut = await fetchJsonOutcome(
        `${base}/2.3/questions/${ids.join(';')}?site=stackoverflow&filter=withbody&pagesize=${ids.length}`,
        { signal: deadline.signal, headers },
      )
      if (bodyOut.status >= 200 && bodyOut.status < 300) {
        const bd = bodyOut.json && typeof bodyOut.json === 'object' ? (bodyOut.json as { items?: unknown }).items : undefined
        if (Array.isArray(bd)) {
          for (const q of bd) {
            if (!q || typeof q !== 'object') continue
            const qItem = q as { question_id?: unknown; body?: unknown }
            if (typeof qItem.question_id === 'number' && typeof qItem.body === 'string') {
              bodies.set(qItem.question_id, qItem.body)
            }
          }
        }
      }
    }
    // 3. the clean-text observation
    const lines = [`Stack Overflow results for "${query}" (${items.length}):`]
    items.slice(0, maxResults).forEach((item, i) => {
      if (!item || typeof item !== 'object') return
      const it = item as Record<string, unknown>
      const title = typeof it['title'] === 'string' ? (it['title'] as string) : ''
      const link = typeof it['link'] === 'string' ? (it['link'] as string) : ''
      const facts: string[] = []
      if (typeof it['score'] === 'number') facts.push(`score ${it['score']}`)
      if (typeof it['answer_count'] === 'number') facts.push(`${it['answer_count']} answers`)
      if (it['is_answered'] === true) facts.push('answered')
      lines.push(`${i + 1}. ${title}${facts.length ? ` (${facts.join(', ')})` : ''}`)
      if (link) lines.push(`   ${link}`)
      const tags = Array.isArray(it['tags']) ? (it['tags'] as unknown[]).filter((t): t is string => typeof t === 'string') : []
      if (tags.length > 0) lines.push(`   tags: ${tags.join(', ')}`)
      const qid = typeof it['question_id'] === 'number' ? (it['question_id'] as number) : -1
      const body = bodies.get(qid)
      if (body) {
        const excerpt = htmlToPlain(body).slice(0, SO_EXCERPT_MAX_CHARS)
        if (excerpt) lines.push(`   Excerpt: ${excerpt}`)
      }
    })
    return { ok: true, observation: cutAtBytes(lines.join('\n'), WEB_SEARCH_MAX_OBSERVATION_BYTES) }
  } finally {
    deadline.stop()
  }
}

/**
 * Row 63 (row 39 pattern): the test-only base overrides of the three
 * research APIs. Honoured ONLY with PURR_TEST_HIDDEN=1 (production never
 * reads them) and only for loopback hosts (127.0.0.1, localhost, [::1]):
 * the runtime suite points the tools at scripts/fake-webapis-server.mjs
 * and never at the real APIs. The env is a parameter so this module stays
 * pure (the pattern of src/shared/testProbePorts.ts).
 */
export function webResearchBasesFromEnv(env: Record<string, string | undefined>): { wikiBase?: string; githubBase?: string; stackBase?: string } {
  const out: { wikiBase?: string; githubBase?: string; stackBase?: string } = {}
  if (env['PURR_TEST_HIDDEN'] !== '1') return out
  const take = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null
    const v = raw.trim().replace(/\/+$/, '')
    if (!v) return null
    let u: URL
    try {
      u = new URL(v)
    } catch {
      return null
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const host = u.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return null
    return v
  }
  const wiki = take(env['PURR_TEST_WIKI_BASE'])
  const gh = take(env['PURR_TEST_GITHUB_SEARCH_BASE'])
  const se = take(env['PURR_TEST_STACKEXCHANGE_BASE'])
  if (wiki) out.wikiBase = wiki
  if (gh) out.githubBase = gh
  if (se) out.stackBase = se
  return out
}