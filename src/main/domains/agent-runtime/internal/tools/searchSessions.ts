/* ============================================================
   search_sessions (row 90): the read-only search over earlier
   sessions - the place for what memory refuses (earlier work,
   finished tasks, names, past designs). Every session, not
   destructive, no confirmation (like list_facts). It scans the
   persisted sessions (purr-data.json) on loadState(); a linear
   scan is fine, no index. runSessionSearch is pure (no I/O), so the
   unit checks drive it with a fixed state; searchSessions is the
   tool wrapper that loads the store.
   ============================================================ */
import { loadState } from '../../../memory/index'
import { foldText } from '../../../../../shared/foldText'
import { type ContainmentContext } from '../../../safety/index'
import { type ToolResult } from './common'

/** the query is 2-200 chars; the limit is 1-5, default 3 */
const SEARCH_QUERY_MIN = 2
const SEARCH_QUERY_MAX = 200
const SEARCH_LIMIT_DEFAULT = 3
const SEARCH_LIMIT_MAX = 5
/** a snippet is ±150 chars around a match; at most 2 per hit */
const SEARCH_SNIPPET_RADIUS = 150
const SEARCH_SNIPPETS_PER_HIT = 2
/** the whole observation never exceeds this */
const SEARCH_TOTAL_MAX_CHARS = 3000

interface SearchMessage {
  role: 'user' | 'agent'
  text: string
}

interface SearchSession {
  id: string
  title: string
  created: number
  projectId: string | null
  messages: SearchMessage[]
}

/** The kind: 'text' messages of roles user and agent - what is searchable. */
function textMessages(raw: unknown): SearchMessage[] {
  if (!Array.isArray(raw)) return []
  const out: SearchMessage[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const mm = m as { role?: unknown; kind?: unknown; text?: unknown }
    if (mm.kind !== 'text') continue
    if (mm.role !== 'user' && mm.role !== 'agent') continue
    if (typeof mm.text === 'string' && mm.text.trim()) out.push({ role: mm.role, text: mm.text })
  }
  return out
}

function normalizeSessions(raw: unknown): SearchSession[] {
  if (!Array.isArray(raw)) return []
  const out: SearchSession[] = []
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue
    const ss = s as { id?: unknown; title?: unknown; created?: unknown; projectId?: unknown; messages?: unknown }
    if (typeof ss.id !== 'string' || !ss.id) continue
    const title = typeof ss.title === 'string' && ss.title.trim() ? ss.title.trim() : 'Untitled session'
    const created = typeof ss.created === 'number' && Number.isFinite(ss.created) ? ss.created : 0
    const projectId = typeof ss.projectId === 'string' && ss.projectId ? ss.projectId : null
    out.push({ id: ss.id, title, created, projectId, messages: textMessages(ss.messages) })
  }
  return out
}

function dayOf(created: number): string {
  if (!Number.isFinite(created) || created <= 0) return 'unknown date'
  try {
    return new Date(created).toISOString().slice(0, 10)
  } catch {
    return 'unknown date'
  }
}

/** One hit's snippets: up to SEARCH_SNIPPETS_PER_HIT windows of ±150 chars
    around a match, each prefixed 'user:' or 'agent:'. The match position is
    found on the folded text; the window is cut from the original (folding is
    length-preserving for the Latin scripts purr sees, and the window is a
    display heuristic anyway). */
function snippetsFor(messages: { role: 'user' | 'agent'; text: string; folded: string }[], terms: string[]): string[] {
  const snippets: string[] = []
  for (const m of messages) {
    if (snippets.length >= SEARCH_SNIPPETS_PER_HIT) break
    if (!terms.some((t) => m.folded.includes(t))) continue
    let at = -1
    let atLen = 0
    for (const t of terms) {
      const i = m.folded.indexOf(t)
      if (i >= 0 && (at === -1 || i < at)) { at = i; atLen = t.length }
    }
    if (at === -1) continue
    const start = Math.max(0, at - SEARCH_SNIPPET_RADIUS)
    // the window ends past the term matched AT `at` (not necessarily terms[0]):
    // a longer earliest match must not be clipped mid-word
    const end = Math.min(m.text.length, at + SEARCH_SNIPPET_RADIUS + atLen)
    const snippet = m.text.slice(start, end).replace(/\s+/g, ' ').trim()
    if (snippet) snippets.push(`${m.role}: ${snippet}`)
  }
  return snippets
}

