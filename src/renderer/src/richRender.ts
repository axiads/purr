/* ============================================================
   purr - rich rendering for chat bubbles (M5B, plan §2.1).

   One file, two halves, split so the logic is unit-testable in
   Node without a DOM: scripts/test-rich-render.mjs imports the
   pure half through the registerHooks type-stripping pattern of
   test-guards.mjs, so NOTHING in this module may touch the DOM
   at module load (both imports - shared/artifacts, row 24, and
   ./highlight, row 35 - are pure as well; no top-level DOM access).

   Row 24 (§2.3): ```artifact <kind> <title> fences parse into an
   'artifact' block the bubble shows as a compact .summary-box card;
   ordinary html code blocks gain an 'Open in canvas' button. Both
   go through the artifact hooks main.ts registers once (the
   setRichNotifier pattern): the card never touches session state
   itself.

   - pure half:  RichBlock / ChartSpec / InlineToken, parseRichBlocks,
                 parseGfmTable, validateChartSpec, sanitizeSvg,
                 parseInline, splitStreamingBlocks (row 23: the streaming
                 split). String in, data out; no DOM references
                 inside these functions either.
   - DOM half:   renderRichInto, renderStreamingInto (row 23),
                 buildChartSvg, svgToPngBlob, downloadBlob, plus
                 setRichNotifier (the hook main.ts registers once,
                 the setDomUpdater pattern of agentView.ts) and
                 hasRichBlocks (kept for the callers that still ask;
                 row 23 dropped the renderMessage gate: final agent
                 answers always render rich).

   XSS rules (plan §2.1, hard): no innerHTML with model text anywhere
   in this module; SVG passes the pure whitelist sanitizer AND
   DOMParser image/svg+xml (parser-rejected markup degrades to a code
   block); chart specs are validated numbers/strings only, never
   injected as markup; inline links only http(s)/mailto/# with
   rel="noopener noreferrer". Row 47 part 2: bare URLs link too
   (shared/links.ts, trailing punctuation excluded), table cells get
   the inline tokens, and a click never navigates the app window: it
   goes through the link opener main.ts registers (the external-open
   IPC, which repeats the scheme check before shell.openExternal);
   a '#anchor' stays in-page. Fail closed: a hard-rejected SVG tag
   makes sanitizeSvg return null and the block degrades to a code
   block showing the raw text. Row 64 part 1: an invalid chart spec is
   a card of its own - the JSON plus the one-line reason, never a raw
   failure - and the chart SVG itself comes from the pure builder in
   src/shared/chart.ts.
   ============================================================ */

import { ARTIFACT_MAX_BYTES, ARTIFACT_TRUNCATION_MARK, artifactByteLength, parseArtifactFence, type ArtifactKind } from '../../shared/artifacts'
import { renderCodeTokens } from './highlight'
import { bareUrlLengthAt, markdownLinkTarget, safeExternalUrl } from '../../shared/links'
import {
  CHART_W, CHART_H, CHART_PNG_SCALE,
  CHART_SVG_DOWNLOAD_NAME, CHART_PNG_DOWNLOAD_NAME,
  validateChartSpecEx, buildChartSvgString, CHART_PALETTE_FALLBACK,
  type ChartSpec, type ChartPalette,
} from '../../shared/chart'

// row 64 part 1: the chart contract lives in src/shared/chart.ts (pure, the
// unit scripts import it directly); these re-exports keep the row-04 import
// path of the renderer's consumers working
export {
  CHART_MAX_LABELS, CHART_MAX_SERIES, CHART_W, CHART_H, CHART_PNG_SCALE,
  CHART_SVG_DOWNLOAD_NAME, CHART_PNG_DOWNLOAD_NAME, CHART_TYPES,
  validateChartSpec, validateChartSpecEx, buildChartSvgString, niceNum, niceTicks,
  chartSeriesColors, CHART_PALETTE_FALLBACK,
} from '../../shared/chart'
export type { ChartSpec, ChartType, ChartPalette, TickScale } from '../../shared/chart'

/* ---------------- contracts ---------------- */

export type RichBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'svg'; markup: string }
  | { kind: 'chart'; spec: ChartSpec; raw: string }
  /** row 64 part 1: an invalid ```chart spec is a card of its own (the JSON
      plus the one-line reason), never a raw failure and never a silent
      degrade to a plain code block */
  | { kind: 'chart-invalid'; raw: string; reason: string }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'list'; ordered: boolean; items: string[] }
  /** row 24 (§2.3): a ```artifact <kind> <title> fence with a valid kind+title */
  /** row 58 part 1 (d): `incomplete` marks a fence that never closed
      ('unclosed', the answer ended inside it) or whose body carries the
      ' [...truncated]' marker copied from a cut history ('truncated'); such
      a block renders as an artifact card marked incomplete and never becomes
      a canvas version */
  | { kind: 'artifact'; meta: { kind: ArtifactKind; lang?: string; title: string }; text: string; incomplete?: 'unclosed' | 'truncated' }

export type InlineToken = { kind: 'text' | 'bold' | 'italic' | 'code' | 'link' | 'math'; text: string; href?: string; /** the raw TeX source of a math token (row 36: the title attribute) */ raw?: string }

/* ---------------- pure half: inline formatting ---------------- */

const INLINE_ESCAPABLE = new Set(['*', '`', '[', ']', '\\'])

/**
 * Inline formatting for text blocks (plan §2.1): **bold**, *italic*,
 * `code`, [label](url) where url must be http(s) or '#'; anything
 * else renders as literal text. Returns a flat token list.
 */
export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  let buf = ''
  let i = 0
  const flush = () => {
    if (buf) {
      tokens.push({ kind: 'text', text: buf })
      buf = ''
    }
  }
  while (i < text.length) {
    const ch = text[i]
    // backslash escapes: \* \ ` \[ \] \\ stay literal
    if (ch === '\\' && i + 1 < text.length && INLINE_ESCAPABLE.has(text[i + 1])) {
      buf += text[i + 1]
      i += 2
      continue
    }
    // `code` (no nesting)
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i) {
        flush()
        tokens.push({ kind: 'code', text: text.slice(i + 1, end) })
        i = end + 1
        continue
      }
    }
    // $...$ inline math (row 36): not when the opening $ is followed by a
    // space, a digit (the $5 price pattern) or another $ (display blocks are
    // line-level, parseTextLayout); the content must be non-empty, carry no
    // space at its edges and no backtick (a code span wins - it is consumed
    // above before the scanner ever reaches its $); the closing $ must not be
    // followed by a digit or another $. The raw TeX rides along for the title.
    if (ch === '$') {
      const next = text[i + 1]
      if (next && next !== ' ' && next !== '\t' && !/[0-9]/.test(next) && next !== '$') {
        const end = text.indexOf('$', i + 1)
        if (end > i + 1) {
          const content = text.slice(i + 1, end)
          const after = text[end + 1]
          if (!content.startsWith(' ') && !content.endsWith(' ') && !content.includes('`') && (!after || !/[0-9$]/.test(after))) {
            flush()
            tokens.push({ kind: 'math', text: cleanTeX(content), raw: content })
            i = end + 1
            continue
          }
        }
      }
      buf += ch
      i += 1
      continue
    }
    // **bold** (lazy, must close)
    if (ch === '*' && text[i + 1] === '*') {
      const m = /^\*\*([\s\S]+?)\*\*/.exec(text.slice(i))
      if (m) {
        flush()
        tokens.push({ kind: 'bold', text: m[1] })
        i += m[0].length
        continue
      }
    }
    // *italic* (no * inside)
    if (ch === '*' && text[i + 1] !== '*') {
      const m = /^\*([^*]+?)\*/.exec(text.slice(i))
      if (m) {
        flush()
        tokens.push({ kind: 'italic', text: m[1] })
        i += m[0].length
        continue
      }
    }
    // [label](url): url must be http(s), mailto or '#' (row 47 part 2:
    // shared/links.ts markdownLinkTarget), else the whole match stays
    // literal. One level of balanced parentheses inside the url is kept
    // (Wikipedia-style links).
    if (ch === '[') {
      const m = /^\[([^\]]*)\]\(((?:[^()]|\([^()]*\))*)\)/.exec(text.slice(i))
      if (m) {
        const href = markdownLinkTarget(m[2])
        if (href !== null) {
          flush()
          tokens.push({ kind: 'link', text: m[1], href })
          i += m[0].length
          continue
        }
        buf += m[0]
        i += m[0].length
        continue
      }
    }
    // <https://...> autolink (row 47 part 2): the brackets are dropped
    if (ch === '<') {
      const m = /^<([^<>\s]+)>/.exec(text.slice(i))
      const href = m ? safeExternalUrl(m[1]) : null
      if (m && href !== null && /^(?:https?:\/\/|mailto:)/i.test(m[1])) {
        flush()
        tokens.push({ kind: 'link', text: m[1], href })
        i += m[0].length
        continue
      }
    }
    // bare URL (row 47 part 2): https://..., http://..., mailto:a@b at a
    // word boundary, trailing punctuation excluded; the boundary check reads
    // the source text (an escaped char in buf does not count)
    if (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M') {
      const len = bareUrlLengthAt(text, i)
      if (len > 0) {
        const url = text.slice(i, i + len)
        flush()
        tokens.push({ kind: 'link', text: url, href: url })
        i += len
        continue
      }
    }
    buf += ch
    i += 1
  }
  flush()
  return tokens
}

/* ---------------- pure half: markdown extras (row 36) ---------------- */

/** TeX commands mapped to their reading characters (row 36: \cdot,
 *  \approx, \times, \leq, \geq and the Greek letters \alpha..\omega). */
const TEX_SYMBOLS: Record<string, string> = {
  cdot: '·', approx: '≈', times: '×', leq: '≤', geq: '≥',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ',
  eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ',
  nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
}

/**
 * Cleans a TeX source for reading (row 36): \text{x} -> x (the inside is
 * cleaned too), the symbol commands above -> their characters,
 * _{...}/^{...} -> _.../^... (the braces go, the _/^ stays as text).
 * Unknown commands stay verbatim (only the documented mappings change the
 * text). Pure string work: no layout engine, no library.
 */
export function cleanTeX(src: string): string {
  let s = String(src ?? '')
  // \text{...}: the braces are reading noise; clean the inside too
  s = s.replace(/\\text\{([^{}]*)\}/g, (_m, inner: string) => cleanTeX(inner))
  // _{...} / ^{...}: keep the _ / ^, drop the braces
  s = s.replace(/([_^])\{([^{}]*)\}/g, '$1$2')
  // \command: the mapped symbols, else verbatim
  s = s.replace(/\\([a-zA-Z]+)/g, (m, name: string) => TEX_SYMBOLS[name] ?? m)
  return s
}

export type TextSegment =
  | { kind: 'para'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'math'; raw: string }

// dotAll (s): '.' must also take \u2028/\u2029 (the line split leaves them
// in), else `\s+(.*)$` backtracks quadratically over a long run of spaces
// before such a character (a model-controlled hang) and a quote line holding
// one loses its text
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*)$/s
const HR_RE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE_RE = /^ {0,3}>\s?(.*)$/s

/**
 * Row 36: the line-level structures inside one text block - ATX headings
 * (#..###### at line start, a space after the #s; #tag stays text),
 * horizontal rules (---, *** or ___ 3+, NOT directly under a paragraph
 * line so a setext underline stays text), blockquotes (consecutive > lines,
 * one level stripped, inline formatting kept at render) and display math
 * ($$ on its own lines, single-line or spanning to a closing $$; an
 * unclosed $$ stays paragraph text - row 23: only closed blocks render).
 * Lines inside a code fence stay verbatim paragraph text: only an unclosed
 * fence can appear here (closed fences are blocks of their own in
 * parseRichBlocks), and it degrades to plain text as always.
 */
