/* ============================================================
   Conversation history for the agent loop (M5C row 08, plan
   continuity design section 1). Pure module: no node, no
   DOM; the renderer imports buildHistory (the persisted session
   shapes reduced to HistorySource) and main imports sanitizeHistory
   (the loop re-validates the untrusted payload), so both sides
   produce the same shape. History is data, never instructions
   with authority: a `system` entry never survives sanitizeHistory.
   ============================================================ */
import type { HistoryMessage } from './contracts/agent'
import type { UserInstruction } from './checkpoint'
import { truncate } from './truncate'
import {
  scanArtifactFences, isIncompleteArtifact, artifactReferenceLine, artifactSizeText,
  ARTIFACT_TITLE_MAX_CHARS, type ArtifactKind,
} from './artifacts'

/** About six user/assistant turns (plan 1.1). */
export const HISTORY_MAX_MESSAGES = 12
/** Row 58 part 1 (a): the floors of the caps (the values before row 58);
    with a known context window the caps scale up from here (historyCaps). */
export const HISTORY_MAX_CHARS_PER_MESSAGE = 1500
export const HISTORY_MAX_TOTAL_CHARS = 6000

/* ---------------- row 58 part 1: caps that scale with the window ---------------- */

/** Character sizing for history caps; token accounting uses contextPolicy. */
export const HISTORY_CHARS_PER_TOKEN = 4
/** per message: this share of the window (in chars), never below the floor */
export const HISTORY_PER_MESSAGE_WINDOW_SHARE = 0.02
/** the whole history: this share of the window (in chars), never below the floor */
export const HISTORY_TOTAL_WINDOW_SHARE = 0.15
/** ceilings, so a 1M-token window does not ship megabytes of old turns */
export const HISTORY_MAX_CHARS_PER_MESSAGE_CEIL = 32_000
export const HISTORY_MAX_TOTAL_CHARS_CEIL = 240_000
/** the full-source artifact block (part 1 b): its own cap, a share of the
    window between the floor and the ceiling; an unknown window counts as
    ARTIFACT_CONTEXT_DEFAULT_WINDOW tokens (the loop's own default) */
export const ARTIFACT_CONTEXT_MAX_CHARS = 24_000
export const ARTIFACT_CONTEXT_MIN_CHARS = 6_000
export const ARTIFACT_CONTEXT_WINDOW_SHARE = 0.25
export const ARTIFACT_CONTEXT_DEFAULT_WINDOW = 8192
/** at most this many artifacts are sent in full, newest first */
export const ARTIFACT_CONTEXT_MAX_ITEMS = 2

export interface HistoryCaps {
  perMessage: number
  total: number
  /** the full-source artifact block's own cap (chars of artifact bodies) */
  artifactChars: number
}

function validWindow(w: unknown): number | null {
  return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(n)))
}

/**
 * Row 58 part 1 (a): the history caps for a model context window (tokens).
 * Per message ~2% and the total ~15% of the window in chars, never below
 * today's 1500 / 6000 (an unknown window gives exactly those) and never
 * above the ceilings. The artifact block cap is ~25% of the window, between
 * 6000 and 24000 chars.
 */
export function historyCaps(contextWindow?: number): HistoryCaps {
  const w = validWindow(contextWindow)
  const artChars = (w ?? ARTIFACT_CONTEXT_DEFAULT_WINDOW) * HISTORY_CHARS_PER_TOKEN
  const artifactChars = clamp(artChars * ARTIFACT_CONTEXT_WINDOW_SHARE, ARTIFACT_CONTEXT_MIN_CHARS, ARTIFACT_CONTEXT_MAX_CHARS)
  if (w === null) return { perMessage: HISTORY_MAX_CHARS_PER_MESSAGE, total: HISTORY_MAX_TOTAL_CHARS, artifactChars }
  const chars = w * HISTORY_CHARS_PER_TOKEN
  return {
    perMessage: clamp(chars * HISTORY_PER_MESSAGE_WINDOW_SHARE, HISTORY_MAX_CHARS_PER_MESSAGE, HISTORY_MAX_CHARS_PER_MESSAGE_CEIL),
    total: clamp(chars * HISTORY_TOTAL_WINDOW_SHARE, HISTORY_MAX_TOTAL_CHARS, HISTORY_MAX_TOTAL_CHARS_CEIL),
    artifactChars,
  }
}

