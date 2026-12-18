/* ============================================================
   Row 43 (explorer-editor): the explorer IPC orchestration.
   Pattern of agentUndo.ts: validation lives here, the handler
   never throws, the work folder comes from the persisted
   session (never from the renderer), and the renderer only
   ever sends paths relative to the work folder. Every
   refusal is a result object ({ entries: [], error } /
   { ok: false, error } / { kind: 'error' }), never an IPC throw.
   ============================================================ */
import { ipcMain, shell } from 'electron'
import type { ExplorerEntry, ExplorerReadResult, ExplorerSaveResult, GitChange } from '../../../../shared/contracts/types'
import {
  agentChangedFiles,
  explorerRunChanges,
  gitStatus,
  listExplorerDir,
  readExplorerFile,
  checkOpenDefaultPath,
  resolveOpenDefault,
  saveExplorerFile,
  setExplorerProtectedProvider,
  trashExplorerPath,
} from './explorer'
import { UnapprovedFolderError, loadState, protectedFolders } from '../../memory/index'
import { isProtectedPath, protectedBelowRoot } from '../../safety/index'
import { requireApprovedFolder } from './approvalActions'
import { parseProjectViewSessionId } from '../../../../shared/layoutUx'
import { effectiveWorkFolder } from '../../../../shared/uxFixes'
import { walkTree, explorerSearchFiles } from './codeTools'
import { assertReadAllowed } from './readAccess'
import { pdfViewUrl } from '../../../../shared/pdfView'
import { ALLOWED_EXTENSIONS } from './files'

/** The work folder of a persisted session, or null (unknown session,
    no work folder). The renderer never sends a path for it. Exported for
    row 45 part 4 (scmIpc.ts), which reads the same persisted session. */
export async function workFolderForSession(sessionId: unknown): Promise<string | null> {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const persisted = await loadState()
  // row 47 part 1: the project view (a project with no session selected)
  // asks with 'project:<id>'; the folder is the project's rootFolder from
  // main's own project list, never a path from the renderer
  const projectId = parseProjectViewSessionId(sessionId)
  if (projectId !== null) {
    const project = (persisted?.projects ?? [])
      .find((p) => !!p && typeof p === 'object' && (p as { id?: unknown }).id === projectId)
    const root = (project as { rootFolder?: unknown } | undefined)?.rootFolder
    // row 59 part 2: a folder main never approved is refused (thrown, every
    // handler turns it into its result's error)
    return requireApprovedFolder(typeof root === 'string' && root !== '' ? root : null)
  }
  const session = (persisted?.sessions ?? [])
    .find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
  if (!session) return null
  // row 50 (owner addition 4): a project session with no folder of its own
  // works in its project's folder (session.workFolder ?? project folder)
  return requireApprovedFolder(effectiveWorkFolder(session as { workFolder?: unknown; projectId?: unknown }, persisted?.projects ?? []))
}