export function parseTextLayout(text: string): TextSegment[] {
  const lines = String(text ?? '').split(/\r\n|\r|\n/)
  const segs: TextSegment[] = []
  let para: string[] = []
  let prevWasPara = false
  let inFence = false
  let fenceLen = 0
  // row 56 part 11: the paragraph buffer currently ends inside a list (its
  // last line is a list-marker line, or an indented continuation of one)
  let listTail = false
  const flushPara = (): void => {
    listTail = false
    if (para.length) {
      segs.push({ kind: 'para', text: para.join('\n') })
      para = []
    }
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // inside an unclosed fence: every line stays verbatim paragraph text
    if (inFence) {
      para.push(line)
      if (isFenceClose(line, fenceLen)) inFence = false
      prevWasPara = true
      i++
      continue
    }
    const fence = matchFenceOpen(line)
    if (fence) {
      para.push(line)
      listTail = false
      inFence = true
      fenceLen = fence.backticks
      prevWasPara = true
      i++
      continue
    }
    const trimmed = line.trim()
    if (trimmed === '') {
      flushPara()
      prevWasPara = false
      i++
      continue
    }
    // ATX heading: #..###### followed by a space
    const h = HEADING_RE.exec(line)
    if (h) {
      flushPara()
      segs.push({ kind: 'heading', level: h[1].length, text: h[2] })
      prevWasPara = false
      i++
      continue
    }
    // horizontal rule: 3+ of one marker character, optional surrounding spaces;
    // directly under a paragraph line it is a setext underline and stays text
    if (HR_RE.test(line)) {
      if (prevWasPara) {
        para.push(line)
        i++
        continue
      }
      flushPara()
      segs.push({ kind: 'hr' })
      prevWasPara = false
      i++
      continue
    }
    // blockquote: consecutive > lines, one level stripped
    if (/^ {0,3}>/.test(line)) {
      flushPara()
      const inner: string[] = []
      let j = i
      while (j < lines.length && /^ {0,3}>/.test(lines[j])) {
        const m = QUOTE_RE.exec(lines[j])
        inner.push(m ? m[1] : '')
        j++
      }
      segs.push({ kind: 'quote', lines: inner })
      prevWasPara = false
      i = j
      continue
    }
    // display math: $$ opening a line, closing on the same line or a later one
    if (trimmed.startsWith('$$')) {
      const rest = trimmed.slice(2)
      // a line that carries another $$ but is not one closed $$x$$ block
      // ($$$$, $$a$$ = $$b$$) is paragraph text, not an opening that would
      // swallow every later line of the message into plain text
      const single = rest.endsWith('$$') && rest.length >= 2 && !rest.slice(0, -2).includes('$$')
      if (rest.includes('$$') && (!single || !rest.slice(0, -2).trim())) {
        para.push(line)
        prevWasPara = true
        i++
        continue
      }
      const rawParts: string[] = []
      let j = i
      let closed = false
      if (rest.endsWith('$$') && rest.length >= 2 && !rest.slice(0, -2).includes('$$')) {
        // single-line: $$x$$
        rawParts.push(rest.slice(0, -2))
        closed = true
        j = i + 1
      } else {
        if (rest.trim()) rawParts.push(rest)
        j = i + 1
        while (j < lines.length) {
          const tl = lines[j].trim()
          if (tl === '$$') {
            closed = true
            j++
            break
          }
          if (tl.endsWith('$$') && tl.length >= 3) {
            rawParts.push(tl.slice(0, -2))
            closed = true
            j++
            break
          }
          rawParts.push(lines[j])
          j++
        }
      }
      const raw = rawParts.join('\n').trim()
      if (closed && raw) {
        flushPara()
        segs.push({ kind: 'math', raw })
        prevWasPara = false
        i = j
        continue
      }
      // unclosed $$: every remaining line stays paragraph text (row 23)
      for (let k = i; k < lines.length; k++) para.push(lines[k])
      prevWasPara = true
      i = lines.length
      continue
    }
    // plain paragraph line. Row 56 part 11: a non-indented line that is not
    // a list marker, right after a list line, ends the list - it starts a
    // new paragraph instead of being glued to the last bullet (CommonMark
    // lazy continuation aside: the model means a new paragraph there)
    const marker = isListItem(line)
    if (listTail && !marker && !/^\s/.test(line)) flushPara()
    listTail = marker || (listTail && /^\s/.test(line))
    para.push(line)
    prevWasPara = true
    i++
  }
  flushPara()
  return segs
}

/* ---------------- pure half: GFM table ---------------- */

/**
 * Splits one pipe-table row into trimmed cells. GFM strips one leading
 * and one trailing pipe; '\|' escapes inside cells are not supported
 * (a documented simplification: they do not appear in the model output
 * that matters). Returns null when the line carries no pipe at all.
 */
function splitTableRow(line: string): string[] | null {
  if (!line.includes('|')) return null
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s.split('|').map((c) => c.trim())
}

/**
 * GFM table -> { columns, rows } | null: header row + delimiter row
 * required (the delimiter cells must match the header count and be
 * colons+dashes only). The body rows are the following pipe lines; a
 * line without a pipe ends the table.
 */
export function parseGfmTable(lines: string[]): { columns: string[]; rows: string[][] } | null {
  if (lines.length < 2) return null
  const header = splitTableRow(lines[0])
  const delim = splitTableRow(lines[1])
  if (!header || !delim) return null
  if (header.length < 1) return null
  if (delim.length !== header.length) return null
  if (!delim.every((c) => /^:?-+:?$/.test(c))) return null
  const rows: string[][] = []
  for (let i = 2; i < lines.length; i++) {
    const row = splitTableRow(lines[i])
    if (!row) break
    rows.push(row)
  }
  return { columns: header, rows }
}

function isDelimiterRow(line: string): boolean {
  const cells = splitTableRow(line)
  if (!cells || cells.length < 1) return false
  return cells.every((c) => /^:?-+:?$/.test(c))
}

/* ---------------- pure half: SVG whitelist sanitizer ---------------- */

const SVG_HARD_REJECT_TAGS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed'])
/** whitelist per the row's reading: clippath/mask allowed, pattern NOT, class dropped */
const SVG_ALLOWED_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'title', 'desc', 'use',
  'clippath', 'mask',
])
/** output in canonical SVG case (whitelist matching is case-insensitive) */
const SVG_TAG_CANONICAL: Record<string, string> = {
  svg: 'svg', g: 'g', path: 'path', rect: 'rect', circle: 'circle', ellipse: 'ellipse',
  line: 'line', polyline: 'polyline', polygon: 'polygon', text: 'text', tspan: 'tspan',
  defs: 'defs', lineargradient: 'linearGradient', radialgradient: 'radialGradient',
  stop: 'stop', title: 'title', desc: 'desc', use: 'use', clippath: 'clipPath', mask: 'mask',
}
/** geometry/presentation attributes only (plan §2.1); matched case-insensitively */
const SVG_ALLOWED_ATTRS = new Set([
  'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points',
  'x1', 'y1', 'x2', 'y2', 'viewbox', 'transform', 'fill', 'stroke',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'opacity',
  'fill-opacity', 'stroke-opacity', 'text-anchor', 'font-family', 'font-size', 'font-weight',
  'dx', 'dy', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'clip-path', 'mask',
  'href', 'id',
])
/**
 * Every surviving id (and every local #id reference to it) is namespaced
 * with this prefix: the sanitized svg is inserted into the app document,
 * so an unprefixed id="composerInput" / id="toasts" from the model would
 * shadow the app's own elements that come after #messages in document
 * order for every getElementById/querySelector lookup (DOM clobbering).
 */
export const SVG_ID_PREFIX = 'purr-svg-'

