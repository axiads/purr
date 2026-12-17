/* ============================================================
   Row 50 (ux-fixes): the pure rules behind the owner's additions
   1-8 of 2026-12-15. Kept free of DOM and Electron so the unit
   tests (scripts/test-ux-fixes.mjs) run them under plain Node and
   so main and the renderer share one definition.
   ============================================================ */

/* ---------------- item 4: the effective work folder ---------------- */

interface SessionLike { workFolder?: unknown; projectId?: unknown }
interface ProjectLike { id?: unknown; rootFolder?: unknown }

/** The project a session belongs to, or null (General, or a project that
    is gone). */
function projectOf(session: SessionLike | null | undefined, projects: readonly unknown[] | null | undefined): ProjectLike | null {
  const pid = session && typeof session.projectId === 'string' && session.projectId !== '' ? session.projectId : null
  if (pid === null || !Array.isArray(projects)) return null
  const p = projects.find((x) => !!x && typeof x === 'object' && (x as ProjectLike).id === pid) as ProjectLike | undefined
  return p ?? null
}

/** Owner addition 4: the work folder a session really works in -
    `session.workFolder ?? project folder`. A project session created
    before (or without) the project's folder being copied onto it still
    works in the project's folder: the agent, the Explorer, source control
    and the top bar all go through this one rule. null = no folder. */
export function effectiveWorkFolder(session: SessionLike | null | undefined, projects: readonly unknown[] | null | undefined): string | null {
  if (!session) return null
  if (typeof session.workFolder === 'string' && session.workFolder !== '') return session.workFolder
  const p = projectOf(session, projects)
  return p && typeof p.rootFolder === 'string' && p.rootFolder !== '' ? p.rootFolder : null
}

/** Owner addition 4: fixes persisted sessions on load - a project session
    with no work folder gets its project's folder. Returns how many sessions
    changed (the caller persists when > 0). */
export function fixProjectSessionFolders(sessions: SessionLike[], projects: readonly unknown[]): number {
  let fixed = 0
  for (const s of sessions) {
    if (typeof s.workFolder === 'string' && s.workFolder !== '') continue
    const folder = effectiveWorkFolder(s, projects)
    if (folder !== null) {
      s.workFolder = folder
      fixed++
    }
  }
  return fixed
}

/* ---------------- item 3: session titles and empty sessions ---------------- */

export const NEW_SESSION_TITLE = 'New session'
/** the longest automatic title (characters, before the ellipsis) */
export const AUTO_TITLE_MAX = 40
/** the most words an automatic title keeps */
export const AUTO_TITLE_WORDS = 7

/** Owner addition 3: a short title from the first prompt - the first line,
    markdown/code marks and URLs dropped, at most AUTO_TITLE_WORDS words and
    AUTO_TITLE_MAX characters (cut at a word, '...' when cut), the first
    letter upper-case. An empty result (an image-only prompt, only a URL)
    falls back to `fallback`, never to 'New session'. */
export function sessionTitleFromPrompt(text: unknown, fallback = 'Untitled chat'): string {
  const raw = typeof text === 'string' ? text : ''
  // the first line with words (a code fence line is skipped)
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('```')) ?? ''
  let t = firstLine
    .replace(/```+/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[`*_#>[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // a leading 'please'/'can you' adds nothing to a title
  t = t.replace(/^(please|pls|hey|hi|hello|can you|could you|would you)\b[\s,]*/i, '').trim()
  if (t === '') return fallback
  const words = t.split(' ')
  let out = ''
  let cut = false
  for (let i = 0; i < words.length; i++) {
    const next = out === '' ? words[i] : `${out} ${words[i]}`
    if (i >= AUTO_TITLE_WORDS || next.length > AUTO_TITLE_MAX) { cut = true; break }
    out = next
  }
  if (out === '') {
    // one very long word
    out = words[0].slice(0, AUTO_TITLE_MAX)
    cut = words[0].length > AUTO_TITLE_MAX || words.length > 1
  }
  out = out.replace(/[\s,.;:!?-]+$/, '')
  if (out === '') return fallback
  out = out.charAt(0).toUpperCase() + out.slice(1)
  return cut ? `${out}...` : out
}