/** row 50: the header count walks at most this many entries */
const FOLDER_COUNT_CAP = 3000

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export function regExplorer(): void {
  // row 62 review: the Explorer refuses the protected folders below its root
  setExplorerProtectedProvider(protectedFolders)
  ipcMain.handle('explorer:list', async (_ev, req: unknown): Promise<{ entries: ExplorerEntry[]; error: string | null; needsFolder?: boolean }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { entries: [], error: 'This session has no work folder.' }
      const entries = await listExplorerDir(workFolder, str(r.rel))
      return { entries, error: null }
    } catch (e) {
      // row 59 part 2: needsFolder tells the Explorer to offer Choose folder
      if (e instanceof UnapprovedFolderError) return { entries: [], error: e.message, needsFolder: true }
      return { entries: [], error: e instanceof Error ? e.message : 'The folder could not be listed.' }
    }
  })

  // row 50 (owner addition 5): the header's 'N files in folder' - the SAME
  // folder (effectiveWorkFolder) and the SAME listing the agent's list_files
  // walks (the code filter, the skip list, the documents kept), counted to
  // the end with a cap; more = the cap was reached
  ipcMain.handle('explorer:count', async (_ev, req: unknown): Promise<{ count: number | null; more: boolean }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { count: null, more: false }
      const walk = await walkTree(workFolder, {
        fileFilter: 'code',
        alsoKeep: ALLOWED_EXTENSIONS,
        sniffFiles: false,
        maxEntries: FOLDER_COUNT_CAP,
      })
      const files = walk.entries.filter((e) => e.kind === 'file').length
      return { count: files, more: walk.more > 0 }
    } catch {
      return { count: null, more: false }
    }
  })

  // owner 2026-12-18: the Explorer header's file search - main walks with
  // the row 40 skip rules; the renderer only sends the query
  ipcMain.handle('explorer:search', async (_ev, req: unknown): Promise<{ matches: string[]; error: string | null }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { matches: [], error: 'This session has no work folder.' }
      const below = protectedBelowRoot(workFolder, protectedFolders())
      const matches = await explorerSearchFiles(workFolder, str(r.query), below.length > 0 ? (full) => isProtectedPath(full, below) : undefined)
      return { matches, error: null }
    } catch (e) {
      if (e instanceof UnapprovedFolderError) return { matches: [], error: e.message }
      return { matches: [], error: e instanceof Error ? e.message : 'The search failed.' }
    }
  })

  ipcMain.handle('explorer:read', async (_ev, req: unknown): Promise<ExplorerReadResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { kind: 'error', message: 'This session has no work folder.' }
      const res = await readExplorerFile(workFolder, str(r.rel))
      // row 77: the viewer URL is main's (the protocol parses the same shape)
      if (res.kind === 'pdf') return { ...res, viewUrl: pdfViewUrl(str(r.sessionId), str(r.rel).trim()) }
      return res
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : 'The file could not be read.' }
    }
  })

  ipcMain.handle('explorer:save', async (_ev, req: unknown): Promise<ExplorerSaveResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      // row 47 part 1: the project view only browses; edits belong to a session
      if (parseProjectViewSessionId(r.sessionId) !== null) return { ok: false, error: 'Open a session to edit files.' }
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { ok: false, error: 'This session has no work folder.' }
      return await saveExplorerFile(workFolder, str(r.rel), r.content)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The save failed.' }
    }
  })

  ipcMain.handle('explorer:git-status', async (_ev, req: unknown): Promise<{ available: boolean; changes: GitChange[] } | null> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return null
      return await gitStatus(workFolder)
    } catch {
      return null
    }
  })

  ipcMain.handle('explorer:run-changes', async (_ev, req: unknown): Promise<{ changes: GitChange[] }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { changes: [] }
      const runIds = Array.isArray(r.runIds) ? r.runIds.map((x) => str(x)) : []
      // row 47 part 3 (b): the tree's letters (marks: true) come from the
      // checkpoints only outside git; the after-run tab reload still needs
      // the raw list of what the run changed, in a repository too
      return { changes: r.marks === true ? await explorerRunChanges(workFolder, runIds) : await agentChangedFiles(workFolder, runIds) }
    } catch {
      return { changes: [] }
    }
  })

  // row 77 part 3: 'Open in the default app' of a DOCX/XLSX editor tab.
  // The file is `rel` of the persisted session's work folder under the
  // Explorer containment, and only a DOCX/XLSX regular file reaches
  // shell.openPath (resolveOpenDefault). Hidden test mode opens nothing:
  // it answers the path it would open (the explorer:reveal pattern).
  ipcMain.handle('explorer:open-default', async (_ev, req: unknown): Promise<{ ok: boolean; path: string | null; error: string | null }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { ok: false, path: null, error: 'This session has no work folder.' }
      const abs = await resolveOpenDefault(workFolder, str(r.rel))
      return await openDefaultChecked(abs)
    } catch (e) {
      return { ok: false, path: null, error: e instanceof Error ? e.message : 'The file could not be opened.' }
    }
  })

  // row 77 part 3: the same action for an attached DOCX/XLSX (the chat's
  // file preview): an absolute path, so the read gate decides first (a
  // file the user picked, dropped or attached, or one inside an approved
  // work folder), then the DOCX/XLSX regular-file check
  ipcMain.handle('fs:open-default', async (_ev, path: unknown): Promise<{ ok: boolean; path: string | null; error: string | null }> => {
    try {
      if (typeof path !== 'string') return { ok: false, path: null, error: 'Invalid path.' }
      await assertReadAllowed(path)
      return await openDefaultChecked(await checkOpenDefaultPath(path))
    } catch (e) {
      return { ok: false, path: null, error: e instanceof Error ? e.message : 'The file could not be opened.' }
    }
  })

  // row 87 item 7: 'Delete' in the tree's context menu - a file or folder
  // moved to the system Trash. The work folder comes from the persisted
  // session (never a renderer path) and the rel passes the same containment
  // as every explorer path plus trashExplorerPath's own rules (no absolute
  // path, never the work folder itself). Hidden test mode trashes nothing:
  // it answers the path it would trash (the explorer:reveal pattern).
  ipcMain.handle('explorer:trash', async (_ev, req: unknown): Promise<{ ok: boolean; error: string | null; path: string | null }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      // row 47 part 1: the project view only browses; deletes belong to a session
      if (parseProjectViewSessionId(r.sessionId) !== null) return { ok: false, error: 'Open a session to delete files.', path: null }
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { ok: false, error: 'This session has no work folder.', path: null }
      return await trashExplorerPath(workFolder, str(r.rel), {
        hidden: process.env['PURR_TEST_HIDDEN'] === '1',
        trash: (abs: string) => shell.trashItem(abs),
      })
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The item could not be moved to the Trash.', path: null }
    }
  })

  // row 47 part 6: 'Reveal in file manager' on the Explorer root row. The
  // folder is the persisted session's (or the project view's) work folder,
  // never a path from the renderer. In hidden test mode nothing is opened:
  // the handler answers what it would open, so the runtime checks never
  // launch a file manager on the machine.
  ipcMain.handle('explorer:reveal', async (_ev, req: unknown): Promise<{ ok: boolean; path: string | null; error: string | null }> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return { ok: false, path: null, error: 'This session has no work folder.' }
      if (process.env['PURR_TEST_HIDDEN'] === '1') return { ok: true, path: workFolder, error: null }
      const err = await shell.openPath(workFolder)
      return err ? { ok: false, path: workFolder, error: err } : { ok: true, path: workFolder, error: null }
    } catch (e) {
      return { ok: false, path: null, error: e instanceof Error ? e.message : 'The folder could not be opened.' }
    }
  })
}
/** Row 77 part 3: the one place purr hands a document to the system's
    default app (shell.openPath); the callers checked the path first
    (resolveOpenDefault / checkOpenDefaultPath). Hidden test mode records
    instead of opening. */
export async function openDefaultChecked(abs: string): Promise<{ ok: boolean; path: string | null; error: string | null }> {
  if (process.env['PURR_TEST_HIDDEN'] === '1') {
    return { ok: true, path: abs, error: null }
  }
  const err = await shell.openPath(abs)
  return err ? { ok: false, path: abs, error: err } : { ok: true, path: abs, error: null }
}
