/* ============================================================
   Row 59 part 2 (row 57 decision 2, owner follow-up of
   2026-12-16): main's own record of the folders and files the
   user approved.

   Before row 59 the read gate (row 57 part 5a) and the write
   gate (row 55) trusted the work folders, project roots and
   attached files of the persisted state, which the renderer
   writes itself (store:save, projects:add): a compromised
   renderer could widen its own roots. From row 59 an approval
   comes only from a main-side user action: the folder dialog
   (fs:pick-folder, projects:pick), the open-files dialog
   (fs:pick-files) and a real drop the preload reports
   (fs:approve-dropped). The record is a main-owned section of
   the store (store.ts writes it from its own cache, never from
   a store:save payload) and the persisted state counts only
   where it meets this record.

   Migration: a file written before row 59 has no record. Its
   first load approves everything the state already references
   (the owner loses nothing), once: the 'approvals-v1' marker
   lands in migrations and every later write by main carries it,
   so a session that a later store:save adds never gets the
   same treatment.

   Pure: no electron, no fs. Paths are compared lexically after
   resolve(); the gates add the real-path containment.
   ============================================================ */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { effectiveWorkFolder } from '../../../../shared/uxFixes'
import { crossesProtected } from '../../safety/index'

export const MIGRATION_APPROVALS = 'approvals-v1'

/** Upper bounds of the record (oldest dropped first). */
export const MAX_APPROVED_ROOTS = 2000
export const MAX_APPROVED_FILES = 5000

export interface Approvals {
  /** folders the folder dialog returned (work folders, project roots, models folder, skill sources) */
  roots: string[]
  /** files the open dialog returned or the user dropped (exact paths) */
  files: string[]
}

export function emptyApprovals(): Approvals {
  return { roots: [], files: [] }
}

function absList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of raw) {
    if (typeof p !== 'string' || p === '' || !isAbsolute(p)) continue
    const abs = resolve(p)
    if (seen.has(abs)) continue
    seen.add(abs)
    out.push(abs)
  }
  return out.length > max ? out.slice(out.length - max) : out
}

/** The record as found in the file: absolute, resolved, unique, bounded. */
export function normalizeApprovals(raw: unknown): Approvals {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return { roots: absList(r.roots, MAX_APPROVED_ROOTS), files: absList(r.files, MAX_APPROVED_FILES) }
}

/** p is root itself or lies below it (lexical, after resolve). */
export function withinOrEqual(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p))
  if (rel === '') return true
  return !(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
}

/** Row 62 review: the protected folders (safety domain, the platform
    defaults plus the user's list). The store registers the provider; until
    then (pure unit use) nothing is protected. */
let protectedProvider: () => readonly string[] = () => []
export function setProtectedProvider(fn: () => readonly string[]): void {
  protectedProvider = fn
}

/** An approved root covers p: p is the root or lies below it, and no
    protected folder lies between them (row 62 review: approving home, or
    any folder above ~/.ssh, never approves ~/.ssh; a folder the user picked
    inside a protected one stays approved). */
function rootCovers(root: string, p: string, prot: readonly string[]): boolean {
  return withinOrEqual(root, p) && !crossesProtected(root, p, prot)
}

/** A folder the user approved: an approved root or a folder inside one. */
export function folderApproved(folder: unknown, a: Approvals): boolean {
  if (typeof folder !== 'string' || folder === '' || !isAbsolute(folder)) return false
  const prot = protectedProvider()
  return a.roots.some((r) => rootCovers(r, folder, prot))
}

/** A file the user approved: picked/dropped (exact) or inside an approved root. */
export function fileApproved(file: unknown, a: Approvals): boolean {
  if (typeof file !== 'string' || file === '' || !isAbsolute(file)) return false
  const abs = resolve(file)
  if (a.files.includes(abs)) return true
  const prot = protectedProvider()
  return a.roots.some((r) => rootCovers(r, abs, prot))
}