interface TitledSession { title?: unknown; messages?: unknown }

/** The title a session should carry: its own unless it is still the
    placeholder while a message exists - then the first user prompt's
    automatic title. null = keep the current title. */
export function autoTitleFor(session: TitledSession): string | null {
  const title = typeof session.title === 'string' ? session.title.trim() : ''
  const msgs = Array.isArray(session.messages) ? session.messages : []
  if (msgs.length === 0) return null
  if (title !== '' && title !== NEW_SESSION_TITLE) return null
  const firstUser = msgs.find((m) => !!m && typeof m === 'object' && (m as { role?: unknown }).role === 'user' && (m as { kind?: unknown }).kind === 'text') as { text?: unknown; images?: unknown } | undefined
  if (!firstUser) return sessionTitleFromPrompt('', 'Untitled chat')
  const hasImages = Array.isArray(firstUser.images) && firstUser.images.length > 0
  return sessionTitleFromPrompt(firstUser.text, hasImages ? 'Image question' : 'Untitled chat')
}

/** A title typed by the user (double-click rename): trimmed, one line,
    capped at 80 characters; empty = refused (null). */
export function cleanTypedTitle(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const t = text.replace(/\s+/g, ' ').trim().slice(0, 80)
  return t === '' ? null : t
}

interface EmptyCandidate { id: string; messages?: unknown; files?: unknown; projectId?: unknown; workFolder?: unknown }

/** Row 87 item 2: true when the session points at a real work folder. */
function hasWorkFolder(s: EmptyCandidate): boolean {
  return typeof s.workFolder === 'string' && s.workFolder !== ''
}

/** Owner addition 3: the session a 'New session' click (or a project's '+')
    reuses instead of stacking another empty one: an existing session with
    no messages and no attached files in the same project (null = General).
    The current session wins when it qualifies. Row 87 item 2: in General
    (projectId null) an empty session that HAS a work folder is never
    reused - the click means 'a clean chat without a folder', and reusing
    the folder-bound one would drag it along. */
export function reusableEmptySession<S extends EmptyCandidate>(sessions: readonly S[], projectId: string | null, currentId: string | null): S | null {
  const isEmpty = (s: S): boolean =>
    (!Array.isArray(s.messages) || s.messages.length === 0) &&
    (!Array.isArray(s.files) || s.files.length === 0) &&
    ((typeof s.projectId === 'string' && s.projectId !== '' ? s.projectId : null) === projectId) &&
    (projectId === null ? !hasWorkFolder(s) : true)
  const current = currentId === null ? undefined : sessions.find((s) => s.id === currentId)
  if (current && isEmpty(current)) return current
  return sessions.find(isEmpty) ?? null
}

/** Row 87 item 2: removing a project re-points its sessions to General. A
    moved session whose work folder still equals the removed project's root
    folder loses it (a General chat must not silently keep a deleted
    project's folder); a session that chose a different folder keeps its
    choice. Mutates the sessions in place; returns how many moved. */
export function repointMovedSessions<S extends { projectId?: unknown; workFolder?: unknown }>(
  sessions: readonly S[],
  projectId: string,
  rootFolder: string | null,
): number {
  let moved = 0
  for (const s of sessions) {
    if (s.projectId !== projectId) continue
    s.projectId = null
    moved++
    if (rootFolder !== null && typeof s.workFolder === 'string' && s.workFolder === rootFolder) {
      s.workFolder = null
    }
  }
  return moved
}

/* ---------------- item 5: the header's folder count ---------------- */

/** Owner addition 5: the header says what the number means, in plain words:
    the files of the work folder ('42 files in folder'); attachments are
    chips in the composer, never counted here. No folder -> ''. */