/**
 * The pure search (row 90): given the persisted state, the current session id
 * and the tool args, the observation. A session matches when EVERY query term
 * occurs in it (both sides folded: lowercase, NFD, combining marks removed);
 * the current session is skipped; only kind: 'text' messages of roles user and
 * agent are searched. Hits rank by the number of matching messages, then by
 * recency. Throws on an invalid query or limit (executeTool turns it into an
 * error observation).
 */
export function runSessionSearch(
  persisted: { sessions?: unknown; projects?: unknown } | null,
  currentId: string,
  args: Record<string, unknown>,
): ToolResult {
  const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
  if (query.length < SEARCH_QUERY_MIN || query.length > SEARCH_QUERY_MAX) {
    throw new Error(`Missing or invalid argument "query": ${SEARCH_QUERY_MIN}-${SEARCH_QUERY_MAX} chars`)
  }
  let limit = SEARCH_LIMIT_DEFAULT
  if (args['limit'] !== undefined && args['limit'] !== null) {
    const n = Number(args['limit'])
    if (!Number.isInteger(n) || n < 1 || n > SEARCH_LIMIT_MAX) {
      throw new Error(`Invalid argument "limit": an integer 1-${SEARCH_LIMIT_MAX}`)
    }
    limit = n
  }
  const terms = foldText(query).split(/\s+/).filter((t) => t.length > 0)
  if (terms.length === 0) {
    throw new Error(`Missing or invalid argument "query": ${SEARCH_QUERY_MIN}-${SEARCH_QUERY_MAX} chars`)
  }

  const sessions = normalizeSessions(persisted?.sessions)
  const projects = Array.isArray(persisted?.projects) ? persisted.projects : []

  interface Hit {
    session: SearchSession
    matchCount: number
    snippets: string[]
  }
  const hits: Hit[] = []
  for (const s of sessions) {
    // the current session is never a result: the agent is living it
    if (s.id === currentId) continue
    const foldedMsgs = s.messages.map((m) => ({ role: m.role, text: m.text, folded: foldText(m.text) }))
    const joined = foldedMsgs.map((m) => m.folded).join('\n')
    // a session matches when EVERY query term occurs in it
    if (!terms.every((t) => joined.includes(t))) continue
    // rank input: the number of messages that contain at least one term
    const matchCount = foldedMsgs.filter((m) => terms.some((t) => m.folded.includes(t))).length
    hits.push({ session: s, matchCount, snippets: snippetsFor(foldedMsgs, terms) })
  }
  // rank by the number of matching messages, then by recency
  hits.sort((a, b) => b.matchCount - a.matchCount || b.session.created - a.session.created)
  const top = hits.slice(0, limit)

  if (top.length === 0) {
    return { ok: true, observation: `No earlier session matches "${query}".` }
  }

  const projectName = (projectId: string | null): string => {
    if (!projectId) return 'General'
    const p = projects.find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === projectId)
    const name = p && typeof (p as { name?: unknown }).name === 'string' ? (p as { name: string }).name.trim() : ''
    return name || 'General'
  }

  const header = `Earlier sessions matching "${query}" (${top.length}):`
  const lines = [header]
  let used = header.length
  top.forEach((hit, i) => {
    const head = `${i + 1}. "${hit.session.title}" (${dayOf(hit.session.created)}) - ${projectName(hit.session.projectId)}`
    const block = [head, ...hit.snippets.map((s) => `   ${s}`)]
    const blockLen = block.join('\n').length
    // the total cap: a hit block that would push past it is not added (the
    // first hit always is, so the answer is never empty)
    if (lines.length > 1 && used + 1 + blockLen > SEARCH_TOTAL_MAX_CHARS) return
    lines.push(...block)
    used += 1 + blockLen
  })
  return { ok: true, observation: lines.join('\n') }
}

/** The tool wrapper: loads the persisted store, then the pure search. */
export async function searchSessions(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const persisted = await loadState()
  const currentId = typeof ctx.sessionId === 'string' ? ctx.sessionId : ''
  return runSessionSearch(persisted, currentId, args)
}