/** Rewrites an allowed attribute value so ids and local refs carry SVG_ID_PREFIX. */
function namespaceIds(attrKey: string, value: string): string {
  if (attrKey === 'id') return SVG_ID_PREFIX + value.trim()
  if (attrKey === 'href') return '#' + SVG_ID_PREFIX + value.trim().slice(1)
  return value.replace(/url\(\s*(['"]?)\s*#/gi, (_m, q: string) => 'url(' + q + '#' + SVG_ID_PREFIX)
}

/** attributes whose canonical SVG spelling differs from the lowercase whitelist key */
const SVG_ATTR_CANONICAL: Record<string, string> = { viewbox: 'viewBox', gradientunits: 'gradientUnits' }

/**
 * Decodes the five basic named entities plus bounded numeric ones, so
 * text/attribute values round-trip: raw '&' input and '&amp;' input
 * both come out well-formed, and an entity cannot hide a
 * 'javascript:' / 'data:' scheme from the danger scan.
 */
function decodeEntities(s: string): string {
  let out = s
  out = out.replace(/&#x([0-9a-fA-F]{1,6});/g, (m, h: string) => {
    const cp = parseInt(h, 16)
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m
  })
  out = out.replace(/&#(\d{1,7});/g, (m, d: string) => {
    const cp = parseInt(d, 10)
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m
  })
  out = out.replace(/&lt;/g, '<')
  out = out.replace(/&gt;/g, '>')
  out = out.replace(/&quot;/g, '"')
  out = out.replace(/&apos;/g, "'")
  out = out.replace(/&amp;/g, '&')
  return out
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Attribute-value gate: href must be a local '#id'; any value carrying
 * a javascript:/data: scheme or a non-local url() paint reference is
 * dropped (the row: "on*, style, external or javascript:/data: hrefs
 * are dropped attributes"; the plan: "structural paint refs only when
 * they are #id local refs").
 */
function attrValueAllowed(attrKey: string, value: string): boolean {
  const low = value.toLowerCase()
  if (low.includes('javascript:') || low.includes('data:')) return false
  if (attrKey === 'href') return value.trim().startsWith('#')
  const urlRe = /url\(\s*['"]?([^'")]*)['"]?\s*\)/gi
  let m: RegExpExecArray | null
  while ((m = urlRe.exec(value)) !== null) {
    if (!m[1].trim().startsWith('#')) return false
  }
  return true
}

interface SvgSanitizeNode {
  /** original lowercase tag name (kept so closing tags match it) */
  tag: string
  /** true for an unknown tag: the node itself never survives, children do */
  unwrapped: boolean
  attrs: [string, string][]
  children: (SvgSanitizeNode | string)[]
}

interface SvgTokenizeResult {
  roots: (SvgSanitizeNode | string)[]
  hardReject: boolean
}

function findOpenIndex(stack: SvgSanitizeNode[], name: string): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].tag === name) return i
  }
  return -1
}

function pushText(list: (SvgSanitizeNode | string)[], raw: string): void {
  const decoded = decodeEntities(raw)
  if (decoded) list.push(decoded)
}

/**
 * Pure string-processing SVG sanitizer against the strict whitelist
 * (plan §2.1 + the row's decisions):
 * - hard-rejected tags (script, foreignObject, iframe, object, embed):
 *   the whole markup returns null (fail closed);
 * - on*, style, unknown attributes and class are dropped;
 * - href must start with '#'; values carrying javascript:/data: or a
 *   non-local url() reference are dropped;
 * - ids and local #id references are prefixed with SVG_ID_PREFIX, so
 *   model markup cannot shadow the app's own element ids;
 * - unknown tags are unwrapped (their children survive);
 * - the output is re-serialized well-formed XML (self-closing empty
 *   elements, escaped text/attrs) for DOMParser image/svg+xml.
 */
export function sanitizeSvg(markup: string): string | null {
  if (typeof markup !== 'string' || !markup.trim()) return null
  let parsed: SvgTokenizeResult
  try {
    parsed = tokenizeSvg(markup)
  } catch {
    return null
  }
  if (parsed.hardReject) return null
  const out = parsed.roots.map((n) => serializeSvgNode(n)).join('')
  return out.trim() ? out : null
}

function tokenizeSvg(src: string): SvgTokenizeResult {
  const roots: (SvgSanitizeNode | string)[] = []
  const stack: SvgSanitizeNode[] = []
  let hardReject = false
  let i = 0
  const current = (): (SvgSanitizeNode | string)[] => (stack.length ? stack[stack.length - 1].children : roots)

  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      pushText(current(), src.slice(i))
      break
    }
    if (lt > i) pushText(current(), src.slice(i, lt))
    // comment / CDATA / declaration / processing instruction: dropped
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end < 0 ? src.length : end + 3
      continue
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      i = end < 0 ? src.length : end + 3
      continue
    }
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt)
      i = end < 0 ? src.length : end + 1
      continue
    }
    // closing tag
    if (src.startsWith('</', lt)) {
      const end = src.indexOf('>', lt)
      if (end < 0) break
      const name = src.slice(lt + 2, end).trim().toLowerCase()
      const idx = findOpenIndex(stack, name)
      if (idx >= 0) {
        // unwind everything above the target first (innermost first): an
        // unclosed unwrap marker splices its children into the node below
        // it, known nodes already sit inside their parents (implicit close)
        while (stack.length > idx + 1) {
          const n = stack.pop() as SvgSanitizeNode
          if (!n.unwrapped) continue
          const pl = stack.length ? stack[stack.length - 1].children : roots
          pl.push(...n.children)
        }
        const target = stack.pop() as SvgSanitizeNode
        if (target.unwrapped) {
          // the target was never in a parent list: its children move up now
          const parentList = stack.length ? stack[stack.length - 1].children : roots
          parentList.push(...target.children)
        }
      }
      i = end + 1
      continue
    }
    // a bare '<' not starting a tag: literal text
    if (!/[A-Za-z]/.test(src[lt + 1] ?? '')) {
      if (lt === i) {
        pushText(current(), '<')
        i = lt + 1
        continue
      }
      // '<' inside text before a non-tag char: keep scanning from it
      i = lt + 1
      continue
    }
    // opening tag
    const tagMatch = /^<([A-Za-z][\w.:-]*)/.exec(src.slice(lt))
    if (!tagMatch) {
      i = lt + 1
      continue
    }
    const rawName = tagMatch[1]
    const lower = rawName.toLowerCase()
    if (SVG_HARD_REJECT_TAGS.has(lower)) {
      hardReject = true
      break
    }
    // parse attributes until '>' or '/>'
    let j = lt + rawName.length + 1
    const attrs: [string, string][] = []
    let selfClose = false
    let closed = false
    while (j < src.length) {
      while (j < src.length && /\s/.test(src[j])) j++
      if (src[j] === '>') {
        closed = true
        j++
        break
      }
      if (src[j] === '/' && src[j + 1] === '>') {
        selfClose = true
        closed = true
        j += 2
        break
      }
      // attribute name
      const nameStart = j
      while (j < src.length && !/[\s=/>]/.test(src[j])) j++
      const attrName = src.slice(nameStart, j).toLowerCase()
      if (!attrName) {
        if (j >= src.length) break
        j++
        continue
      }
      // optional = value
      let k = j
      while (k < src.length && /\s/.test(src[k])) k++
      if (src[k] !== '=') {
        attrs.push([attrName, ''])
        j = k
        continue
      }
      k++
      while (k < src.length && /\s/.test(src[k])) k++
      const q = src[k]
      let value = ''
      if (q === '"' || q === "'") {
        const vEnd = src.indexOf(q, k + 1)
        if (vEnd < 0) {
          value = src.slice(k + 1)
          j = src.length
        } else {
          value = src.slice(k + 1, vEnd)
          j = vEnd + 1
        }
      } else {
        const vStart = k
        while (k < src.length && !/[\s>]/.test(src[k])) k++
        value = src.slice(vStart, k)
        j = k
      }
      attrs.push([attrName, value])
    }
    if (!closed) break // truncated tag: stop here, keep what was parsed

    const unwrapped = !SVG_ALLOWED_TAGS.has(lower)
    const node: SvgSanitizeNode = { tag: lower, unwrapped, attrs: [], children: [] }
    if (!unwrapped) {
      for (const [rawAttrName, rawValue] of attrs) {
        const value = decodeEntities(rawValue)
        // class is dropped (the row's reading); unknown attributes are dropped
        if (rawAttrName === 'class' || !SVG_ALLOWED_ATTRS.has(rawAttrName)) continue
        if (rawAttrName === 'xlink:href') continue // not in the allowed list; local refs use href
        if (!attrValueAllowed(rawAttrName, value)) continue
        const canon = SVG_ATTR_CANONICAL[rawAttrName] ?? rawAttrName
        node.attrs.push([canon, namespaceIds(rawAttrName, value)])
      }
    }
    // unknown tags are unwrapped: never added to a parent list (unless
    // self-closing, which has no children either); on close/EOF their
    // children are spliced into the list below them
    const parentList = current()
    if (!unwrapped) parentList.push(node)
    if (!selfClose) stack.push(node)
    i = j
    continue
  }

  // end of input: close whatever is still open, innermost first. Known
  // nodes already sit inside their parent's children; unwrap nodes splice
  // their children out (cascading through unwrap nodes below them).
  while (stack.length) {
    const n = stack.pop() as SvgSanitizeNode
    if (!n.unwrapped) continue
    const parentList = stack.length ? stack[stack.length - 1].children : roots
    parentList.push(...n.children)
  }
  return { roots, hardReject }
}

function serializeSvgNode(n: SvgSanitizeNode | string): string {
  if (typeof n === 'string') return escapeXmlText(n)
  const tag = SVG_TAG_CANONICAL[n.tag] ?? n.tag
  let out = '<' + tag
  // the whitelist drops an input xmlns, but XML parsing (DOMParser
  // image/svg+xml, a standalone .svg file) has no implicit namespace:
  // the declaration is re-emitted on every svg tag
  if (tag === 'svg') out += ' xmlns="http://www.w3.org/2000/svg"'
  for (const [name, value] of n.attrs) out += ' ' + name + '="' + escapeXmlAttr(value) + '"'
  if (n.children.length === 0) return out + ' />'
  return out + '>' + n.children.map((c) => serializeSvgNode(c)).join('') + '</' + tag + '>'
}

/* ---------------- pure half: block parser ---------------- */

interface FenceOpen {
  backticks: number
  lang: string
  /** the whole info string (row 24: 'artifact html Title' needs kind + title) */
  info: string
}

function matchFenceOpen(line: string): FenceOpen | null {
  const m = /^ {0,3}(`{3,})(.*)$/.exec(line)
  if (!m) return null
  const info = m[2].trim()
  return { backticks: m[1].length, lang: info ? info.split(/\s+/)[0] : '', info }
}

function isFenceClose(line: string, openLen: number): boolean {
  const m = /^ {0,3}(`{3,})\s*$/.exec(line)
  return !!m && m[1].length >= openLen
}

const LIST_ITEM_RE = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
const LIST_MARKER_RE = /^\s*(?:[-*+]|\d{1,9}[.)])(\s|$)/

function isListItem(line: string): boolean {
  return LIST_ITEM_RE.test(line)
}

function isOrderedMarker(line: string): boolean {
  return /^\s*\d{1,9}[.)]/.test(line)
}

function listItemText(line: string): string {
  return line.replace(LIST_MARKER_RE, '')
}

function trimBlankEdges(lines: string[]): string {
  let a = 0
  let b = lines.length
  while (a < b && lines[a].trim() === '') a++
  while (b > a && lines[b - 1].trim() === '') b--
  return lines.slice(a, b).join('\n')
}

/**
 * Splits assistant text into blocks (plan §2.1): ```svg, ```chart,
 * ```<lang>, GFM tables, GFM lists (runs of consecutive marker lines:
 * dash, asterisk or number-dot), plain text. Unclosed fences degrade
 * to plain text (never a half-rendered
 * block). List items keep their inline tokens (parseInline at render
 * time); the contract shape is a flat items array, so the one nesting
 * level GFM allows is represented flat (nested markers become plain
 * items, their hierarchy is not preserved - documented decision).
 */
export function parseRichBlocks(text: string): RichBlock[] {
  const lines = String(text ?? '').split(/\r\n|\r|\n/)
  const blocks: RichBlock[] = []
  let textBuf: string[] = []
  const flushText = (): void => {
    const joined = trimBlankEdges(textBuf)
    textBuf = []
    if (joined) blocks.push({ kind: 'text', text: joined })
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // 1. code fence
    const fence = matchFenceOpen(line)
    if (fence) {
      let j = i + 1
      let content: string[] | null = null
      while (j < lines.length) {
        if (isFenceClose(lines[j], fence.backticks)) {
          content = lines.slice(i + 1, j)
          break
        }
        j++
      }
      if (content === null) {
        // row 58 part 1 (d): a valid artifact fence that never closed is an
        // artifact card marked incomplete, never raw source text (the final
        // render only: a streaming answer keeps its open tail plain)
        const openMeta = fence.lang.toLowerCase() === 'artifact' ? parseArtifactFence(fence.info) : null
        if (openMeta) {
          flushText()
          blocks.push({ kind: 'artifact', meta: openMeta, text: trimBlankEdges(lines.slice(i + 1)), incomplete: 'unclosed' })
          i = lines.length
          continue
        }
        // unclosed fence: the rest of the text stays plain (R2)
        textBuf.push(...lines.slice(i))
        i = lines.length
        continue
      }
      flushText()
      const raw = content.join('\n')
      const lang = fence.lang.toLowerCase()
      if (lang === 'artifact') {
        // row 24 (§2.3): a valid 'artifact <kind> <title>' fence becomes the
        // card block; an invalid one degrades to a plain code block (lang
        // 'artifact'), never to a half-parsed card
        const meta = parseArtifactFence(fence.info)
        if (meta && raw.includes(ARTIFACT_TRUNCATION_MARK)) blocks.push({ kind: 'artifact', meta, text: raw, incomplete: 'truncated' })
        else if (meta) blocks.push({ kind: 'artifact', meta, text: raw })
        else blocks.push({ kind: 'code', lang: fence.lang, text: raw })
      } else if (lang === 'svg') {
        const clean = sanitizeSvg(raw)
        if (clean) blocks.push({ kind: 'svg', markup: clean })
        else blocks.push({ kind: 'code', lang: fence.lang, text: raw })
      } else if (lang === 'chart') {
        // row 64 part 1: a valid spec becomes the chart card; an invalid one
        // is a card of its own (the JSON plus the one-line reason), never a
        // raw failure
        let parsedJson = false
        let parsed: unknown = null
        try {
          parsed = JSON.parse(raw)
          parsedJson = true
        } catch {
          parsedJson = false
        }
        const checked = validateChartSpecEx(parsed)
        if (checked.ok) blocks.push({ kind: 'chart', spec: checked.spec, raw })
        else if (!parsedJson) blocks.push({ kind: 'chart-invalid', raw, reason: 'the chart body is not valid JSON' })
        else blocks.push({ kind: 'chart-invalid', raw, reason: checked.ok ? 'invalid chart spec' : checked.reason })
      } else {
        blocks.push({ kind: 'code', lang: fence.lang, text: raw })
      }
      i = j + 1
      continue
    }
    // 2. GFM table: a pipe line whose next line is a delimiter row
    if (line.includes('|') && i + 1 < lines.length && isDelimiterRow(lines[i + 1])) {
      const tableLines = [line, lines[i + 1]]
      let j = i + 2
      while (j < lines.length && lines[j].includes('|') && lines[j].trim() !== '') {
        tableLines.push(lines[j])
        j++
      }
      const t = parseGfmTable(tableLines)
      if (t) {
        flushText()
        blocks.push({ kind: 'table', columns: t.columns, rows: t.rows })
        i = j
        continue
      }
      // not a real table (delimiter mismatch): the lines stay plain text
    }
    // 3. GFM list: a run of >= 2 consecutive marker lines (a single line
    //    is plain text, R7); runs split when the ordered/unordered type changes
    if (isListItem(line)) {
      let j = i
      const run: string[] = []
      while (j < lines.length && isListItem(lines[j])) {
        run.push(lines[j])
        j++
      }
      if (run.length >= 2) {
        flushText()
        let ordered = isOrderedMarker(run[0])
        let group: string[] = []
        const pushGroup = (): void => {
          if (group.length) {
            blocks.push({ kind: 'list', ordered, items: group.map((l) => listItemText(l)) })
            group = []
          }
        }
        for (const l of run) {
          const lOrdered = isOrderedMarker(l)
          if (lOrdered !== ordered) {
            pushGroup()
            ordered = lOrdered
          }
          group.push(l)
        }
        pushGroup()
        i = j
        continue
      }
      // a single marker line: plain text
      textBuf.push(line)
      i++
      continue
    }
    // 4. plain text line
    textBuf.push(line)
    i++
  }
  flushText()
  return blocks
}