export interface HistoryOptions {
  /** the model's context window in tokens; absent = the floors */
  contextWindow?: number
}

/** What the renderer can feed in: the persisted message shapes of main.ts, reduced. */
export type HistorySource =
  | {
      kind: 'text'
      role: 'user' | 'agent'
      text: string
      /** row 49 part 2: the failed send's 'No model connected' notice - UI
          only, never conversation knowledge (buildHistory skips it) */
      noModel?: boolean
    }
  | {
      kind: 'run'
      status: 'running' | 'done' | 'stopped'
      answer?: string
      /** row 08 addendum (§2.5 item 2): the terminal non-fatal endings finish the
          card as `done` with the error text as its answer; those runs carry no
          knowledge and buildHistory skips a done run whose answer equals its error. */
      error?: string | null
      artifacts?: { path: string }[]
      /** row 40 (doc follow-ups): the digests of the documents the run read
          (max 3, as the loop returns them on its done event); buildHistory
          appends them as the `[documents read in this run: ...]` line after
          the answer and the files-written line. */
      userInstructions?: UserInstruction[]
      workingContext?: string
      docsRead?: { path: string; digest: string }[]
    }
  | { kind: 'result' }

/** Basename for the `[files written by this run: ...]` line: '/' and '\' both
    separate, the last non-empty segment wins. Exported for the session
    summary items (row 29, shared/summary.ts): the same rule, one definition. */
export function basename(p: string): string {
  const segs = p.split(/[\\/]/).filter((s) => s.length > 0)
  return segs.length > 0 ? segs[segs.length - 1] : p
}

/** Row 58 part 1 (b): one artifact sent in full, beside the history. */
export interface ArtifactContextEntry {
  kind: ArtifactKind
  lang?: string
  title: string
  /** the version number the history references name (1 = first) */
  version: number
  content: string
}

/** One HistorySource reduced to its role and text (the plan 1.1 rules), or
    null when it is not conversation knowledge. */
export function sourceToEntry(m: HistorySource): HistoryMessage | null {
  if (!m || typeof m !== 'object') return null
  if (m.kind === 'text') {
    if (m.noModel === true) return null
    const text = typeof m.text === 'string' ? m.text : ''
    if (!text.trim()) return null
    return { role: m.role === 'user' ? 'user' : 'assistant', content: text }
  }
  if (m.kind === 'run') {
    const corrections = (Array.isArray(m.userInstructions) ? m.userInstructions : []).filter((item) => item && typeof item.text === 'string').map((item) => `User correction: ${item.text}`)
    const continuity = [m.workingContext ?? '', ...corrections].filter(Boolean).join('\n')
    if (m.status !== 'done') return continuity ? { role: 'assistant', content: `Interrupted work (inspect actual state before repeating an action):\n${continuity}` } : null
    const answer = typeof m.answer === 'string' ? m.answer : ''
    if (!answer.trim()) return continuity ? { role: 'assistant', content: continuity } : null
    // §2.5 item 2: a terminal non-fatal ending finishes the card as done with
    // the error text as the answer; that text is not conversation knowledge.
    if (typeof m.error === 'string' && m.error.length > 0 && answer === m.error) return continuity ? { role: 'assistant', content: `Interrupted work:\n${continuity}` } : null
    // a finished run's answer already carries its outcome: its checkpoint JSON
    // would repeat the answer (artifact sources included, which the history
    // replaces with reference lines) on every later turn; only the user's
    // corrections travel with it
    let content = [answer, ...corrections].filter(Boolean).join('\n')
    const paths = (Array.isArray(m.artifacts) ? m.artifacts : [])
      .map((a) => (a && typeof a.path === 'string' ? basename(a.path) : ''))
      .filter((p) => p.length > 0)
    if (paths.length > 0) content += `\n[files written by this run: ${paths.join(', ')}]`
    // row 40 (doc follow-ups): the documents this run read, after the
    // answer and the files-written line; the per-message cut of
    // sanitizeHistory falls on this tail line, never on the answer
    const docs = (Array.isArray(m.docsRead) ? m.docsRead : [])
      .filter((d): d is { path: string; digest: string } =>
        !!d && typeof d.path === 'string' && typeof d.digest === 'string' && d.digest.trim().length > 0)
      .slice(0, 3)
      .map((d) => `${basename(d.path)}: ${d.digest}`)
    if (docs.length > 0) content += `\n[documents read in this run: ${docs.join('; ')}]`
    return { role: 'assistant', content }
  }
  // demo `result` messages are skipped (plan 1.1)
  return null
}

