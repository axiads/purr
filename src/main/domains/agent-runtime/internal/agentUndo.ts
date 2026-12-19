/* ============================================================
   Row 10 (continuity design §4.4 + §4.5 item 4): the
   agent:undo IPC orchestration. Pattern of sessionCompact.ts:
   validation lives here, the handler never throws, the work
   folder comes from the persisted session (never from the
   renderer), and main never writes the session itself. Every
   refusal is { ok: false, restored: 0, skipped: [],
   shellNotReverted: false, error }.
   ============================================================ */
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UndoResult } from '../../../../shared/contracts/agent'
import type { PersistedState } from '../../../../shared/contracts/types'
import { RUN_ID_PATTERN, diffRunFile, readRunFile, undoDir, undoRun } from '../../safety/index'
import { isSessionRunActive } from './loop'
import { folderApproved, getApprovals, loadState, unapprovedFolderMessage } from '../../memory/index'
import { effectiveWorkFolder } from '../../../../shared/uxFixes'

/** Run ids with an undo in progress right now (§4.5 item 4). */
const inProgress = new Set<string>()

function refusal(error: string): UndoResult {
  return { ok: false, restored: 0, skipped: [], shellNotReverted: false, error }
}

/** Row 62 part 2: the root a session's run used - the session's effective
    work folder (row 50), or the home folder for a folderless session when
    Computer access is on (the same resolution loop.ts does, so the undo
    record is found where the run wrote it). */
function sessionRunRoot(session: object, persisted: PersistedState | null | undefined): string | null {
  const effective = effectiveWorkFolder(session as { workFolder?: unknown; projectId?: unknown }, persisted?.projects ?? [])
  if (effective !== null) return effective
  const settings = persisted?.settings
  if (settings !== null && settings !== undefined && typeof settings === 'object' && (settings as { computerAccess?: unknown }).computerAccess === true) {
    return homedir()
  }
  return null
}

/**
 * The agent:undo decision. Order of the refusals (§4.5 item 4): invalid
 * runId or sessionId (before any fs access), unknown session, session
 * without a work folder, work folder missing, no manifest for that run, a
 * run of that session active, an undo of the same run already in progress;
 * 'already undone' comes from undoRun itself. Never throws.
 */
export async function handleUndoRequest(req: unknown): Promise<UndoResult> {
  try {
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
    const runId = typeof r.runId === 'string' ? r.runId : ''
    const sessionId = typeof r.sessionId === 'string' ? r.sessionId : ''
    // the runId names a folder on disk: an id that is not a purr run id (or
    // could point at ../) is refused BEFORE any fs access (§7)
    if (!RUN_ID_PATTERN.test(runId)) return refusal('Invalid undo request.')
    if (!sessionId) return refusal('Invalid undo request.')

    const persisted = await loadState()
    const session = (persisted?.sessions ?? [])
      .find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
    if (!session) return refusal('Unknown session.')
    // row 50 (owner addition 4): session.workFolder ?? the project's folder;
    // row 62 part 2: the home folder for a folderless session with Computer
    // access on
    const workFolder = sessionRunRoot(session as object, persisted)
    if (typeof workFolder !== 'string' || !workFolder) return refusal('This session has no work folder.')
    // row 59 part 2: a folder main never approved is never touched
    if (!folderApproved(workFolder, getApprovals())) return refusal(unapprovedFolderMessage(workFolder))
    let folderExists = false
    try {
      const st = await fs.stat(workFolder)
      folderExists = st.isDirectory()
    } catch {
      folderExists = false
    }
    if (!folderExists) return refusal('The work folder no longer exists.')
    try {
      await fs.access(join(undoDir(workFolder, runId), 'manifest.json'))
    } catch {
      return refusal('No undo record for this run.')
    }
    if (isSessionRunActive(sessionId)) return refusal('Wait for the current run to finish.')
    if (inProgress.has(runId)) return refusal('An undo is already in progress for this run.')

    inProgress.add(runId)
    try {
      return await undoRun(workFolder, runId)
    } finally {
      inProgress.delete(runId)
    }
  } catch {
    // never throws: every unexpected failure is a refusal, not an IPC error
    return refusal('Could not undo the changes.')
  }
}

/** Row 48 part 9a: the agent:run-diff decision. Same validation order as the
    undo (run id before any fs access, session, work folder, manifest); it
    returns the unified diff text of one changed file, or null when the run
    has no checkpoint for the path. Never throws. */
export async function handleRunDiffRequest(req: unknown): Promise<{ ok: boolean; diff: string | null; error?: string }> {
  try {
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
    const runId = typeof r.runId === 'string' ? r.runId : ''
    const sessionId = typeof r.sessionId === 'string' ? r.sessionId : ''
    const rel = typeof r.rel === 'string' ? r.rel : ''
    // the runId names a folder on disk: an id that is not a purr run id (or
    // could point at ../) is refused BEFORE any fs access (§7)
    if (!RUN_ID_PATTERN.test(runId) || !sessionId || !rel) return { ok: false, diff: null, error: 'Invalid diff request.' }
    const persisted = await loadState()
    const session = (persisted?.sessions ?? [])
      .find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
    if (!session) return { ok: false, diff: null, error: 'Unknown session.' }
    // row 50 (owner addition 4): session.workFolder ?? the project's folder;
    // row 62 part 2: the home folder for a folderless session with Computer
    // access on
    const workFolder = sessionRunRoot(session as object, persisted)
    if (typeof workFolder !== 'string' || !workFolder) return { ok: false, diff: null, error: 'This session has no work folder.' }
    if (!folderApproved(workFolder, getApprovals())) return { ok: false, diff: null, error: unapprovedFolderMessage(workFolder) }
    try {
      await fs.access(join(undoDir(workFolder, runId), 'manifest.json'))
    } catch {
      return { ok: false, diff: null, error: 'No undo record for this run.' }
    }
    const diff = await diffRunFile(workFolder, runId, rel)
    return { ok: true, diff }
  } catch {
    return { ok: false, diff: null, error: 'Could not read the diff.' }
  }
}
/** Owner 2026-12-19: a file the run wrote, as text for the canvas of a
    folder-less chat (agent:run-file). The same checks as the diff request:
    a purr run id, the persisted session, its run root approved; the read
    itself is readRunFile's (the run's manifest, containment, size, text). */
export async function handleRunFileRequest(req: unknown): Promise<{ ok: boolean; text: string | null; error?: string }> {
  try {
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
    const runId = typeof r.runId === 'string' ? r.runId : ''
    const sessionId = typeof r.sessionId === 'string' ? r.sessionId : ''
    const rel = typeof r.rel === 'string' ? r.rel : ''
    if (!RUN_ID_PATTERN.test(runId) || !sessionId || !rel) return { ok: false, text: null, error: 'Invalid file request.' }
    const persisted = await loadState()
    const session = (persisted?.sessions ?? [])
      .find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
    if (!session) return { ok: false, text: null, error: 'Unknown session.' }
    const workFolder = sessionRunRoot(session as object, persisted)
    if (typeof workFolder !== 'string' || !workFolder) return { ok: false, text: null, error: 'This session has no work folder.' }
    if (!folderApproved(workFolder, getApprovals())) return { ok: false, text: null, error: unapprovedFolderMessage(workFolder) }
    const res = await readRunFile(workFolder, runId, rel)
    return res.ok ? { ok: true, text: res.text } : { ok: false, text: null, error: res.error }
  } catch {
    return { ok: false, text: null, error: 'The file could not be read.' }
  }
}