/** renderMessage's decision: the rich path runs only when a real block exists */
export function hasRichBlocks(text: string): boolean {
  return parseRichBlocks(text).some((b) => b.kind !== 'text')
}

/* ---------------- pure half: streaming split (row 23, plan §2.2) ---------------- */

/**
 * Splits the text of an answer that is still streaming (row 23, plan §2.2,
 * decision 1): the fenced blocks whose closing fence has ARRIVED become done
 * blocks (in order, with the plain text around them), and everything from an
 * unclosed opening fence on - plus any trailing plain text - is the open tail.
 * The tail stays plain until its fence closes: an unclosed fence never
 * renders as a block (row 04 R2 stays true). The same fence rules as
 * parseRichBlocks apply (up to 3 leading spaces, a closing line of at least
 * as many backticks and nothing else, nested backticks inside a longer fence
 * do not close it).
 */
export function splitStreamingBlocks(text: string): { done: RichBlock[]; tail: string } {
  const lines = String(text ?? '').split(/\r\n|\r|\n/)
  const done: RichBlock[] = []
  let textBuf: string[] = []
  let tail = ''
  let tailSet = false
  const flushText = (): void => {
    const joined = trimBlankEdges(textBuf)
    textBuf = []
    if (joined) done.push({ kind: 'text', text: joined })
  }
  let i = 0
  while (i < lines.length) {
    const fence = matchFenceOpen(lines[i])
    if (!fence) {
      textBuf.push(lines[i])
      i++
      continue
    }
    let j = i + 1
    let close = -1
    while (j < lines.length) {
      // the last line has no newline after it yet: it may still grow
      // (```` ``` ```` -> ```` ```js ````, a content line), so a closing fence
      // there is not settled until its newline arrives (R2: an unclosed fence
      // never renders as a block, not even for one throttle tick)
      if (j < lines.length - 1 && isFenceClose(lines[j], fence.backticks)) {
        close = j
        break
      }
      j++
    }
    if (close < 0) {
      // unclosed fence: the settled text before it is done, the fence line and
      // everything after it is the plain tail (R2: never a block)
      flushText()
      tail = lines.slice(i).join('\n')
      tailSet = true
      break
    }
    flushText()
    done.push({ kind: 'code', lang: fence.lang, text: lines.slice(i + 1, close).join('\n') })
    i = close + 1
  }
  if (!tailSet) {
    // no unclosed fence: the trailing plain text (after the last closed block)
    // is the tail; blank-only remainders give an empty tail
    tail = trimBlankEdges(textBuf)
  }
  return { done, tail }
}

/* ---------------- DOM half ---------------- */

/** main.ts registers this once (the setDomUpdater pattern of agentView.ts) */
let richNotifier: ((msg: string, icon?: string) => void) | null = null

export function setRichNotifier(fn: ((msg: string, icon?: string) => void) | null): void {
  richNotifier = fn
}

function notify(msg: string, icon?: string): void {
  if (richNotifier) richNotifier(msg, icon)
}

/** One paragraph: single newlines as <br> (GFM soft breaks), inline tokens
 *  inside. The row-04 paragraph shape, one definition for every caller. */
function appendPara(container: HTMLElement, text: string): void {
  const p = document.createElement('p')
  const parts = text.split('\n')
  parts.forEach((part, idx) => {
    if (idx > 0) p.appendChild(document.createElement('br'))
    appendInline(p, part)
  })
  container.appendChild(p)
}

/** Row 47 part 2: who opens an external chat link. main.ts registers the
    external-open IPC once (the setRichNotifier pattern); without an opener a
    click does nothing (the app window never navigates either way). */
let linkOpener: ((url: string) => void) | null = null

export function setLinkOpener(fn: ((url: string) => void) | null): void {
  linkOpener = fn
}

/** One chat link, built with DOM APIs only (row 47 part 2): href only for a
    scheme-checked http(s)/mailto URL or an in-page '#anchor'; the click is
    always prevented (the app window never navigates) and an external URL
    goes to the system browser through the registered opener. */
function buildLink(text: string, href: string): HTMLAnchorElement {
  const a = document.createElement('a')
  const external = safeExternalUrl(href)
  a.href = external ?? (href.startsWith('#') ? href : '#')
  a.rel = 'noopener noreferrer'
  a.target = '_blank'
  a.textContent = text
  if (external !== null) a.title = external
  a.addEventListener('click', (ev) => {
    ev.preventDefault()
    if (external !== null) linkOpener?.(external)
  })
  // a middle click would open a new window: the main process denies it
  // (setWindowOpenHandler) after the same scheme check; route it here too
  a.addEventListener('auxclick', (ev) => {
    if (ev.button !== 1) return
    ev.preventDefault()
    if (external !== null) linkOpener?.(external)
  })
  return a
}

/** Appends the inline tokens of one text run as elements (no innerHTML). */
function appendInline(parent: HTMLElement, text: string): void {
  for (const t of parseInline(text)) {
    if (t.kind === 'text') {
      parent.appendChild(document.createTextNode(t.text))
      continue
    }
    if (t.kind === 'link') {
      parent.appendChild(buildLink(t.text, t.href ?? '#'))
      continue
    }
    if (t.kind === 'math') {
      // row 36: inline formula - monospace like inline code, the raw TeX on
      // hover (title); the cleaned text is textContent, never markup
      const el = document.createElement('code')
      el.setAttribute('data-math', 'inline')
      el.setAttribute('title', t.raw ?? t.text)
      el.textContent = t.text
      parent.appendChild(el)
      continue
    }
    // the token kind maps to the HTML element: bold -> b, italic -> i,
    // code -> code (createElement(t.kind) would make <bold>/<italic>,
    // unknown elements with no styling)
    const el = document.createElement(t.kind === 'bold' ? 'b' : t.kind === 'italic' ? 'i' : 'code')
    el.textContent = t.text
    parent.appendChild(el)
  }
}

/** .codebox block with the small Copy button (plan §2.1, R13); row 23 (§2.2):
 *  a non-empty fence language also gets the existing .m-badge top-left, and
 *  the code starts below it. The badge sits in the wrap (the codebox itself
 *  scrolls), so it stays put while long code scrolls.
 *  Row 42 part 10: an artifact inline block passes `extra` - a Download
 *  control and/or the capped height with a Show all toggle. */
function buildCodeBlock(text: string, lang?: string, extra?: {
  /** row 42 part 10: the artifact inline block's Download control */
  download?: () => void
  /** row 42 part 10: the .codebox cap gets a Show all / Show less toggle */
  showAll?: boolean
  /** row 45 part 6: suppress the html block's 'Open in canvas' button -
      the artifact card keeps ONE open control (its top-right button) */
  noOpen?: boolean
  /** row 45 part 6 (owner fix 2026-12-15): the artifact card / the frameless
      svg wrap is the only frame - the code box loses its own border and
      background so no panel nests inside it (the .codebox class stays for
      the row-35 token colours and the mono font) */
  flat?: boolean
  /** row 45 part 6 (owner fix 2026-12-15): a code artifact has NO outer
      card - the code block itself is the ONE frame and its top bar carries
      the artifact name, kind and version (muted), the language chip, then
      Copy, Download, Show all, Open in canvas */
  artifactMeta?: { title: string; kindText: string; version: string; onOpen?: () => void; saveAsEl?: HTMLElement }
  /** review 1 F5: the html artifact's toolbar carries Copy / Download /
      Show all itself, so its code frame draws no overlay controls */
  noControls?: boolean
}): HTMLElement {
  const wrap = document.createElement('div')
  wrap.style.position = 'relative'
  const box = document.createElement('div')
  box.className = 'codebox'
  if (extra?.flat) {
    box.style.border = '0'
    box.style.background = 'transparent'
    box.style.borderRadius = '0'
    box.style.marginBottom = '0'
  }
  // row 35: the fence language highlights the code (spans with data-t,
  // textContent only); an unknown or missing language keeps the plain
  // textContent rendering. Copy keeps writing the raw `text` below.
  renderCodeTokens(box, text, lang)
  if (extra?.artifactMeta) {
    // owner fix (2026-12-15): ONE frame - the code block - with the artifact
    // meta in its top bar: name, kind and version (muted), the language
    // chip, then Copy, Download, Show all, Open in canvas. The bar is a
    // flex row at the head of the box; .codebox is pre-wrap, so the bar
    // switches back to normal white-space.
    const am = extra.artifactMeta
    const bar = document.createElement('div')
    bar.style.display = 'flex'
    bar.style.alignItems = 'center'
    bar.style.gap = '6px'
    bar.style.flexWrap = 'wrap'
    bar.style.whiteSpace = 'normal'
    bar.style.marginBottom = '8px'
    bar.appendChild(artifactNameEl(am.title))
    const kind = document.createElement('span')
    kind.textContent = am.kindText
    kind.style.fontSize = '10.5px'
    kind.style.color = 'var(--text-3)'
    kind.style.flex = 'none'
    bar.appendChild(kind)
    const version = document.createElement('span')
    version.textContent = am.version
    version.style.fontFamily = 'var(--mono)'
    version.style.fontSize = '10px'
    version.style.color = 'var(--text-3)'
    version.style.flex = 'none'
    bar.appendChild(version)
    if (lang) {
      const chip = document.createElement('span')
      chip.className = 'm-badge'
      chip.textContent = lang
      chip.style.flex = 'none'
      bar.appendChild(chip)
    }
    const spacer = document.createElement('span')
    spacer.style.flex = '1'
    bar.appendChild(spacer)
    bar.appendChild(makeCopyButton(text))
    if (extra?.download) bar.appendChild(makeDownloadButton(extra.download))
    if (extra?.showAll) bar.appendChild(makeShowAllButton(box))
    // row 64 part 2: the code artifact's 'Save as' control, in the top bar
    if (am.saveAsEl) bar.appendChild(am.saveAsEl)
    if (am.onOpen) {
      const open = document.createElement('button')
      open.className = 'act act-ico-canvas'
      open.type = 'button'
      open.title = 'Open in canvas'
      open.style.padding = '3px 9px'
      open.style.fontSize = '10.5px'
      open.textContent = 'Open in canvas'
      open.addEventListener('click', () => am.onOpen?.())
      bar.appendChild(open)
    }
    box.insertBefore(bar, box.firstChild)
  } else {
    if (lang) {
      const badge = document.createElement('span')
      badge.className = 'm-badge'
      badge.textContent = lang
      badge.style.position = 'absolute'
      badge.style.top = '6px'
      badge.style.left = '12px'
      wrap.appendChild(badge)
      box.style.paddingTop = '26px'
    }
    // row 24 (§2.2/§2.3): the top-right controls sit in one flex row so an
    // html block can carry 'Open in canvas' next to Copy without overlap
    const controls = document.createElement('span')
    controls.style.position = 'absolute'
    controls.style.top = '6px'
    controls.style.right = '6px'
    controls.style.display = 'flex'
    controls.style.alignItems = 'center'
    controls.style.gap = '6px'
    if (extra?.noControls) {
      wrap.appendChild(box)
      return wrap
    }
    if (lang && lang.toLowerCase() === 'html' && !extra?.noOpen && artifactHooks?.openHtmlCode) {
      const open = document.createElement('button')
      open.className = 'act act-ico-canvas'
      open.type = 'button'
      open.title = 'Open this html block in the canvas'
      open.style.padding = '2px 8px'
      open.style.fontSize = '10.5px'
      open.textContent = 'Open in canvas'
      open.addEventListener('click', () => artifactHooks?.openHtmlCode?.(text))
      controls.appendChild(open)
    }
    controls.appendChild(makeCopyButton(text))
    if (extra?.download) controls.appendChild(makeDownloadButton(extra.download))
    if (extra?.showAll) controls.appendChild(makeShowAllButton(box))
    wrap.appendChild(controls)
  }
  wrap.appendChild(box)
  return wrap
}