/** Row 58 part 1 (b): every ```artifact fence of a text replaced by its
    reference line. `versions` counts the complete fences per title over the
    conversation so far (mutated: a complete fence is the next version, like
    the canvas store numbers them); an incomplete fence (unclosed, or carrying
    the truncation marker) is named 'incomplete' and is no version. Returns
    the new text and the complete fences with their version. */
function replaceArtifactFences(
  text: string,
  versions: Map<string, number> | null,
): { text: string; complete: { meta: ArtifactContextEntry; }[] } {
  const spans = scanArtifactFences(text)
  if (spans.length === 0) return { text, complete: [] }
  const lines = text.split(/\r\n|\r|\n/)
  const refs: string[] = []
  const complete: { meta: ArtifactContextEntry }[] = []
  for (const f of spans) {
    const bad = isIncompleteArtifact(f)
    let version: number | undefined
    if (!bad && versions) {
      version = (versions.get(f.meta.title) ?? 0) + 1
      versions.set(f.meta.title, version)
    }
    refs.push(artifactReferenceLine(f.meta, f.content.length, version, bad))
    if (!bad) {
      complete.push({
        meta: {
          kind: f.meta.kind,
          ...(f.meta.lang !== undefined ? { lang: f.meta.lang } : {}),
          title: f.meta.title,
          version: version ?? 1,
          content: f.content,
        },
      })
    }
  }
  for (let k = spans.length - 1; k >= 0; k--) {
    lines.splice(spans[k].startLine, spans[k].endLine - spans[k].startLine + 1, refs[k])
  }
  return { text: lines.join('\n'), complete }
}

/**
 * Renderer side: the session's messages BEFORE the current prompt -> clean
 * history. Rules (plan 1.1): text user -> user, agent -> assistant, empty text
 * skipped; a done run with a non-empty answer becomes one assistant message
 * (the answer, plus the files-written line when the run wrote artifacts);
 * stopped/running runs and demo results are skipped; sanitizeHistory is
 * applied at the end, so the renderer and main produce the same shape.
 * Row 58 part 1: artifact bodies become reference lines and the caps scale
 * with opts.contextWindow (buildHistoryContext).
 */
export function buildHistory(messages: HistorySource[], opts: HistoryOptions = {}): HistoryMessage[] {
  return buildHistoryContext(messages, opts).history
}

/**
 * Row 58 part 1 (b): the history plus the artifacts the user is iterating on.
 * `messages` may start with the `coveredCount` messages a session summary
 * covers: they are never part of the history, but their artifact fences
 * still count for the version numbers and may still be the latest source.
 * In the history every ```artifact fence is replaced by its reference line
 * ('(artifact reference: svg "Title", version 3, 6.2k characters - not a
 * source)', row 64 part 3); `artifacts` lists, newest
 * first, at most ARTIFACT_CONTEXT_MAX_ITEMS titles that appear in the last
 * HISTORY_MAX_MESSAGES conversation messages, each with the full source of
 * its latest complete version. The caller sends them once, in their own
 * block (formatArtifactContextBlock after normalizeArtifactContext), so an
 * edit starts from the whole source and never from a cut history message.
 */
