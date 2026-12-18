/* ============================================================
    Row 45 part 4: the source-control IPC orchestration. Same
    pattern as explorerIpc.ts: validation lives here, the
    handler never throws, the work folder comes from the
    persisted session (never from the renderer) and the
    renderer only ever sends paths relative to the work folder.
    Every refusal is a result object, never an IPC throw.
    ============================================================ */
import { ipcMain } from 'electron'
import type { ScmStatus, ScmResult, ScmDiffMode, ScmLog } from '../../../../shared/contracts/types'
import {
  scmLog,
  scmStatus,
  scmDiff,
  scmStage,
  scmUnstage,
  scmStageAll,
  scmUnstageAll,
  scmCommit,
  scmPush,
  scmPull,
} from './gitScm'
import { workFolderForSession } from './explorerIpc'

const NO_FOLDER: ScmResult = { ok: false, error: 'This session has no work folder.' }

export function regScm(): void {
  ipcMain.handle('scm:status', async (_ev, req: unknown): Promise<ScmStatus | null> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return null
      return await scmStatus(workFolder)
    } catch {
      return null
    }
  })

  ipcMain.handle('scm:diff', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      const mode: ScmDiffMode = r.mode === 'staged' || r.mode === 'untracked' ? r.mode : 'unstaged'
      return await scmDiff(workFolder, typeof r.rel === 'string' ? r.rel : '', mode)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The diff could not be read.' }
    }
  })

  ipcMain.handle('scm:stage', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmStage(workFolder, Array.isArray(r.paths) ? r.paths : [])
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The stage failed.' }
    }
  })

  ipcMain.handle('scm:unstage', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmUnstage(workFolder, Array.isArray(r.paths) ? r.paths : [])
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The unstage failed.' }
    }
  })

  ipcMain.handle('scm:stage-all', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmStageAll(workFolder)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The stage failed.' }
    }
  })

  ipcMain.handle('scm:unstage-all', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmUnstageAll(workFolder)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The unstage failed.' }
    }
  })

  ipcMain.handle('scm:commit', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmCommit(workFolder, r.message)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The commit failed.' }
    }
  })

  ipcMain.handle('scm:push', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmPush(workFolder)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The push failed.' }
    }
  })

  ipcMain.handle('scm:log', async (_ev, req: unknown): Promise<ScmLog | null> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return null
      return await scmLog(workFolder)
    } catch {
      return null
    }
  })

  ipcMain.handle('scm:pull', async (_ev, req: unknown): Promise<ScmResult> => {
    try {
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
      const workFolder = await workFolderForSession(r.sessionId)
      if (workFolder === null) return NO_FOLDER
      return await scmPull(workFolder)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'The pull failed.' }
    }
  })
}