/** The Copy button (row 42 part 11: the existing small-button look, .act):
    writes the raw text and shows the short 'Copied' state. Shared by the
    plain code block's overlay controls and the code artifact's top bar (row
    45 part 6 owner fix). */
function makeCopyButton(text: string): HTMLButtonElement {
  const copy = document.createElement('button')
  // owner 2026-12-18: the glyph rides on a CSS class, so the Copied/Copy
  // textContent rewrite never eats it
  copy.className = 'act act-ico-copy'
  copy.type = 'button'
  copy.title = 'Copy'
  copy.setAttribute('aria-label', 'Copy code')
  copy.style.padding = '3px 9px'
  copy.style.fontSize = '10.5px'
  copy.textContent = 'Copy'
  let copyTimer: ReturnType<typeof setTimeout> | null = null
  copy.addEventListener('click', () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(text)
        notify('Code copied to clipboard')
        // row 42 part 11: the short Copied state, back to Copy after 1.2s
        copy.textContent = 'Copied'
        if (copyTimer !== null) clearTimeout(copyTimer)
        copyTimer = setTimeout(() => { copy.textContent = 'Copy' }, 1200)
      } catch {
        notify('Could not copy to clipboard', '!')
      }
    })()
  })
  return copy
}

/** The Download button of a code block / artifact (row 42 part 10). */
function makeDownloadButton(download: () => void): HTMLButtonElement {
  const dl = document.createElement('button')
  dl.className = 'act act-ico-dl'
  dl.type = 'button'
  dl.title = 'Download'
  dl.setAttribute('aria-label', 'Download code')
  dl.style.padding = '3px 9px'
  dl.style.fontSize = '10.5px'
  dl.textContent = 'Download'
  dl.addEventListener('click', () => download())
  return dl
}

/**
 * The Show all / Show less toggle (row 42 part 10). Owner fix (2026-12-15):
 * the button shows ONLY when the content is actually taller than the cap -
 * a short block hides nothing, so there is nothing to show. The cap is read
 * from the computed max-height (the .codebox cap) at the first measurement,
 * while the box is still at its default. Visibility re-measures after render
 * and on resize (the ResizeObserver fires on every box size change, and the
 * window resize reflows the box): scrollHeight is the full content height in
 * both the capped and the expanded state, so one comparison covers both.
 */
/** Review 1 F5: the Show all buttons' re-measure, for a view switch that
    shows or hides their box (a box hidden from the start never gets a
    ResizeObserver callback, so the toggle re-measures it itself). */
const showAllSyncs = new WeakMap<HTMLButtonElement, () => void>()

function makeShowAllButton(box: HTMLElement): HTMLButtonElement {
  const all = document.createElement('button')
  all.className = 'act'
  all.type = 'button'
  all.title = 'Show all'
  all.setAttribute('aria-label', 'Show all code')
  all.style.padding = '3px 9px'
  all.style.fontSize = '10.5px'
  all.textContent = 'Show all'
  all.addEventListener('click', () => {
    const capped = box.style.maxHeight !== 'none'
    box.style.maxHeight = capped ? 'none' : ''
    all.textContent = capped ? 'Show less' : 'Show all'
  })
  let capPx = 0
  const sync = (): void => {
    // review 1 F5: a box that is not rendered (the html/svg artifact in its
    // Preview view, or not attached yet) hides nothing the user can see - no
    // Show all either, and its cap is read only once it is rendered
    if (box.getClientRects().length === 0) { all.style.display = 'none'; return }
    if (capPx === 0) capPx = parseFloat(getComputedStyle(box).maxHeight) || 260
    all.style.display = box.scrollHeight > capPx + 4 ? '' : 'none'
  }
  showAllSyncs.set(all, sync)
  // 2026-12-18: hidden until the first measurement says the block is capped,
  // so a short block never shows a Show all it does not need (the visible
  // default lasted until the first ResizeObserver callback, which a window
  // that paints no frames - hidden, minimized - can delay; row45-6k). The
  // timer measures right after the block is attached, frames or not.
  all.style.display = 'none'
  setTimeout(sync, 0)
  const ro = new ResizeObserver(() => sync())
  ro.observe(box)
  return all
}

/* ---- row 24 (§2.3): artifact cards ---- */

export interface ArtifactCardHooks {
  /** the version the card shows for a title in the current session, or null */
  versionInfo(title: string): { version: number; total: number } | null
  /** the card's Open click: meta + the fence's own text */
  openFence(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): void
  /** an ordinary html code block's 'Open in canvas' click */
  openHtmlCode(text: string): void
  /** row 42 part 10: an artifact inline block's Download click (main.ts owns
      the dialog:save + fs:write-file pair, like the canvas Download) */
  download?(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): void
  /** row 42 part 10: the html inline preview - the sandboxed
      purr-artifact:// iframe in a fixed-height box plus the Open in canvas
      button, all built by main.ts (it owns api.artifacts.serve); null when
      the preview cannot be built, and the card then keeps the code block */
  inlineHtml?(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): HTMLElement | null
  /** row 64 part 2: the card's 'Save as' click - produce a real file in the
      asked format (the hook owns the dialog + the work folder). extra
      carries the chart cards' table source (a JSON array of rows) and a
      markdown rendering of the same data; the hook picks the source per
      format (csv/xlsx take the table, the rest the markdown or the text). */
  saveAs?(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string, format: string, extra?: { tableContent?: string; markdown?: string }): void
}

/** main.ts registers this once (the setRichNotifier pattern) */
let artifactHooks: ArtifactCardHooks | null = null

export function setArtifactHooks(hooks: ArtifactCardHooks | null): void {
  artifactHooks = hooks
}

/* ---- row 45 part 6: the artifact card's Preview / Code toggle ---- */

/** The per-artifact view choice, remembered while the session is open
    (main.ts's switchSession calls clearArtifactViewModes); renderer-only
    UI state, never persisted. */
const artifactViewModes = new Map<string, 'preview' | 'code'>()

export function clearArtifactViewModes(): void {
  artifactViewModes.clear()
}

function artifactViewMode(title: string): 'preview' | 'code' {
  return artifactViewModes.get(title) ?? 'preview'
}

/** The card header name: truncated with the full name reachable (title). */
function artifactNameEl(title: string): HTMLElement {
  const name = document.createElement('b')
  name.textContent = title
  name.title = title
  name.style.minWidth = '0'
  name.style.overflow = 'hidden'
  name.style.textOverflow = 'ellipsis'
  name.style.whiteSpace = 'nowrap'
  return name
}

function artifactVersionEl(title: string): HTMLElement {
  const version = document.createElement('span')
  version.style.fontFamily = 'var(--mono)'
  version.style.fontSize = '10px'
  version.style.color = 'var(--text-3)'
  version.style.flex = 'none'
  version.textContent = artifactVersionText(title)
  return version
}

function artifactOpenButton(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): HTMLButtonElement {
  const open = document.createElement('button')
  open.className = 'act act-ico-canvas'
  open.type = 'button'
  // row 45 part 6: the card keeps ONE open control, this one (top right);
  // the inline preview's duplicate bottom button is gone
  open.textContent = 'Open in canvas'
  open.addEventListener('click', () => artifactHooks?.openFence?.(meta, text))
  return open
}

/* ---- row 64 part 2: the 'Save as' control every artifact card gets ---- */

const SAVE_AS_FORMATS: { label: string; format: string }[] = [
  { label: 'PDF', format: 'pdf' },
  { label: 'DOCX', format: 'docx' },
  { label: 'XLSX', format: 'xlsx' },
  { label: 'CSV', format: 'csv' },
  { label: 'MD', format: 'md' },
  { label: 'TXT', format: 'txt' },
  { label: 'HTML', format: 'html' },
  { label: 'JSON', format: 'json' },
]

/** The 'Save as' button plus the format row it toggles (hidden until the
    click, one .act button per format - the frozen visual language). A
    format click hands (meta, text, format, extra) to the saveAs hook and
    hides the row again, so the card keeps its shape. */
function buildSaveAsControl(
  meta: { kind: ArtifactKind; lang?: string; title: string },
  text: string,
  extra?: { tableContent?: string; markdown?: string },
): HTMLElement {
  const holder = document.createElement('span')
  holder.style.display = 'inline-flex'
  holder.style.alignItems = 'center'
  holder.style.gap = '4px'
  holder.style.flexWrap = 'wrap'
  const btn = document.createElement('button')
  btn.className = 'act act-ico-save'
  btn.type = 'button'
  btn.title = 'Save the artifact as a real file'
  btn.style.padding = '3px 9px'
  btn.style.fontSize = '10.5px'
  btn.textContent = 'Save as'
  const row = document.createElement('span')
  row.style.display = 'none'
  row.style.alignItems = 'center'
  row.style.gap = '4px'
  row.style.flexWrap = 'wrap'
  row.dataset.saveAsFormats = '1'
  for (const f of SAVE_AS_FORMATS) {
    const b = document.createElement('button')
    b.className = 'act'
    b.type = 'button'
    b.style.padding = '2px 7px'
    b.style.fontSize = '10px'
    b.textContent = f.label
    b.addEventListener('click', () => {
      row.style.display = 'none'
      artifactHooks?.saveAs?.(meta, text, f.format, extra)
    })
    row.appendChild(b)
  }
  btn.addEventListener('click', () => {
    row.style.display = row.style.display === 'none' ? 'inline-flex' : 'none'
  })
  holder.append(btn, row)
  return holder
}

/**
 * Row 45 part 6 (owner fix 2026-12-15): an svg artifact carries NO frame at
 * all - the image sits directly on the chat background (no border, no card
 * background, no inner panel) with one small toolbar row above it: name,
 * kind and version muted, then Preview/Code, Open in canvas, Download SVG,
 * Download PNG. The html and code artifacts keep ONE frame each (the
 * preview iframe / the code block, buildArtifactCard below); nothing nests
 * inside any of them. The wrap carries a data-aimg attribute (not a class:
 * the frozen-visual-language guard in test-rich-render.mjs pins the class
 * names of this module) so the runtime checks can find it.
 */