export function buildHistoryContext(
  messages: HistorySource[],
  opts: HistoryOptions & { coveredCount?: number } = {},
): { history: HistoryMessage[]; artifacts: ArtifactContextEntry[] } {
  const list = Array.isArray(messages) ? messages : []
  const covered = typeof opts.coveredCount === 'number' && opts.coveredCount > 0 ? Math.floor(opts.coveredCount) : 0
  const versions = new Map<string, number>()
  const out: HistoryMessage[] = []
  /** per conversation message (covered ones included): the titles it names, in order */
  const seen: { titles: string[] }[] = []
  const latest = new Map<string, ArtifactContextEntry>()
  list.forEach((m, idx) => {
    const e = sourceToEntry(m)
    if (!e) return
    const titles = scanArtifactFences(e.content).map((f) => f.meta.title)
    const r = replaceArtifactFences(e.content, versions)
    for (const c of r.complete) latest.set(c.meta.title, c.meta)
    seen.push({ titles })
    if (idx >= covered) out.push({ role: e.role, content: r.text })
  })
  // newest first: the titles named in the last HISTORY_MAX_MESSAGES messages
  const order: string[] = []
  for (const s of seen.slice(-HISTORY_MAX_MESSAGES).reverse()) {
    for (const t of [...s.titles].reverse()) if (!order.includes(t)) order.push(t)
  }
  const artifacts: ArtifactContextEntry[] = []
  for (const t of order) {
    const a = latest.get(t)
    if (a) artifacts.push({ ...a })
    if (artifacts.length >= ARTIFACT_CONTEXT_MAX_ITEMS) break
  }
  return { history: sanitizeHistory(out, opts), artifacts }
}

/** Drops leading assistant and trailing user messages (plan 1.1 rule 4): the
    first non-system message must be user, and the current prompt follows as
    user, so a trailing user message is a turn that never got an answer. */
function dropEdges(list: HistoryMessage[]): void {
  while (list.length > 0 && list[0].role === 'assistant') list.shift()
  while (list.length > 0 && list[list.length - 1].role === 'user') list.pop()
}

/**
 * Main side: validates an untrusted payload and enforces every cap again.
 * Never throws. Rules in order (plan 1.1):
 * 1. not an array -> []; non-object entries, roles outside user/assistant
 *    (a `system` entry is dropped) and non-blank/non-string contents dropped;
 * 2. each content cut to the per-message cap with the shared
 *    ' [...truncated]' marker (row 58: an ```artifact fence left in a
 *    content becomes its reference line first, so a cut never lands inside
 *    an artifact body);
 * 3. consecutive same-role messages merged with a blank line between them;
 * 4. leading assistant and trailing user messages dropped;
 * 5. the newest messages kept within HISTORY_MAX_MESSAGES and the total
 *    cap, dropping whole messages from the oldest end; rule 4 is applied
 *    again after the cut.
 * Row 58 part 1 (a): the caps come from historyCaps(opts.contextWindow):
 * without a window they are HISTORY_MAX_CHARS_PER_MESSAGE and
 * HISTORY_MAX_TOTAL_CHARS, as before.
 */
export function sanitizeHistory(raw: unknown, opts: HistoryOptions = {}): HistoryMessage[] {
  const caps = historyCaps(opts.contextWindow)
  if (!Array.isArray(raw)) return []
  // 1. filter
  const entries: HistoryMessage[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const role = (item as { role?: unknown }).role
    const content = (item as { content?: unknown }).content
    if (role !== 'user' && role !== 'assistant') continue
    if (typeof content !== 'string' || !content.trim()) continue
    entries.push({ role, content })
  }
  // 2. per-message cut (row 58: artifact bodies become references first)
  for (const e of entries) {
    if (e.content.includes('```')) e.content = replaceArtifactFences(e.content, null).text
    e.content = truncate(e.content, caps.perMessage)
  }
  // 3. merge consecutive same-role (several chat templates of small models
  // reject two user messages in a row)
  const merged: HistoryMessage[] = []
  for (const e of entries) {
    const last = merged[merged.length - 1]
    if (last && last.role === e.role) last.content += '\n\n' + e.content
    else merged.push({ role: e.role, content: e.content })
  }
  // 4. drop the edges
  dropEdges(merged)
  // 5. the caps, newest first kept, then rule 4 again
  let total = 0
  for (const e of merged) total += e.content.length
  while (merged.length > 0 && (merged.length > HISTORY_MAX_MESSAGES || total > caps.total)) {
    total -= merged[0].content.length
    merged.shift()
  }
  dropEdges(merged)
  return merged
}

