/* workspace: the session and project state */
import type { PermMode } from '../../../../../shared/contracts/agent'
import type { ReasoningLevel } from '../../../../../shared/modelConfig'
import type { SessionSummary } from '../../../../../shared/summary'
import type { Artifact } from '../../../../../shared/artifacts'
import type { Project } from '../../../../../shared/contracts/types'
import type { Msg } from '../../chat'
export interface Session {
  id: string
  title: string
  /** row 48 part 1: legacy - the mode was removed. Sessions persisted before
      it keep the field; it is ignored (never read, never written) and old
      sessions load fine. */
  mode?: string
  files: string[]
  messages: Msg[]
  workFolder: string | null
  /** row 02: the project this session belongs to; null/absent means General */
  projectId?: string | null
  /** row 42 part 3: legacy - the per-session permission mode. Row 58 part 2
      made the mode GLOBAL (settings.permMode); sessions persisted before
      keep the field (it seeded the global value once, from the active
      session), it is never read or written any more */
  permMode?: PermMode | null
  /** row 14: the session's reasoning choice; null/absent = Auto (resolveParams
   *  turns it into the model default at request time, or sends nothing) */
  reasoning?: ReasoningLevel | null
  /** row 29 (plan 2.4): the session summary, optional inside the session;
      the renderer owns it (main never writes the session), run notes are
      never persisted (they live for one run) */
  summary?: SessionSummary
  /** row 24 (§2.3): the session's canvas artifacts, optional (older
      persisted sessions do not carry the field; no schema bump). Same title
      -> a new version, max ARTIFACT_MAX_VERSIONS kept, one version at most
      ARTIFACT_MAX_BYTES. */
  artifacts?: Artifact[]
  /** row 43 part 2: the internal editor's open tabs, persisted per session
      (work-folder-relative paths); editorActive is the selected tab. The
      dirty state is never persisted: tabs come back clean. */
  editorTabs?: string[] | null
  editorActive?: string | null
  /** row 45 part 2: the editor's word wrap, remembered per session */
  editorWrap?: boolean
  created: number
}

export let uid = 1
export const nid = (p: string) => `${p}${uid++}`

/** row 42 part 13: advance the id counter past a persisted session's numeric
    suffix ('s7' -> uid >= 8) and past its run messages' ids, so a session or
    run created after a restart can never reuse a persisted id: two rows with
    one id made renderSessionItem highlight BOTH as active (the bug of the
    row: one session under a project, one under General). */
export function bumpUidPast(s: Session): void {
  const m = /^s(\d+)$/.exec(s.id)
  if (m) uid = Math.max(uid, Number(m[1]) + 1)
  // review 1 F4: every message id nid() hands out ('run7', 'm7', ...) shares
  // the one counter, so every persisted message id is skipped, not only runs
  for (const msg of s.messages ?? []) {
    const mid = (msg as { id?: unknown }).id
    if (typeof mid !== 'string') continue
    const rm = /^[a-z]+(\d+)$/.exec(mid)
    if (rm) uid = Math.max(uid, Number(rm[1]) + 1)
  }
}

export const state = {
  sessions: [] as Session[],
  currentId: null as string | null,
}

/* row 02: projects are owned by main (the cache in store.ts); the sidebar
   groups read the list at boot and keep it in sync after add/rename/remove.
   Collapsed groups are renderer-only UI state: never persisted. */
export let projects: Project[] = []
export const collapsedProjects = new Set<string>()
export const GENERAL_GROUP = 'general'
/* row 42 part 8: the ACTIVE project - clicking a project header selects it
   (highlighted like the active session, persisted through persistBody); New
   session and Ctrl/Cmd+N create the session inside it with the project's
   root folder as work folder. Clicking General or the active project again
   clears it. The small per-project + stays as a shortcut. */
export let activeProjectId: string | null = null
export const activeProject = (): Project | null =>
  activeProjectId === null ? null : projects.find((p) => p.id === activeProjectId) ?? null

/* row 47 part 1: the PROJECT VIEW - clicking a project header shows that
   project at once, even with no session: the main area shows its name, its
   folder and New session instead of the previous session's chat, and the
   Explorer (and source control) show the project's folder through the
   'project:<id>' pseudo session main resolves to the project's rootFolder.
   Choosing or creating a session leaves the view. Renderer-only state,
   never persisted. */
export let projectViewId: string | null = null
export function projectViewProject(): Project | null {
  if (projectViewId === null) return null
  return projects.find((p) => p.id === projectViewId) ?? null
}

export function newSession(opts: { title?: string; files?: string[]; messages?: Msg[]; workFolder?: string | null; projectId?: string | null } = {}): Session {
  const s: Session = {
    id: nid('s'),
    title: opts.title || 'New session',
    files: opts.files || [],
    messages: opts.messages || [],
    workFolder: opts.workFolder ?? null,
    projectId: opts.projectId ?? null,
    // row 58 part 2: no per-session permission mode - the global
    // settings.permMode applies to this session like to every other
    // row 14: a new session starts at Auto (null); the model default is
    // resolved at request time, never copied into the session
    reasoning: null,
    created: Date.now(),
  }
  state.sessions.unshift(s)
  return s
}
export const cur = (): Session => state.sessions.find((s) => s.id === state.currentId) as Session

/* the module's mutable bindings are written through these (an ES import is
   read-only in the importing module) */
export function setProjects(v: Project[]): void { projects = v }
export function setActiveProjectId(v: string | null): void { activeProjectId = v }
export function setProjectViewId(v: string | null): void { projectViewId = v }
/** the next value of the shared id counter (the old inline `uid++`) */
export function takeUid(): number { return uid++ }

/** row 03: the current session's project (id + name), for the settings
    popover's memory Project chip; read lazily, projects load after boot's
    settings wiring. */
export function currentSessionProject(): { id: string; name: string } | null {
  const s = state.sessions.find((x) => x.id === state.currentId)
  if (!s || typeof s.projectId !== 'string' || !s.projectId) return null
  const p = projects.find((x) => x.id === s.projectId)
  return p ? { id: p.id, name: p.name } : null
}

/** row 25: the current session's project rootFolder (the skills block
    discovers the project skills from it); null without a project. */
export function currentSessionProjectRoot(): string | null {
  const s = state.sessions.find((x) => x.id === state.currentId)
  if (!s || typeof s.projectId !== 'string' || !s.projectId) return null
  const p = projects.find((x) => x.id === s.projectId)
  return p && typeof p.rootFolder === 'string' ? p.rootFolder : null
}