function buildSvgArtifactWrap(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.dataset.aimg = '1'
  wrap.style.margin = '10px 0'
  const bar = document.createElement('div')
  bar.style.display = 'flex'
  bar.style.alignItems = 'center'
  bar.style.gap = '8px'
  bar.style.flexWrap = 'wrap'
  bar.style.marginBottom = '6px'
  bar.appendChild(artifactNameEl(meta.title))
  const kind = document.createElement('span')
  kind.textContent = meta.kind
  kind.style.fontSize = '10.5px'
  kind.style.color = 'var(--text-3)'
  kind.style.flex = 'none'
  bar.appendChild(kind)
  bar.appendChild(artifactVersionEl(meta.title))
  const spacer = document.createElement('span')
  spacer.style.flex = '1'
  bar.appendChild(spacer)
  wrap.appendChild(bar)
  // the safe inline path stays: sanitizeSvg then the DOMParser gate; a
  // rejected markup degrades to the source alone (frameless like the rest)
  const clean = sanitizeSvg(text)
  const svg = clean ? parseSanitizedSvg(clean) : null
  const codeEl = buildCodeBlock(text, 'xml', {
    download: () => artifactHooks?.download?.(meta, text),
    showAll: true,
    noOpen: true,
    flat: true,
  })
  if (!svg) {
    bar.appendChild(buildSaveAsControl(meta, text))
    bar.appendChild(artifactOpenButton(meta, text))
    bar.appendChild(buildDownloadSvgButton(() => text))
    wrap.appendChild(codeEl)
    return wrap
  }
  // the image fills the width, the aspect stays (viewBox), and the height
  // caps around 520px - no background box of its own
  svg.style.display = 'block'
  svg.style.width = '100%'
  svg.style.height = 'auto'
  svg.style.maxHeight = '520px'
  const bPreview = document.createElement('button')
  bPreview.className = 'act act-ico-eye'
  bPreview.type = 'button'
  bPreview.textContent = 'Preview'
  const bCode = document.createElement('button')
  bCode.className = 'act act-ico-code'
  bCode.type = 'button'
  bCode.textContent = 'Code'
  bar.append(bPreview, bCode, buildSaveAsControl(meta, text), artifactOpenButton(meta, text), buildDownloadSvgButton(() => text), buildDownloadPngButton(svg))
  wrap.appendChild(svg)
  wrap.appendChild(codeEl)
  const apply = (mode: 'preview' | 'code'): void => {
    artifactViewModes.set(meta.title, mode)
    bPreview.classList.toggle('primary', mode === 'preview')
    bCode.classList.toggle('primary', mode === 'code')
    svg.style.display = mode === 'preview' ? 'block' : 'none'
    codeEl.style.display = mode === 'code' ? '' : 'none'
  }
  bPreview.addEventListener('click', () => apply('preview'))
  bCode.addEventListener('click', () => apply('code'))
  apply(artifactViewMode(meta.title))
  return wrap
}

/** The version text of a title ('v2/3', '' when unknown). */
function artifactVersionText(title: string): string {
  const info = artifactHooks?.versionInfo?.(title) ?? null
  return info ? `v${info.version}/${info.total}` : ''
}

/**
 * The artifact inline block (plan §2.3, row 45 part 6 + owner fixes
 * 2026-12-15): createElement/textContent only (the module's XSS rule): the
 * title and the badge are model text and never become markup. ONE frame per
 * kind:
 * - svg: NO frame at all (buildSvgArtifactWrap) - the image sits directly
 *   on the chat background with one small toolbar above it;
 * - code: NO outer card - the code block itself is the ONE frame and its
 *   top bar carries name, kind and version (muted), the language chip,
 *   then Copy, Download, Show all (only when the block is actually capped),
 *   Open in canvas;
 * - html: the preview frame is the ONE frame - a toolbar above it (name,
 *   kind and version muted, Preview/Code, Open in canvas), then the
 *   sandboxed iframe (Preview) or the code block (Code);
 * - markdown: the compact .summary-box card, header only - the canvas
 *   renders the content.
 * Frozen classes only: .summary-box, .m-badge, .act. The data-aimg /
 * data-a-html / data-a-code attributes are not classes (the frozen-
 * visual-language guard pins this module's class names) and let the runtime
 * checks find the blocks.
 */
function buildArtifactCard(meta: { kind: ArtifactKind; lang?: string; title: string }, text: string): HTMLElement {
  if (meta.kind === 'svg') return buildSvgArtifactWrap(meta, text)
  if (meta.kind === 'code') {
    // the owner fix: no outer card - the code block is the ONE frame, its
    // top bar carries the artifact meta and the controls
    const el = buildCodeBlock(text, meta.lang, {
      download: () => artifactHooks?.download?.(meta, text),
      showAll: true,
      artifactMeta: {
        title: meta.title,
        kindText: meta.kind === 'code' && meta.lang ? `code:${meta.lang}` : meta.kind,
        version: artifactVersionText(meta.title),
        onOpen: () => artifactHooks?.openFence?.(meta, text),
        // row 64 part 2: the code artifact's card IS the code block; its
        // 'Save as' control lives in the top bar like every other card's
        saveAsEl: buildSaveAsControl(meta, text),
      },
    })
    el.dataset.aCode = meta.title
    return el
  }
  if (meta.kind === 'markdown') {
    // the compact card (plan §2.3): header only, the canvas renders it
    const box = document.createElement('div')
    box.className = 'summary-box'
    const row = document.createElement('div')
    row.style.display = 'flex'
    row.style.alignItems = 'center'
    row.style.gap = '8px'
    row.appendChild(artifactNameEl(meta.title))
    const badge = document.createElement('span')
    badge.className = 'm-badge'
    badge.textContent = meta.kind
    row.appendChild(badge)
    row.appendChild(artifactVersionEl(meta.title))
    const spacer = document.createElement('span')
    spacer.style.flex = '1'
    row.appendChild(spacer)
    row.appendChild(buildSaveAsControl(meta, text))
    row.appendChild(artifactOpenButton(meta, text))
    box.appendChild(row)
    return box
  }
  // html: the preview frame is the ONE frame; the toolbar sits above it
  const wrap = document.createElement('div')
  wrap.dataset.aHtml = meta.title
  wrap.style.margin = '10px 0'
  const bar = document.createElement('div')
  bar.style.display = 'flex'
  bar.style.alignItems = 'center'
  bar.style.gap = '8px'
  bar.style.flexWrap = 'wrap'
  bar.style.marginBottom = '6px'
  bar.appendChild(artifactNameEl(meta.title))
  const kind = document.createElement('span')
  kind.textContent = meta.kind
  kind.style.fontSize = '10.5px'
  kind.style.color = 'var(--text-3)'
  kind.style.flex = 'none'
  bar.appendChild(kind)
  bar.appendChild(artifactVersionEl(meta.title))
  const spacer = document.createElement('span')
  spacer.style.flex = '1'
  bar.appendChild(spacer)
  wrap.appendChild(bar)
  const previewEl = artifactHooks?.inlineHtml?.(meta, text) ?? null
  // the code frame keeps its own edge: in Code mode it is the ONE frame.
  // Review 1 F5 (the owner addition: name/kind/version, Copy, Download,
  // Show all, Open in canvas in the top bar): the controls live in the
  // toolbar, the code frame draws none of its own
  const codeEl = buildCodeBlock(text, 'html', { noOpen: true, noControls: true })
  const codeBox = codeEl.querySelector('.codebox') as HTMLElement
  const tools = [
    makeCopyButton(text),
    makeDownloadButton(() => artifactHooks?.download?.(meta, text)),
    makeShowAllButton(codeBox),
  ]
  if (!previewEl) {
    // no preview hooks: no toggle - the code frame alone under the toolbar
    bar.append(buildSaveAsControl(meta, text), ...tools, artifactOpenButton(meta, text))
    wrap.appendChild(codeEl)
    return wrap
  }
  // the Preview / Code toggle (the existing segmented-toggle style: .act
  // buttons, .primary marks the choice), remembered per artifact while the
  // session is open
  const bPreview = document.createElement('button')
  bPreview.className = 'act act-ico-eye'
  bPreview.type = 'button'
  bPreview.textContent = 'Preview'
  const bCode = document.createElement('button')
  bCode.className = 'act act-ico-code'
  bCode.type = 'button'
  bCode.textContent = 'Code'
  bar.append(bPreview, bCode, buildSaveAsControl(meta, text), ...tools, artifactOpenButton(meta, text))
  wrap.appendChild(previewEl)
  wrap.appendChild(codeEl)
  const apply = (mode: 'preview' | 'code'): void => {
    artifactViewModes.set(meta.title, mode)
    bPreview.classList.toggle('primary', mode === 'preview')
    bCode.classList.toggle('primary', mode === 'code')
    previewEl.style.display = mode === 'preview' ? '' : 'none'
    codeEl.style.display = mode === 'code' ? '' : 'none'
    showAllSyncs.get(tools[2])?.()
  }
  bPreview.addEventListener('click', () => apply('preview'))
  bCode.addEventListener('click', () => apply('code'))
  apply(artifactViewMode(meta.title))
  return wrap
}

/**
 * Row 58 part 1 (d): the card of an artifact that is not usable - its fence
 * never closed (the answer ended inside it) or its body carries the
 * truncation marker copied from a cut history. The compact .summary-box
 * card (the markdown card's shape): name, kind, an 'incomplete' badge in
 * the warning colour, one plain sentence, and a Show source toggle over the
 * partial source (a code block, hidden at first). No Open in canvas: the
 * version is never registered. Frozen classes only; data-a-incomplete lets
 * the runtime checks find it.
 */
function buildIncompleteArtifactCard(
  meta: { kind: ArtifactKind; lang?: string; title: string },
  text: string,
  why: 'unclosed' | 'truncated',
): HTMLElement {
  const box = document.createElement('div')
  box.className = 'summary-box'
  box.dataset.aIncomplete = meta.title
  const row = document.createElement('div')
  row.style.display = 'flex'
  row.style.alignItems = 'center'
  row.style.gap = '8px'
  row.appendChild(artifactNameEl(meta.title))
  const kind = document.createElement('span')
  kind.className = 'm-badge'
  kind.textContent = meta.kind === 'code' && meta.lang ? `code:${meta.lang}` : meta.kind
  row.appendChild(kind)
  const badge = document.createElement('span')
  badge.className = 'm-badge'
  badge.textContent = 'incomplete'
  badge.style.color = 'var(--warn)'
  badge.style.borderColor = 'var(--warn)'
  row.appendChild(badge)
  const spacer = document.createElement('span')
  spacer.style.flex = '1'
  row.appendChild(spacer)
  const toggle = document.createElement('button')
  toggle.className = 'act'
  toggle.type = 'button'
  toggle.textContent = 'Show source'
  row.appendChild(toggle)
  box.appendChild(row)
  const note = document.createElement('div')
  note.style.marginTop = '6px'
  note.style.fontSize = '12px'
  note.style.color = 'var(--text-2)'
  note.textContent = why === 'unclosed'
    ? 'The answer ended before this artifact was finished, so it was not added to the canvas. Ask for it again in full.'
    : 'This artifact contains a [...truncated] marker copied from an earlier message, so it was not added to the canvas. Ask for it again in full.'
  box.appendChild(note)
  const code = buildCodeBlock(text, meta.kind === 'code' ? meta.lang : meta.kind, { noOpen: true })
  code.style.display = 'none'
  box.appendChild(code)
  toggle.addEventListener('click', () => {
    const show = code.style.display === 'none'
    code.style.display = show ? '' : 'none'
    toggle.textContent = show ? 'Hide source' : 'Show source'
  })
  return box
}

/**
 * Owner 2026-12-19: the card of an artifact the model is still writing (its
 * fence opened in the streaming tail and has not closed yet): the same
 * compact .summary-box shape as the incomplete card, with a 'writing'
 * badge in the accent colour and the line count so far instead of the
 * warning. The finished answer replaces it with the real card (or with the
 * incomplete card if the answer ended inside the fence).
 */