/* ---------------- row 58 part 1 (b): the full-source artifact block ---------------- */

const CONTEXT_KINDS: ArtifactKind[] = ['html', 'svg', 'markdown', 'code']

/** An artifact too large for the block: named, never cut. */
export interface ArtifactContextOmitted {
  kind: ArtifactKind
  lang?: string
  title: string
  version: number
  chars: number
}

/**
 * Validates an untrusted artifact-context payload (the agent request's
 * field, re-validated in main like the history) and applies the block's own
 * cap: at most ARTIFACT_CONTEXT_MAX_ITEMS valid entries, newest first; an
 * entry whose body does not fit in what is left of
 * historyCaps(contextWindow).artifactChars is never cut (a cut source is the
 * very bug of row 58), it is listed in `omitted` and named in the block.
 * Never throws.
 */
export function normalizeArtifactContext(
  raw: unknown,
  opts: HistoryOptions = {},
): { entries: ArtifactContextEntry[]; omitted: ArtifactContextOmitted[] } {
  const entries: ArtifactContextEntry[] = []
  const omitted: ArtifactContextOmitted[] = []
  if (!Array.isArray(raw)) return { entries, omitted }
  let left = historyCaps(opts.contextWindow).artifactChars
  let taken = 0
  for (const item of raw) {
    if (taken >= ARTIFACT_CONTEXT_MAX_ITEMS) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    const kind = r.kind
    if (typeof kind !== 'string' || !CONTEXT_KINDS.includes(kind as ArtifactKind)) continue
    if (typeof r.title !== 'string' || !r.title.trim()) continue
    if (typeof r.content !== 'string' || !r.content.trim()) continue
    const title = r.title.trim().slice(0, ARTIFACT_TITLE_MAX_CHARS)
    const lang = kind === 'code' && typeof r.lang === 'string' && /^[\w+#.-]{1,32}$/.test(r.lang) ? r.lang : undefined
    const version = typeof r.version === 'number' && Number.isInteger(r.version) && r.version > 0 ? r.version : 1
    taken++
    const base = { kind: kind as ArtifactKind, ...(lang !== undefined ? { lang } : {}), title, version }
    if (r.content.length > left) {
      omitted.push({ ...base, chars: r.content.length })
      continue
    }
    left -= r.content.length
    entries.push({ ...base, content: r.content })
  }
  return { entries, omitted }
}

/** The header of the block (pinned by the tests and named by the prompts). */
export const ARTIFACT_CONTEXT_HEADER = '[Current artifact source]'

/**
 * Row 58 part 1 (b, c): the dedicated context block with the full source of
 * the artifacts the user is iterating on, plus the rule that an edit rewrites
 * the whole artifact. '' when there is nothing to send. Each body sits in an
 * ```artifact fence of its own kind and title, with more backticks than any
 * run inside the body, so it reads exactly like the answer the model writes.
 */
export function formatArtifactContextBlock(ctx: { entries: ArtifactContextEntry[]; omitted: ArtifactContextOmitted[] }): string {
  if (ctx.entries.length === 0 && ctx.omitted.length === 0) return ''
  const parts: string[] = [
    `${ARTIFACT_CONTEXT_HEADER} The earlier turns show artifacts only as short (artifact reference: ...) lines; ` +
    'below is the complete source of the latest version of the artifacts the user is working on. ' +
    'To change one, answer with the whole new version in a new ```artifact fence with the same kind and title, ' +
    'written out completely from this source and closed; never copy a reference line or a [...truncated] marker into it.',
  ]
  for (const e of ctx.entries) {
    let longest = 2
    for (const m of e.content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length)
    const ticks = '`'.repeat(longest + 1)
    const kind = e.kind === 'code' && e.lang ? `code:${e.lang}` : e.kind
    parts.push(`Version v${e.version} of "${e.title}" (${artifactSizeText(e.content.length)}):\n${ticks}artifact ${kind} ${e.title}\n${e.content}\n${ticks}`)
  }
  for (const o of ctx.omitted) {
    parts.push(
      `${artifactReferenceLine(o, o.chars, o.version)} is too large to include here in full; ` +
      'do not rebuild it from the history references.',
    )
  }
  return parts.join('\n\n')
}
