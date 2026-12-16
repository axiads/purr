/* Row 47 part 2: clickable links in chat. Pure module (no DOM, no node
   builtins), shared by the renderer (richRender.ts builds the <a>) and the
   main process (the external-open IPC repeats the same scheme check before
   shell.openExternal). One definition for one rule. */

/** The schemes a chat link may open in the system browser / mail client. */
export const EXTERNAL_LINK_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:'])

/** Upper bound of one URL; anything longer is never opened. */
export const EXTERNAL_LINK_MAX_CHARS = 4096

/**
 * The URL a chat link may hand to the system, or null. Only http(s) with a
 * host and mailto with an address pass; javascript:, data:, file:, vbscript:,
 * a relative or schemeless string, whitespace or control characters inside,
 * and over-long strings are refused. The returned value is the URL as given
 * (trimmed), never a rewritten one.
 */
export function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const url = raw.trim()
  if (url === '' || url.length > EXTERNAL_LINK_MAX_CHARS) return null
  // no whitespace or control characters anywhere (a URL split over a line,
  // a NUL smuggled in, a tab before the scheme)
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return null
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)
  if (!m) return null
  const scheme = `${m[1].toLowerCase()}:`
  if (!EXTERNAL_LINK_SCHEMES.has(scheme)) return null
  if (scheme === 'mailto:') {
    // an address after the scheme ("mailto:" alone opens nothing useful)
    return /^mailto:[^@/?#]+@[^@/?#]+/i.test(url) ? url : null
  }
  // http(s): the authority form with a non-empty host
  const hm = /^https?:\/\/([^/?#]+)/i.exec(url)
  if (!hm) return null
  const host = hm[1].replace(/^[^@]*@/, '').replace(/:\d*$/, '')
  if (host === '') return null
  return url
}

/** Characters that end a bare URL even inside one: markdown/HTML delimiters. */
const BARE_URL_STOP = /[\s<>"'`]/

/** The trailing punctuation a bare URL never ends with (GFM autolink rule):
    a sentence's full stop, a comma, a colon or a quote after the link. */
const TRAILING_PUNCT = new Set(['.', ',', ':', ';', '!', '?', '*', '_', '~', '\'', '"'])

function countChar(s: string, ch: string): number {
  let n = 0
  for (const c of s) if (c === ch) n++
  return n
}

/**
 * The length of the bare URL starting at text[start] ("https://...",
 * "http://...", "mailto:a@b"), or 0 when none starts there. The URL must
 * start at a word boundary (the previous character is not a letter, digit or
 * one of /:._-), ends at whitespace or a markdown/HTML delimiter, and loses
 * its trailing punctuation; a trailing ')' or ']' is kept only while it
 * closes a bracket the URL itself opened (Wikipedia-style links). The
 * result is checked with safeExternalUrl, so an unsafe match is 0.
 */
export function bareUrlLengthAt(text: string, start: number): number {
  if (start > 0 && /[A-Za-z0-9/:._-]/.test(text[start - 1])) return 0
  const head = text.slice(start, start + 8).toLowerCase()
  if (!head.startsWith('http://') && !head.startsWith('https://') && !head.startsWith('mailto:')) return 0
  let end = start
  while (end < text.length && !BARE_URL_STOP.test(text[end])) end++
  let url = text.slice(start, end)
  // trim the trailing punctuation and the unbalanced closing brackets
  for (;;) {
    if (url === '') break
    const last = url[url.length - 1]
    if (TRAILING_PUNCT.has(last)) { url = url.slice(0, -1); continue }
    if (last === ')' && countChar(url, ')') > countChar(url, '(')) { url = url.slice(0, -1); continue }
    if (last === ']' && countChar(url, ']') > countChar(url, '[')) { url = url.slice(0, -1); continue }
    break
  }
  return safeExternalUrl(url) === null ? 0 : url.length
}

/** The scheme-checked target of a markdown link "[label](target)": an
    external http(s)/mailto URL, or an in-page '#anchor' (row 04 R8, never
    leaves the window). null keeps the whole match literal text. */
export function markdownLinkTarget(raw: string): string | null {
  const href = raw.trim()
  if (href.startsWith('#') && !/\s/.test(href)) return href
  return safeExternalUrl(href)
}