export interface StateRefs {
  /** effective work folders of the sessions and the project roots */
  folders: string[]
  /** files attached to the sessions */
  files: string[]
  /** other folders the state names (settings.modelsDir) */
  extraFolders: string[]
  /** row 62 review: the home folder while the Computer access switch is on;
      kept apart so pruning keeps it but the one-time migration never
      approves it (only the switch's own transition records it) */
  switchFolders: string[]
}

/** Every folder and file a persisted state references. */
export function stateRefs(state: unknown): StateRefs {
  const st = state && typeof state === 'object' ? (state as Record<string, unknown>) : {}
  const projects = Array.isArray(st.projects) ? st.projects : []
  const folders: string[] = []
  const files: string[] = []
  for (const s of Array.isArray(st.sessions) ? st.sessions : []) {
    if (!s || typeof s !== 'object') continue
    const f = effectiveWorkFolder(s as { workFolder?: unknown; projectId?: unknown }, projects)
    if (f && isAbsolute(f)) folders.push(resolve(f))
    const attached = (s as { files?: unknown }).files
    if (Array.isArray(attached)) for (const a of attached) if (typeof a === 'string' && a !== '' && isAbsolute(a)) files.push(resolve(a))
  }
  for (const p of projects) {
    const root = p && typeof p === 'object' ? (p as { rootFolder?: unknown }).rootFolder : null
    if (typeof root === 'string' && root !== '' && isAbsolute(root)) folders.push(resolve(root))
  }
  const extraFolders: string[] = []
  const settings = st.settings && typeof st.settings === 'object' ? (st.settings as Record<string, unknown>) : {}
  if (typeof settings.modelsDir === 'string' && settings.modelsDir !== '' && isAbsolute(settings.modelsDir)) extraFolders.push(resolve(settings.modelsDir))
  // row 62 part 2: with Computer access on, a folderless session runs with
  // the home folder as its root; the home folder counts as a referenced
  // folder, so the approval the switch recorded survives the start-of-process
  // pruning (pruneApprovals keeps a root while it holds a referenced folder)
  const switchFolders: string[] = []
  if (settings.computerAccess === true) {
    const home = homedir()
    if (isAbsolute(home)) switchFolders.push(resolve(home))
  }
  return { folders, files, extraFolders, switchFolders }
}

/** The one-time migration: everything the pre-row-59 state references
    becomes approved, on top of whatever record the file already has. */
export function migrateApprovals(state: unknown, existing: Approvals): Approvals {
  const refs = stateRefs(state)
  return normalizeApprovals({
    roots: [...existing.roots, ...refs.folders, ...refs.extraFolders],
    files: [...existing.files, ...refs.files],
  })
}

/** Start-of-process pruning: an approval nothing references any more
    (a deleted session, a closed folder, a pick never saved) is dropped,
    so the record stays bounded by what the state uses. A root is kept
    while it holds a referenced folder or file; a file while a session
    attaches it. Never adds anything. */
export function pruneApprovals(a: Approvals, state: unknown): Approvals {
  const refs = stateRefs(state)
  const usedFolders = [...refs.folders, ...refs.extraFolders, ...refs.switchFolders]
  const roots = a.roots.filter((r) => usedFolders.some((f) => withinOrEqual(r, f)) || refs.files.some((f) => withinOrEqual(r, f)))
  const fileSet = new Set(refs.files)
  const files = a.files.filter((f) => fileSet.has(f))
  return { roots, files }
}

/** The clear refusal for a session or project whose folder main never approved. */
export function unapprovedFolderMessage(folder: string): string {
  return `This folder was not chosen in purr's folder picker, so purr does not read or write it: ${folder.slice(0, 160)}. Use Choose folder to pick it.`
}

/** Thrown where a session's folder is needed and main never approved it. */
export class UnapprovedFolderError extends Error {
  readonly unapprovedFolder = true
  constructor(folder: string) {
    super(unapprovedFolderMessage(folder))
    this.name = 'UnapprovedFolderError'
  }
}