function buildWritingArtifactCard(
  meta: { kind: ArtifactKind; lang?: string; title: string },
  text: string,
): HTMLElement {
  const box = document.createElement('div')
  box.className = 'summary-box'
  box.dataset.aWriting = meta.title
  const row = document.createElement('div')
  row.style.display = 'flex'
  row.style.alignItems = 'center'
  row.style.gap = '8px'
  row.appendChild(artifactNameEl(meta.title))
  const kind = document.createElement('span')
  kind.className = 'm-badge'
  kind.textContent = meta.kind === 'code' && meta.lang ? `code:${meta.lang}` : meta.kind
  row.appendChild(kind)
  const badge = document.createElement('span')
  badge.className = 'm-badge'
  badge.textContent = 'writing'
  badge.style.color = 'var(--accent)'
  badge.style.borderColor = 'var(--accent)'
  row.appendChild(badge)
  box.appendChild(row)
  const note = document.createElement('div')
  note.style.marginTop = '6px'
  note.style.fontSize = '12px'
  note.style.color = 'var(--text-2)'
  const lines = text ? text.split('\n').length : 0
  note.textContent = `Writing it now, ${lines} ${lines === 1 ? 'line' : 'lines'} so far. It opens in the canvas when it is done.`
  box.appendChild(note)
  return box
}

/**
 * The DOMParser gate (plan §2.1): the sanitized markup is parsed as
 * image/svg+xml; anything the parser rejects (or a root that is not an
 * SVG element) is dropped entirely and the caller degrades the block
 * to a code block. Doctype-carrying input cannot reach here: the pure
 * sanitizer drops declarations, and importNode brings the element tree
 * only.
 */
export function parseSanitizedSvg(markup: string): SVGSVGElement | null {
  try {
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml')
    if (doc.getElementsByTagName('parsererror').length > 0) return null
    const root = doc.documentElement
    if (!root || root.nodeName.toLowerCase() !== 'svg') return null
    if (root.namespaceURI !== SVG_NS) return null
    // importNode adopts the element (namespace kept); the parser proved it
    // is the SVG root, so the cast is safe
    return document.importNode(root, true) as unknown as SVGSVGElement
  } catch {
    return null
  }
}

/** .summary-box container with the rendered svg and the two download buttons (R14) */
function buildVisualBox(svg: SVGSVGElement, markupSource: () => string): HTMLElement {
  const box = document.createElement('div')
  box.className = 'summary-box'
  svg.style.display = 'block'
  svg.style.maxWidth = '100%'
  box.appendChild(svg)
  const actions = document.createElement('div')
  actions.className = 'result-actions'
  actions.style.marginTop = '8px'
  actions.appendChild(buildDownloadSvgButton(markupSource))
  actions.appendChild(buildDownloadPngButton(svg))
  box.appendChild(actions)
  return box
}

/** The two svg download buttons (.act, the frozen small-button look), shared
    by the visual box (plain ```svg / ```chart fences) and the frameless svg
    artifact toolbar (row 45 part 6 owner fix). Downloads go through
    downloadBlob only (anchor + object URL), Electron shows its own save
    dialog; no saveDialog/writeFile IPC. */
function buildDownloadSvgButton(markupSource: () => string): HTMLButtonElement {
  const dlSvg = document.createElement('button')
  dlSvg.className = 'act'
  dlSvg.type = 'button'
  dlSvg.textContent = 'Download SVG'
  dlSvg.addEventListener('click', () => {
    downloadBlob(new Blob([markupSource()], { type: 'image/svg+xml' }), CHART_SVG_DOWNLOAD_NAME)
  })
  return dlSvg
}

function buildDownloadPngButton(svg: SVGSVGElement): HTMLButtonElement {
  const dlPng = document.createElement('button')
  dlPng.className = 'act'
  dlPng.type = 'button'
  dlPng.textContent = 'Download PNG'
  dlPng.addEventListener('click', () => {
    void (async () => {
      try {
        const blob = await svgToPngBlob(svg)
        downloadBlob(blob, CHART_PNG_DOWNLOAD_NAME)
      } catch {
        notify('Could not export the PNG', '!')
      }
    })()
  })
  return dlPng
}

/* ---- chart builder (row 64 part 1: the SVG string comes from
   src/shared/chart.ts, pure and unit-tested; this half only resolves
   the palette, parses the string and builds the card) ---- */

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * The frozen palette of the active theme, resolved at call time from
 * the CSS variables (no new colors: --accent first for the series, then
 * --text-2, --accent-soft, --warn; --border-2 grid lines; labels
 * --text-3; title --text). Literal values (not var()) so the
 * XMLSerializer export rasterizes with the same colors, and both
 * themes work because the values follow the theme's variables.
 */
function chartPalette(): ChartPalette {
  const cs = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback
  return {
    accent: read('--accent', CHART_PALETTE_FALLBACK.accent),
    accentSoft: read('--accent-soft', CHART_PALETTE_FALLBACK.accentSoft),
    text: read('--text', CHART_PALETTE_FALLBACK.text),
    text2: read('--text-2', CHART_PALETTE_FALLBACK.text2),
    text3: read('--text-3', CHART_PALETTE_FALLBACK.text3),
    border2: read('--border-2', CHART_PALETTE_FALLBACK.border2),
    warn: read('--warn', CHART_PALETTE_FALLBACK.warn),
  }
}

/**
 * The chart SVG element: shared/chart.ts builds the string (nice ticks,
 * dashed gridlines, data-tip hover labels, legend, rounded bar tops),
 * this resolves the theme palette and parses it with the same
 * DOMParser image/svg+xml gate as the sanitized ```svg fences. A parse
 * failure returns null and the card degrades to the JSON view (the
 * spec is model text and never becomes markup unvalidated).
 */
export function buildChartSvg(spec: ChartSpec): SVGSVGElement | null {
  const xml = buildChartSvgString(spec, chartPalette())
  try {
    const doc = new DOMParser().parseFromString(xml, 'image/svg+xml')
    if (doc.getElementsByTagName('parsererror').length > 0) return null
    const root = doc.documentElement
    if (!root || root.nodeName.toLowerCase() !== 'svg' || root.namespaceURI !== SVG_NS) return null
    return document.importNode(root, true) as unknown as SVGSVGElement
  } catch {
    return null
  }
}

/* ---- row 64 part 1: the chart card ---- */

/** The per-chart view choice, remembered while the session is open (the
    artifact cards' Preview/Code pattern, its own map so a chart and an
    artifact never share a key). Renderer-only UI state, never persisted. */
const chartViewModes = new Map<string, 'preview' | 'code'>()

export function clearChartViewModes(): void {
  chartViewModes.clear()
}

function chartViewMode(key: string): 'preview' | 'code' {
  return chartViewModes.get(key) ?? 'preview'
}

/** The collapsible 'Chart data' table (the row: "a collapsible 'Chart
    data' table"): one row per label, one value column per series, the
    frozen .data/.num table classes. */
function buildChartDataTable(spec: ChartSpec): HTMLElement {
  const table = document.createElement('table')
  table.className = 'data'
  const thead = document.createElement('thead')
  const htr = document.createElement('tr')
  const headCells = [spec.xLabel ?? '', ...spec.series.map((s, i) => s.name ?? `Series ${i + 1}`)]
  headCells.forEach((c, i) => {
    const th = document.createElement('th')
    th.textContent = c
    if (i > 0) th.style.textAlign = 'right'
    htr.appendChild(th)
  })
  thead.appendChild(htr)
  table.appendChild(thead)
  const tbody = document.createElement('tbody')
  spec.labels.forEach((lab, li) => {
    const tr = document.createElement('tr')
    const tdLab = document.createElement('td')
    tdLab.textContent = lab
    tr.appendChild(tdLab)
    spec.series.forEach((s) => {
      const td = document.createElement('td')
      td.className = 'num'
      td.style.textAlign = 'right'
      td.textContent = spec.unit ? `${s.values[li]} ${spec.unit}` : String(s.values[li])
      tr.appendChild(td)
    })
    tbody.appendChild(tr)
  })
  table.appendChild(tbody)
  return table
}

/**
 * The chart card (row 64 part 1): a header with the 'chart' badge, the
 * title, the Code toggle (shows the JSON) and Copy, then the SVG (the
 * card's one frame, responsive width), then the collapsible 'Chart
 * data' table. Because a chart is also usable as a canvas artifact
 * (row 64 part 1), the toolbar carries 'Open in canvas' (the rendered
 * SVG becomes an svg artifact of that title) and the Download SVG /
 * Download PNG pair of the other visual cards. Frozen classes only:
 * .summary-box is not used (the card sits directly on the bubble like
 * the frameless svg wrap), .m-badge, .act, .data, .num, .codebox via
 * buildCodeBlock; data-chart lets the runtime checks find it.
 */
function buildChartCard(spec: ChartSpec, raw: string): HTMLElement {
  const key = spec.title?.trim() || 'Chart'
  const wrap = document.createElement('div')
  wrap.dataset.chart = key
  wrap.style.margin = '10px 0'
  const bar = document.createElement('div')
  bar.style.display = 'flex'
  bar.style.alignItems = 'center'
  bar.style.gap = '8px'
  bar.style.flexWrap = 'wrap'
  bar.style.marginBottom = '6px'
  bar.appendChild(artifactNameEl(key))
  const badge = document.createElement('span')
  badge.className = 'm-badge'
  badge.textContent = 'chart'
  bar.appendChild(badge)
  const spacer = document.createElement('span')
  spacer.style.flex = '1'
  bar.appendChild(spacer)
  wrap.appendChild(bar)

  const svg = buildChartSvg(spec)
  const codeEl = buildCodeBlock(raw, 'json', { noControls: true })
  codeEl.style.display = 'none'
  const bPreview = document.createElement('button')
  bPreview.className = 'act act-ico-eye'
  bPreview.type = 'button'
  bPreview.textContent = 'Preview'
  const bCode = document.createElement('button')
  bCode.className = 'act act-ico-code'
  bCode.type = 'button'
  bCode.textContent = 'Code'
  const apply = (mode: 'preview' | 'code'): void => {
    chartViewModes.set(key, mode)
    bPreview.classList.toggle('primary', mode === 'preview')
    bCode.classList.toggle('primary', mode === 'code')
    if (svg) svg.style.display = mode === 'preview' ? 'block' : 'none'
    codeEl.style.display = mode === 'code' ? '' : 'none'
  }
  bPreview.addEventListener('click', () => apply('preview'))
  bCode.addEventListener('click', () => apply('code'))

  if (!svg) {
    // the DOMParser gate rejected the generated markup (cannot happen for
    // the pure builder's output, but the card never shows a raw failure):
    // the JSON view with the reason
    wrap.appendChild(bCode)
    wrap.appendChild(codeEl)
    codeEl.style.display = ''
    const note = document.createElement('div')
    note.style.marginTop = '6px'
    note.style.fontSize = '12px'
    note.style.color = 'var(--warn)'
    note.textContent = 'The chart could not be rendered; the JSON is shown below.'
    wrap.appendChild(note)
    bPreview.remove()
    return wrap
  }
  svg.style.display = 'block'
  svg.style.width = '100%'
  svg.style.height = 'auto'
  svg.style.maxHeight = '520px'

  // the toolbar: Preview/Code, Copy, Open in canvas, Download SVG/PNG
  bar.append(bPreview, bCode, makeCopyButton(raw))
  const svgText = (): string => new XMLSerializer().serializeToString(svg)
  if (artifactHooks) {
    const open = document.createElement('button')
    open.className = 'act'
    open.type = 'button'
    open.title = 'Open the chart in the canvas as an SVG artifact'
    open.style.padding = '3px 9px'
    open.style.fontSize = '10.5px'
    open.textContent = 'Open in canvas'
    open.addEventListener('click', () => artifactHooks?.openFence?.({ kind: 'svg', title: key }, svgText()))
    bar.appendChild(open)
  }
  bar.appendChild(buildDownloadSvgButton(svgText))
  bar.appendChild(buildDownloadPngButton(svg))
  // row 64 part 2: 'Save as' - csv/xlsx take the chart data as a table,
  // the rest a markdown rendering of the same data
  bar.appendChild(buildSaveAsControl({ kind: 'svg', title: key }, raw, {
    tableContent: chartTableContent(spec),
    markdown: chartMarkdownContent(spec),
  }))

  wrap.appendChild(svg)
  wrap.appendChild(codeEl)

  // the collapsible 'Chart data' table
  const dataTable = buildChartDataTable(spec)
  dataTable.style.display = 'none'
  const dataToggle = document.createElement('button')
  dataToggle.className = 'act'
  dataToggle.type = 'button'
  dataToggle.textContent = 'Chart data'
  dataToggle.style.marginTop = '6px'
  dataToggle.addEventListener('click', () => {
    const show = dataTable.style.display === 'none'
    dataTable.style.display = show ? '' : 'none'
    dataToggle.textContent = show ? 'Hide chart data' : 'Chart data'
  })
  wrap.appendChild(dataToggle)
  wrap.appendChild(dataTable)
  apply(chartViewMode(key))
  return wrap
}