export function folderCountLabel(count: number | null, more: boolean, hasFolder: boolean): string {
  if (!hasFolder) return ''
  if (count === null) return ''
  const n = Math.max(0, Math.floor(count))
  if (more) return `${n}+ files in folder`
  return `${n} ${n === 1 ? 'file' : 'files'} in folder`
}

/* ---------------- item 6: plan steps from the real actions ---------------- */

export interface ActionPhase {
  /** steps with the same key merge (consecutive calls of one kind) */
  key: string
  label: string
}

function baseName(p: string): string {
  const parts = p.replace(/\\/g, '/').replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] || p
}

function shortText(s: string, max = 32): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}...` : t
}

const READ_TOOLS = new Set(['read_file', 'read_document', 'extract_table'])
const SCAN_TOOLS = new Set(['list_files'])
const SEARCH_TOOLS = new Set(['search_code', 'search_in_documents'])
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_report', 'export_document', 'move_file', 'rename_file'])
const RUN_TOOLS = new Set(['run_shell', 'start_process', 'process_output', 'stop_process'])

/** Owner addition 6: the stepper label of one tool call when the model sent
    no update_plan - named after the action really run ('Scan project
    files', 'Read Base.astro', 'Edit Base.astro', 'Verify changes'), never a
    static per-mode label. `afterEdit` = an edit already happened in the
    run: reading or running then is the verification. */
export function actionPhase(tool: string, args: Record<string, unknown> | null | undefined, afterEdit: boolean): ActionPhase {
  const a = args ?? {}
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string) : '')
  if (afterEdit && (READ_TOOLS.has(tool) || SCAN_TOOLS.has(tool) || SEARCH_TOOLS.has(tool) || tool === 'run_shell')) {
    return { key: 'verify', label: 'Verify changes' }
  }
  if (SCAN_TOOLS.has(tool)) return { key: 'scan', label: 'Scan project files' }
  if (SEARCH_TOOLS.has(tool)) {
    const q = str('query')
    return { key: 'search', label: q ? `Search for "${shortText(q, 24)}"` : 'Search the files' }
  }
  if (READ_TOOLS.has(tool)) {
    const p = str('path')
    return { key: 'read', label: p ? `Read ${baseName(p)}` : 'Read files' }
  }
  if (EDIT_TOOLS.has(tool)) {
    const p = str('path') || str('from') || str('to') || str('fileName')
    const verb = tool === 'export_document' ? 'Export' : tool === 'write_file' || tool === 'write_report' ? 'Write' : tool === 'move_file' ? 'Move' : tool === 'rename_file' ? 'Rename' : 'Edit'
    return { key: 'edit', label: p ? `${verb} ${baseName(p)}` : `${verb} files` }
  }
  if (RUN_TOOLS.has(tool)) {
    const c = str('command')
    if (tool === 'run_shell') return { key: 'run', label: c ? `Run ${shortText(c, 28)}` : 'Run a command' }
    if (tool === 'start_process') return { key: 'process', label: c ? `Start ${shortText(c, 28)}` : 'Start a process' }
    return { key: 'process', label: 'Check the process' }
  }
  if (tool === 'web_search') return { key: 'web', label: 'Search the web' }
  // row 63: the research helpers get their own activity labels (the same
  // 'web' key: they leave the machine like web_search does)
  if (tool === 'wikipedia_lookup') return { key: 'web', label: 'Look up on Wikipedia' }
  if (tool === 'github_search') return { key: 'web', label: 'Search GitHub' }
  if (tool === 'stackoverflow_search') return { key: 'web', label: 'Search Stack Overflow' }
  if (tool === 'fetch_url') {
    let host = ''
    try { host = new URL(str('url')).host } catch { host = '' }
    return { key: 'web', label: host ? `Read ${host}` : 'Read a web page' }
  }
  if (tool === 'remember_fact' || tool === 'forget_fact') return { key: 'memory', label: 'Update memory' }
  if (tool === 'list_facts') return { key: 'memory', label: 'Read memory' }
  if (tool === 'use_skill' || tool === 'read_skill_file') {
    const n = str('name')
    return { key: 'skill', label: n ? `Use skill ${shortText(n, 24)}` : 'Use a skill' }
  }
  return { key: `tool:${tool}`, label: `Use ${tool}` }
}

/** How a phase's label reads once several calls merged into it: 'Read 3
    files', 'Edit 2 files', 'Run 2 commands'; the single-call label
    otherwise. */
export function mergedPhaseLabel(key: string, firstLabel: string, count: number, distinctTargets: number): string {
  if (count <= 1) return firstLabel
  if (key === 'read') return distinctTargets > 1 ? `Read ${distinctTargets} files` : firstLabel
  if (key === 'edit') return distinctTargets > 1 ? `Edit ${distinctTargets} files` : firstLabel
  if (key === 'run') return `Run ${count} commands`
  if (key === 'search') return 'Search the files'
  return firstLabel
}

/* ---------------- items 1/7: the footer status pill ---------------- */

/** How long a successful request keeps the active provider 'online' when
    a status probe times out (a busy server answering a long stream often
    misses the short probe deadline). */
export const REQUEST_OK_STICKY_MS = 60 * 1000

export interface PillInput {
  /** the active provider's label ('Ollama', 'Basalt qwen4'), null = none */
  providerLabel: string | null
  /** the active provider's address: loopback -> 'Local · <label>' */
  baseUrl: string | null
  model: string | null
  /** the last probe saw the provider */
  probeOnline: boolean
  /** a request is streaming right now */
  answering: boolean
  /** the last real request on this provider: true ok, false failed, null none */
  lastRequestOk: boolean | null
  /** ms since that request ended (Infinity when none) */
  lastRequestAgeMs: number
}

export interface PillView {
  text: string
  /** the provider part alone ('Local · Ollama'), '' when none */
  where: string
  /** the model shown after it, '' when the label already names it */
  model: string
  state: 'online' | 'answering' | 'offline' | 'none'
  title: string
}

function isLoopbackHost(baseUrl: string | null): boolean {
  if (!baseUrl) return false
  try {
    const h = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '')
    return h === 'localhost' || h === '::1' || /^127\./.test(h)
  } catch {
    return false
  }
}

/** Owner addition 7: the footer pill names the REAL active provider and its
    state ('Local · Ollama', 'Basalt qwen4'), with the model unless the label
    already names it. A request that is streaming, or one that succeeded a
    moment ago, keeps it online even when the short status probe missed;
    it turns offline only when the provider really fails (the last request
    failed, or no probe and no recent success saw it). */
export function footerPill(i: PillInput): PillView {
  if (!i.providerLabel) {
    return { text: 'No model connected', where: '', model: '', state: 'none', title: 'Connect a model: click to choose or add one' }
  }
  const where = isLoopbackHost(i.baseUrl) ? `Local · ${i.providerLabel}` : i.providerLabel
  const model = i.model && !i.providerLabel.toLowerCase().includes(i.model.toLowerCase()) ? i.model : ''
  const withModel = model ? `${where} · ${model}` : where
  let state: PillView['state']
  if (i.answering) state = 'answering'
  else if (i.lastRequestOk === false && !i.probeOnline) state = 'offline'
  else if (i.probeOnline) state = 'online'
  else if (i.lastRequestOk === true && i.lastRequestAgeMs < REQUEST_OK_STICKY_MS) state = 'online'
  else state = 'offline'
  const text = state === 'offline' ? `${where} · offline` : withModel
  const title = state === 'offline'
    ? `${i.providerLabel} is not answering${i.baseUrl ? ` (${i.baseUrl})` : ''}. Click to choose another model or connection.`
    : `${i.providerLabel}${i.baseUrl ? ` (${i.baseUrl})` : ''}${i.model ? `, model ${i.model}` : ''}. Click to change.`
  return { text, where, model: state === 'offline' ? '' : model, state, title }
}