/* ---- row 64 part 2: the chart card's 'Save as' content ---- */

/** The chart data as a JSON array of rows (the table source): the header
    row carries the x label and the series names, every label a row. */
function chartTableContent(spec: ChartSpec): string {
  const names = spec.series.map((s, i) => s.name?.trim() || `Series ${i + 1}`)
  const xName = spec.xLabel?.trim() || 'Label'
  const header = [xName, ...names]
  const rows = spec.labels.map((lab, i) => [lab, ...spec.series.map((s) => s.values[i] ?? '')])
  return JSON.stringify([header, ...rows])
}

/** The same data as a markdown pipe table (the rest of the formats). */
function chartMarkdownContent(spec: ChartSpec): string {
  const names = spec.series.map((s, i) => s.name?.trim() || `Series ${i + 1}`)
  const xName = spec.xLabel?.trim() || 'Label'
  const header = [xName, ...names]
  const rows = spec.labels.map((lab, i) => [lab, ...spec.series.map((s) => s.values[i] ?? '')])
  const lines = [`# ${spec.title?.trim() || 'Chart'}`, '', `| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`]
  for (const r of rows) lines.push(`| ${r.join(' | ')} |`)
  return lines.join('\n') + '\n'
}

/**
 * Row 64 part 1: the invalid-spec card - the JSON in a code block plus
 * the one-line reason, never a raw failure. Frozen classes only;
 * data-chart-invalid + data-chart-reason let the runtime checks find
 * it (the reason is also the element's textContent, one line).
 */
function buildInvalidChartCard(raw: string, reason: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.dataset.chartInvalid = '1'
  wrap.style.margin = '10px 0'
  const row = document.createElement('div')
  row.style.display = 'flex'
  row.style.alignItems = 'center'
  row.style.gap = '8px'
  row.style.flexWrap = 'wrap'
  const name = document.createElement('b')
  name.textContent = 'Chart'
  name.title = 'Chart'
  row.appendChild(name)
  const badge = document.createElement('span')
  badge.className = 'm-badge'
  badge.textContent = 'chart'
  row.appendChild(badge)
  const warnBadge = document.createElement('span')
  warnBadge.className = 'm-badge'
  warnBadge.textContent = 'invalid'
  warnBadge.style.color = 'var(--warn)'
  warnBadge.style.borderColor = 'var(--warn)'
  row.appendChild(warnBadge)
  const spacer = document.createElement('span')
  spacer.style.flex = '1'
  row.appendChild(spacer)
  row.appendChild(makeCopyButton(raw))
  wrap.appendChild(row)
  const note = document.createElement('div')
  note.dataset.chartReason = '1'
  note.style.marginTop = '6px'
  note.style.fontSize = '12px'
  note.style.color = 'var(--text-2)'
  note.textContent = reason
  wrap.appendChild(note)
  wrap.appendChild(buildCodeBlock(raw, 'json', { noControls: true }))
  return wrap
}

/* ---- PNG export + download ---- */

function svgSize(svg: SVGSVGElement): { w: number; h: number } {
  const vb = svg.viewBox?.baseVal
  if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height }
  const w = Number(svg.getAttribute('width')) || svg.getBoundingClientRect().width || CHART_W
  const h = Number(svg.getAttribute('height')) || svg.getBoundingClientRect().height || CHART_H
  return { w, h }
}

/**
 * XMLSerializer -> data URL -> Image -> <canvas> (native) ->
 * canvas.toBlob('image/png'), fixed 2x scale (plan §2.1). Rejects when
 * the image fails to load (the button then toasts an error).
 */
export function svgToPngBlob(svg: SVGSVGElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    try {
      const { w, h } = svgSize(svg)
      // a clone with explicit width/height gives the image a real intrinsic
      // size, so the 2x rasterization is crisp instead of the 300x150 default
      const clone = svg.cloneNode(true) as SVGSVGElement
      clone.setAttribute('width', String(w))
      clone.setAttribute('height', String(h))
      let xml = new XMLSerializer().serializeToString(clone)
      // XMLSerializer emits the namespace declaration for namespaced
      // elements; guarantee it so the data-URL image always parses as SVG
      if (!xml.includes('xmlns=')) xml = xml.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
      const img = new Image()
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(w * CHART_PNG_SCALE))
          canvas.height = Math.max(1, Math.round(h * CHART_PNG_SCALE))
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            reject(new Error('Canvas is not available'))
            return
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png')
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)))
        }
      }
      img.onerror = () => reject(new Error('The SVG image could not be loaded'))
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

/**
 * anchor + URL.createObjectURL + revoke (plan §2.1, the row's decision:
 * both Download SVG and Download PNG go through this only; Electron
 * shows its own save dialog, default names purr-chart.svg/.png).
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // the download starts synchronously on click; revoke on the next turn
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** Renders one block into the container; the one definition shared by the
 *  final render (renderRichInto) and the streaming render below (row 23). */
function renderBlockInto(container: HTMLElement, b: RichBlock): void {
  if (b.kind === 'text') {
    // row 36: line-level structures first (headings, hr, blockquotes, display
    // math); paragraphs keep the row-04 shape (blank lines separate them,
    // single newlines as <br>, inline tokens inside)
    for (const seg of parseTextLayout(b.text)) {
      if (seg.kind === 'para') {
        appendPara(container, seg.text)
      } else if (seg.kind === 'heading') {
        const h = document.createElement('h' + seg.level)
        appendInline(h, seg.text)
        container.appendChild(h)
      } else if (seg.kind === 'hr') {
        container.appendChild(document.createElement('hr'))
      } else if (seg.kind === 'quote') {
        const bq = document.createElement('blockquote')
        let buf: string[] = []
        const flushQuotePara = (): void => {
          if (!buf.length) return
          appendPara(bq, buf.join('\n'))
          buf = []
        }
        for (const l of seg.lines) {
          if (l.trim() === '') flushQuotePara()
          else buf.push(l)
        }
        flushQuotePara()
        container.appendChild(bq)
      } else {
        // display formula (row 36): monospace block, raw TeX on hover
        const el = document.createElement('code')
        el.setAttribute('data-math', 'block')
        el.setAttribute('title', seg.raw)
        el.textContent = cleanTeX(seg.raw)
        container.appendChild(el)
      }
    }
    return
  }
  if (b.kind === 'code') {
    container.appendChild(buildCodeBlock(b.text, b.lang || undefined))
    return
  }
  if (b.kind === 'artifact') {
    // row 58 part 1 (d): an incomplete artifact is a card marked so
    if (b.incomplete) {
      container.appendChild(buildIncompleteArtifactCard(b.meta, b.text, b.incomplete))
      return
    }
    // row 24 (plan §6 failure table): an over-size fence stays a code
    // block; the finalize sync toasts 'Too large for the canvas' and never
    // registers it, so the card is only for what the canvas can hold
    if (artifactByteLength(b.text) > ARTIFACT_MAX_BYTES) {
      container.appendChild(buildCodeBlock(b.text, 'artifact'))
      return
    }
    container.appendChild(buildArtifactCard(b.meta, b.text))
    return
  }
  if (b.kind === 'svg') {
    const svg = parseSanitizedSvg(b.markup)
    if (svg) {
      container.appendChild(buildVisualBox(svg, () => b.markup))
    } else {
      // DOMParser still rejects the sanitized markup: show the (inert,
      // whitelisted) markup as a code block; the raw-text degrade path
      // is the parse-time one in parseRichBlocks (sanitizeSvg null).
      container.appendChild(buildCodeBlock(b.markup))
    }
    return
  }
  if (b.kind === 'chart') {
    // row 64 part 1: the chart card (header 'chart', Code toggle, Copy,
    // title, SVG, collapsible 'Chart data' table)
    container.appendChild(buildChartCard(b.spec, b.raw))
    return
  }
  if (b.kind === 'chart-invalid') {
    // row 64 part 1: the JSON with the one-line reason, never a raw failure
    container.appendChild(buildInvalidChartCard(b.raw, b.reason))
    return
  }
  if (b.kind === 'table') {
    const table = document.createElement('table')
    table.className = 'data'
    // the header/numeric-column logic reused from the run-card table renderer
    const numericCol = (c: number): boolean =>
      b.rows.length > 0 && b.rows.every((r) => (r[c] ?? '').trim() !== '' && Number.isFinite(Number((r[c] ?? '').trim())))
    const thead = document.createElement('thead')
    const htr = document.createElement('tr')
    b.columns.forEach((c, i) => {
      const th = document.createElement('th')
      // row 47 part 2: header and cells carry the inline tokens (links,
      // code, bold), built with DOM APIs like a paragraph
      appendInline(th, c)
      if (numericCol(i)) th.style.textAlign = 'right'
      htr.appendChild(th)
    })
    thead.appendChild(htr)
    table.appendChild(thead)
    const tbody = document.createElement('tbody')
    b.rows.forEach((r) => {
      const tr = document.createElement('tr')
      r.forEach((cell, i) => {
        const td = document.createElement('td')
        appendInline(td, cell)
        if (numericCol(i)) td.className = 'num'
        tr.appendChild(td)
      })
      tbody.appendChild(tr)
    })
    table.appendChild(tbody)
    container.appendChild(table)
    return
  }
  // list
  const list = document.createElement(b.ordered ? 'ol' : 'ul')
  b.items.forEach((item) => {
    const li = document.createElement('li')
    appendInline(li, item)
    list.appendChild(li)
  })
  container.appendChild(list)
}

/**
 * Builds the whole bubble content with createElement / createElementNS /
 * textContent only (plan §2.1: NO innerHTML for model-produced content).
 * Row 23 (§2.2): the final agent answer always goes through here, also when
 * it carries only inline formatting (no hasRichBlocks gate anymore).
 */
export function renderRichInto(container: HTMLElement, text: string): void {
  container.textContent = ''
  for (const b of parseRichBlocks(text)) renderBlockInto(container, b)
}

/**
 * Row 23 (§2.2): renders one streaming snapshot - the closed fenced blocks
 * (splitStreamingBlocks) through the same block renderer. Owner 2026-12-19:
 * the open tail goes through the block renderer too, so what is being
 * written reads like the finished card (headings, tables, lists, inline
 * formatting) instead of raw markdown, with the caret at the end. Called
 * from the chunk handler at most every 150 ms.
 */
export function renderStreamingInto(container: HTMLElement, text: string): void {
  container.textContent = ''
  const { done, tail } = splitStreamingBlocks(text)
  for (const b of done) renderBlockInto(container, b)
  for (const b of parseRichBlocks(tail)) {
    // owner 2026-12-19: an artifact fence that has not closed YET is being
    // written, not cut off: it shows the writing card, and the 'incomplete'
    // card stays for a finished answer that ended inside the fence
    if (b.kind === 'artifact' && b.incomplete === 'unclosed') container.appendChild(buildWritingArtifactCard(b.meta, b.text))
    else renderBlockInto(container, b)
  }
  const caret = document.createElement('span')
  caret.className = 'caret'
  const last = container.lastElementChild
  const host = last && /^(P|LI|H[1-6]|TD|TH)$/.test(last.tagName) ? last : container
  host.appendChild(caret)
}