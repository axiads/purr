/**
 * Procesul principal: fereastra desktop, IPC-ul securizat, exportul PDF
 * (printToPDF intr-o fereastra ascunsa) si registrul handlerelor.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, screen, session, shell } from 'electron'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import type { AgentEvent, AgentStartRequest, UndoResult } from '../shared/contracts/agent'
import type { MemoryAddOutcome, Settings } from '../shared/contracts/types'
import { safeExternalUrl } from '../shared/links'
import { allowSubframeNavigation } from '../shared/pdfView'
import { isTerminalAgentEvent } from '../shared/runLifecycle'
// the domains (src/main/domains/*): app wiring imports only their public entries
import { applyChatSummary, confirmAgentRun, extractFactsForSession, handleRunDiffRequest, handleRunFileRequest, handleUndoRequest, invalidateMemorySnapshots, processRegistry, SenderRuns, startAgentRun, steerAgentRun, stopAgentRun, type RunRoute } from './domains/agent-runtime/index'
import { regProcesses, regSession } from './domains/agent-runtime/ipc'
import {
  EXPORT_FORMATS,
  EXPORT_SOURCES,
  approvePickedFiles,
  approvePickedFolder,
  assertReadAllowed,
  blocksToHtmlDocument,
  buildExportDocument,
  existsPath,
  files,
  parseExportContent,
  persistedWorkRoots,
  readAllowed,
  renderPdfFromHtml,
  sanitizeFileName,
  uniquePath,
  writeGate,
  type ExportFormat,
  type ExportSource,
} from './domains/documents/index'
import { lockRendererNetwork, lockWebRtc, regArtifacts, regExplorer, registerArtifactScheme, regProjects, regScm, setupArtifactProtocol, setupPdfProtocol, regPdfTest } from './domains/documents/ipc'
import { hasLiveServers, shutdownAll } from './domains/extensions/index'
import { regMcp, regSkills } from './domains/extensions/ipc'
import { isProtectedPath } from './domains/safety/index'
import { addFact, getSettings, getWindowBounds, initMemoryDir, listFacts, loadState, memoryV1Backup, onSettingsSaved, pendingMemoryWrites, pendingStoreWrites, protectedFolders, removeFact, setWindowBounds, type MemoryFact } from './domains/memory/index'
import { regSettings, regStore } from './domains/memory/ipc'
import { regEngine } from './domains/providers/ipc'
import { getSetupManager } from './domains/setup/index'
import { regSetup } from './domains/setup/ipc'
import { applyUpdateSetting, stopUpdates } from './domains/updates/index'
import { initUpdates } from './domains/updates/ipc'
import { appMenuTemplate } from './lib/appMenu'
import { applyLoginItem, linuxLaunchPath, shouldStartHidden, xdgAutostartDir, type LoginItemDeps } from './lib/loginItem'
import { withMacToolPaths } from './lib/macPath'
import { createQuitSequence } from './lib/quitSequence'

// row 79 (O5): an app started from Finder gets launchd's PATH, without the
// Homebrew folders a shell config adds; append them (macOS only) before any
// tool, engine or MCP server is spawned (lib/macPath.ts)
{
  const p = withMacToolPaths(process.env['PATH'], process.platform)
  if (p !== undefined) process.env['PATH'] = p
}

const isDev = !!process.env['ELECTRON_RENDERER_URL']

// row 30: hidden test mode. scripts/verify-runtime.mjs starts every app
// instance with PURR_TEST_HIDDEN=1 so the runtime checks never paint a window
// on the owner's screen: the main window keeps show: false, ready-to-show
// never shows it, the renderer keeps painting and answering CDP while hidden
// (backgroundThrottling off, paintWhenInitiallyHidden on) and the window is
// never focused. The PDF export window is show: false in both modes.
const hiddenTestMode = process.env['PURR_TEST_HIDDEN'] === '1'
// row 84 part 1: the menu is set in whenReady before any window is created;
// the second-instance handler (below) creates one only after that, so a
// second launch during the start never shows a window before the menu
let menuReady = false
/** row 47 part 6: the queued answers of the folder dialog (test mode only) */
const testPickFolderQueue: Array<string | null> = []
/** row 59 part 2: the queued answers of the open-files dialog (test mode only) */
const testPickFilesQueue: string[][] = []

/** Row 47 part 2: the one way a URL leaves the app for the system browser
    (or mail client): the shared scheme check (http/https/mailto only, never
    javascript:/data:/file:) first, then shell.openExternal. In hidden test
    mode (PURR_TEST_HIDDEN=1) nothing is ever opened: the URL is recorded
    for the runtime checks instead (the external-open "stub"). */
const testExternalOpens: string[] = []
function openExternalChecked(raw: unknown): boolean {
  const url = safeExternalUrl(raw)
  if (url === null) return false
  if (hiddenTestMode) {
    testExternalOpens.push(url)
    return true
  }
  void shell.openExternal(url)
  return true
}

function iconPath(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'icon.png')
  return join(app.getAppPath(), 'build', 'icon.png')
}

let mainWindow: BrowserWindow | null = null

/* owner 2026-12-18: the window reopens where it was closed. A geometry that
   no longer fits the current display (a monitor unplugged) falls back to a
   window clamped into the matching display's work area. */
function restoreBounds(): { x: number; y: number; width: number; height: number } | null {
  const b = getWindowBounds()
  if (!b || b.maximized) return null
  const wa = screen.getDisplayMatching({ x: b.x, y: b.y, width: 1, height: 1 }).workArea
  const width = Math.min(Math.max(b.width, 1100), wa.width)
  const height = Math.min(Math.max(b.height, 720), wa.height)
  const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width)
  const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height)
  return { x, y, width, height }
}

function createWindow(): void {
  const saved = restoreBounds()
  const win = new BrowserWindow({
    ...(saved ?? { width: 1280, height: 800 }),
    minWidth: 1100,
    minHeight: 720,
    title: 'purr',
    // Linux: frameless curat; controalele de fereastră sunt desenate in header.
    // (titleBarStyle hiddenInset este doar pe macOS, de aceea nu se seteaza aici.)
    frame: false,
    show: false,
    backgroundColor: '#0B0C0E',
    icon: iconPath(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // row 30: a hidden window must still render and run its timers, so the
      // CDP checks of verify-runtime.mjs see the real page
      ...(hiddenTestMode ? { backgroundThrottling: false, paintWhenInitiallyHidden: true } : {}),
    },
  })
  mainWindow = win
  // row 79 (O13): Windows shutdown / restart / log off (lib/quitSequence.ts)
  win.on('session-end', () => quitSequence.onSessionEnd())

  if (hiddenTestMode) {
    // row 30: the window is never shown and therefore never focused; blur()
    // on the hidden window is a defensive no-op (Electron has no focus
    // constructor option)
    win.blur()
  }

  win.once('ready-to-show', () => {
    // owner 2026-12-18: a window closed maximized reopens maximized
    if (getWindowBounds()?.maximized && !win.isMaximized()) win.maximize()
    if (!hiddenTestMode) win.show()
  })

  // owner 2026-12-18: the geometry lands in the store on close; both quit
  // holds wait for pendingStoreWrites, so it reaches the disk
  win.on('close', () => {
    if (win.isDestroyed()) return
    const { x, y, width, height } = win.getBounds()
    void setWindowBounds({ x, y, width, height, maximized: win.isMaximized() })
  })

  // Nicio fereastra/pagina deschisa din renderer; link-urile externe merg in browser.
  // row 47 part 2: both paths go through the same scheme check as the chat
  // links' external-open IPC (openExternalChecked)
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalChecked(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (ev, url) => {
    if (url !== win.webContents.getURL()) {
      ev.preventDefault()
      openExternalChecked(url)
    }
  })
  // row 24: a sandboxed artifact iframe may still try to navigate ITSELF (a
  // clicked link, location.href) and the artifact CSP does not govern
  // navigation: every non-main-frame navigation whose URL is not
  // purr-artifact: is prevented here, never opened externally
  // row 77: plus the read-only purr-pdf: frame of the editor's PDF tab and,
  // only under a purr-pdf: frame, Chromium's PDF viewer extension frame
  // (allowSubframeNavigation in shared/pdfView.ts)
  win.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return
    let parentUrl: string | null = null
    try {
      parentUrl = details.frame?.parent?.url ?? null
    } catch {
      parentUrl = null
    }
    if (!allowSubframeNavigation(details.url, parentUrl)) details.preventDefault()
  })
  // row 24 review (F2): no WebRTC UDP from this window (an artifact's
  // RTCPeerConnection is not governed by its CSP); see lockRendererNetwork
  lockWebRtc(win.webContents)

  const sendMaximized = () => {
    if (!win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized())
  }
  win.on('maximize', sendMaximized)
  win.on('unmaximize', sendMaximized)

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/* ---------------- IPC: controale de fereastră ---------------- */

function regWinControls(): void {
  ipcMain.on('win:minimize', (ev) => BrowserWindow.fromWebContents(ev.sender)?.minimize())
  ipcMain.on('win:toggle-maximize', (ev) => {
    const win = BrowserWindow.fromWebContents(ev.sender)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on('win:close', (ev) => BrowserWindow.fromWebContents(ev.sender)?.close())
  ipcMain.handle('win:is-maximized', (ev) => BrowserWindow.fromWebContents(ev.sender)?.isMaximized() ?? false)
  // row 47 part 2: a chat link click; false when the scheme check refuses it
  ipcMain.handle('win:open-external', (_ev, url: unknown): boolean => openExternalChecked(url))
  // row 83: Settings > About > Open folder (the data folder, userData); the
  // hidden test mode records it instead of opening a file manager
  ipcMain.handle('app:open-data-folder', async (): Promise<boolean> => {
    const dir = app.getPath('userData')
    if (hiddenTestMode) {
      testExternalOpens.push(`data-folder:${dir}`)
      return true
    }
    return (await shell.openPath(dir)) === ''
  })
  if (hiddenTestMode) {
    // row 30 acceptance: the runtime suite asserts the hidden window never
    // became visible. Exposed ONLY in test mode (PURR_TEST_HIDDEN=1); the
    // preload only wires the channel under the same flag.
    ipcMain.handle('win:test-is-visible', () => mainWindow?.isVisible() ?? null)
    // row 47 part 2: the URLs the external-open path recorded instead of
    // opening (test mode only; the preload wires it under the same flag)
    ipcMain.handle('win:test-external-opens', () => [...testExternalOpens])
    // row 79 (O12): the application menu as set (roles and accelerators,
    // submenus flattened), for the runtime check of the shipped menu
    ipcMain.handle('win:test-menu', () => {
      const out: Array<{ label: string; role: string | null; accelerator: string | null }> = []
      const walk = (items: Electron.MenuItem[]): void => {
        for (const it of items) {
          out.push({ label: it.label, role: typeof it.role === 'string' ? it.role : null, accelerator: it.accelerator ? String(it.accelerator) : null })
          if (it.submenu) walk(it.submenu.items)
        }
      }
      walk(Menu.getApplicationMenu()?.items ?? [])
      return { packaged: app.isPackaged, items: out }
    })
    // row 79 (O13): Windows' session end cannot be produced on Linux; the
    // runtime check emits the window's 'session-end' (test mode only) and
    // watches the app save and exit through the same path
    ipcMain.handle('win:test-session-end', () => {
      const w = mainWindow
      if (!w || w.isDestroyed()) return false
      setTimeout(() => { w.emit('session-end', { preventDefault: () => undefined, reasons: ['shutdown'] }) }, 50)
      return true
    })
  }
}

/* ---------------- IPC: bucla de agent (M3) ---------------- */

/* review row 48 (F6) and audit 55 zone 3 (F5): the runs of a renderer that
   reloads or goes away are detached from it, then stopped (senderRuns.ts) */
const senderRuns = new SenderRuns(stopAgentRun)

function regAgent(): void {
  // agent:event este push doar (main -> renderer); nu are handler ipcMain.
  ipcMain.handle('agent:start', async (ev, req: AgentStartRequest): Promise<string> => {
    // row 57 part 5a: the attached files the run may read (and send to the
    // model) pass the read gate: a path the user never picked or attached
    // is dropped before the loop sees it
    const asked = Array.isArray(req?.filePaths) ? req.filePaths.filter((p): p is string => typeof p === 'string') : []
    const kept: string[] = []
    for (const p of asked) if (await readAllowed(p)) kept.push(p)
    req = { ...req, filePaths: kept }
    const wc = ev.sender
    const wcId = wc.id
    const route: RunRoute = { detached: false }
    // row 55 (audit zone 4, F3): a finished run leaves senderRuns (its only
    // purpose, stopping orphans on reload/crash, ends with the run); a run
    // that ends before startAgentRun returns is never tracked
    let trackedRunId: string | null = null
    let ended = false
    const send = (agentEv: AgentEvent): void => {
      if (isTerminalAgentEvent(agentEv)) {
        ended = true
        if (trackedRunId !== null) senderRuns.untrack(wcId, trackedRunId)
      }
      if (!route.detached && !wc.isDestroyed()) wc.send('agent:event', agentEv)
      if (agentEv.kind === 'done') {
        // row 03: after a run, extract durable facts from the session in the
        // background. Best-effort (decision (c)): the run's own answer may not
        // be persisted yet and then counts at the next trigger; a failure is
        // silent and never delays the done event already sent above.
        if (getSettings().memoryAuto !== false) void extractFactsForSession(req.sessionId).catch(() => undefined)
      }
    }
    const runId = startAgentRun(req, send)
    if (!ended) {
      trackedRunId = runId
      senderRuns.track(wc, runId, route)
    }
    return runId
  })
  ipcMain.handle('agent:confirm', (_ev, runId: string, approved: boolean) => {
    // row 48 part 4: the invoke resolves with WHETHER the confirm was
    // applied; on false the card shows 'This run is no longer active'
    // with a Retry button that resends the request
    return confirmAgentRun(runId, approved === true)
  })
  ipcMain.handle('agent:note', (_ev, runId: string, text: string) => {
    // row 48 part 10: a steer note for the active run; the loop delivers it
    // as a user message at the next turn. False when no run is active.
    return steerAgentRun(String(runId), String(text))
  })
  ipcMain.handle('agent:stop', (_ev, runId: string) => {
    stopAgentRun(runId)
  })
  // row 10 (§4.4): { runId, sessionId }; the work folder is read from the
  // persisted session inside handleUndoRequest, the renderer never sends a
  // path. Validation and the refusals live in agentUndo.ts, the handler
  // never throws (same pattern as session:compact).
  ipcMain.handle('agent:undo', (_ev, req: unknown): Promise<UndoResult> => handleUndoRequest(req))
  // row 48 part 9a: { runId, sessionId, rel }; the work folder is read from
  // the persisted session inside handleRunDiffRequest, the renderer never
  // sends a path. Validation lives in agentUndo.ts, the handler never throws.
  ipcMain.handle('agent:run-diff', (_ev, req: unknown) => handleRunDiffRequest(req))
  // owner 2026-12-19: a file the run wrote, for the folder-less chat's canvas
  ipcMain.handle('agent:run-file', (_ev, req: unknown) => handleRunFileRequest(req))
  // row 48 part 6: the 'Processes' strip and the Preview pane (agent-runtime/ipc.ts)
  regProcesses(openExternalChecked)
}

/* ---------------- IPC: fișiere și dialoguri ---------------- */

function regFiles(): void {
  // row 47 part 6: in hidden test mode the runtime checks queue the answer
  // of the next folder dialog (fs:test-queue-pick-folder, registered only
  // under the flag), so the Explorer's 'Choose folder' is driven without a
  // native dialog; outside test mode the queue does not exist
  // row 55 (audit zone 1, F4): a folder the user picks becomes a root the
  // fs:write-file gate accepts (before the store has persisted it)
  ipcMain.handle('fs:pick-folder', async (ev) => {
    const picked = hiddenTestMode && testPickFolderQueue.length > 0
      ? testPickFolderQueue.shift() ?? null
      : await files.pickFolder(ev)
    // row 57 part 5a: and a root the read gate accepts; row 59 part 2: the
    // approval lands in main's persisted record before the answer returns
    // (approvalActions.ts), the only way a work folder becomes usable
    await approvePickedFolder(picked)
    return picked
  })
  if (hiddenTestMode) {
    ipcMain.handle('fs:test-queue-pick-folder', (_ev, p: unknown) => {
      if (typeof p !== 'string' && p !== null) return false
      testPickFolderQueue.push(p)
      return true
    })
    // row 59 part 2: the runtime checks seed attached files through the
    // real open-files approval, the answer of the dialog queued here
    ipcMain.handle('fs:test-queue-pick-files', (_ev, ps: unknown) => {
      if (!Array.isArray(ps) || !ps.every((p) => typeof p === 'string')) return false
      testPickFilesQueue.push(ps as string[])
      return true
    })
  }
  // row 57 part 5a (owner decision 2026-12-16): the read channels no longer
  // trust the renderer with any absolute path. Each one reads only a file
  // the user picked (open dialog, or dropped: fs:approve-dropped below), a
  // file attached to a persisted session, a path inside a work folder
  // (picked in this process or persisted; never its .purr) or inside purr's
  // own userData areas - checked on the real path, so traversal and symlink
  // escapes are refused (readGate.ts, realPathWithin in the safety domain)
  ipcMain.handle('fs:pick-files', async (ev) => {
    const picked = hiddenTestMode && testPickFilesQueue.length > 0
      ? testPickFilesQueue.shift() ?? []
      : await files.pickFiles(ev)
    // row 59 part 2: approved in main's persisted record too
    await approvePickedFiles(picked)
    return picked
  })
  // the preload reports the path of a File the user dropped (webUtils
  // .getPathForFile gives a path only for a real file from a drop or an
  // <input type=file>); synchronous, so the approval lands before the
  // renderer's next read request
  ipcMain.on('fs:approve-dropped', (ev, p: unknown) => {
    // the in-process gate learns it at once (approvePickedFiles' first,
    // synchronous step); the persisted record follows
    void approvePickedFiles([p])
    ev.returnValue = true
  })
  ipcMain.handle('fs:list-folder', async (_ev, path: string) => {
    await assertReadAllowed(path)
    return files.listFolder(path)
  })
  ipcMain.handle('fs:stat', async (_ev, path: string) => {
    await assertReadAllowed(path)
    return files.statFile(path)
  })
  ipcMain.handle('fs:read-file', async (_ev, path: string) => {
    await assertReadAllowed(path)
    return files.readFileContent(path)
  })
  ipcMain.handle('docs:parse', async (_ev, path: string) => {
    await assertReadAllowed(path)
    return files.parseDocumentFile(path)
  })
  // row 40 (doc follow-ups): the parse-cache counters, exposed ONLY in test
  // mode (PURR_TEST_HIDDEN=1, the win:test-is-visible pattern); the runtime
  // checks use them to prove a second read of an unchanged file came from
  // the cache. The preload wires the channel under the same flag only.
  if (hiddenTestMode) {
    ipcMain.handle('docs:parse-cache-stats', () => files.parseCacheStats())
  }
  // row 55 (audit zone 1, F4): the write channel no longer trusts the
  // renderer with any absolute path: it writes only a path the save dialog
  // returned in this process or a path inside a work folder (picked in this
  // process, or a session/project folder of main's own persisted state),
  // never inside .purr. Row 57 part 5a: the read channels above are gated
  // the same way (owner decision 2026-12-16).
  ipcMain.handle('fs:write-file', async (_ev, path: string, content: string) => {
    if (!writeGate.allows(path, await persistedWorkRoots(), protectedFolders())) {
      throw new Error(`Write refused: not a save-dialog choice and not inside a work folder: ${String(path).slice(0, 160)}`)
    }
    return files.writeFileContent(path, content)
  })
  ipcMain.handle('dialog:save', async (ev, defaultName: string, baseDir: string | null) => {
    const name = baseDir ? join(baseDir, defaultName) : defaultName
    const chosen = await files.saveAs(ev, name)
    writeGate.approveFile(chosen)
    return chosen
  })
}

/* ---------------- IPC: export PDF real ---------------- */

/** Row 64 part 2: the export:document payload, validated here (the plan
    1.4 pattern: validation lives next to the data). Returns the written
    path, or null when the user cancelled the save dialog. */
async function exportDocumentIpc(req: unknown): Promise<string | null> {
  if (!req || typeof req !== 'object') throw new Error('Invalid export:document payload')
  const r = req as { format?: unknown; source?: unknown; content?: unknown; fileName?: unknown; baseDir?: unknown }
  const format = typeof r.format === 'string' ? r.format.trim().toLowerCase() : ''
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) throw new Error('Invalid export:document payload: format')
  const source = typeof r.source === 'string' && r.source.trim() ? r.source.trim().toLowerCase() : 'markdown'
  if (!(EXPORT_SOURCES as readonly string[]).includes(source)) throw new Error('Invalid export:document payload: source')
  if (typeof r.content !== 'string' || !r.content.trim() || Buffer.byteLength(r.content, 'utf8') > 4 * 1024 * 1024) {
    throw new Error('Invalid export:document payload: content')
  }
  if (typeof r.fileName !== 'string' || !r.fileName.trim()) throw new Error('Invalid export:document payload: fileName')
  const fmt = format as ExportFormat
  const src = source as ExportSource
  const defaultName = sanitizeFileName(r.fileName, fmt)
  const doc = parseExportContent(src, r.content, r.fileName.trim())
  const bytes = fmt === 'pdf' ? await renderPdfFromHtml(blocksToHtmlDocument(doc, true)) : buildExportDocument(doc, fmt)
  // the target: the session work folder when there is one (the same gate as
  // fs:write-file: inside an approved root, never the .purr folder), else
  // the save dialog seeded with the Downloads folder
  let target: string
  if (typeof r.baseDir === 'string' && r.baseDir) {
    const candidate = join(r.baseDir, defaultName)
    if (!writeGate.allows(candidate, await persistedWorkRoots(), protectedFolders())) {
      throw new Error(`Write refused: not inside a work folder: ${defaultName}`)
    }
    target = candidate
  } else {
    const opts = {
      title: 'Save as',
      defaultPath: join(app.getPath('downloads'), defaultName),
      filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }],
    }
    const { canceled, filePath } = mainWindow
      ? await dialog.showSaveDialog(mainWindow, opts)
      : await dialog.showSaveDialog(opts)
    if (canceled || !filePath) return null
    // row 62 (merged with row 64): never into a protected folder, even
    // through the dialog (~/.ssh, browser profiles, purr's userData, ...)
    if (isProtectedPath(filePath, protectedFolders())) {
      throw new Error(`Write refused: protected folder: ${basename(filePath)}`)
    }
    writeGate.approveFile(filePath)
    target = filePath
  }
  // never overwriting without asking: 'Save a copy' is the default answer
  if (await existsPath(target)) {
    if (hiddenTestMode) target = await uniquePath(target)
    else {
      const { response } = mainWindow
        ? await dialog.showMessageBox(mainWindow, {
            type: 'question',
            buttons: ['Overwrite', 'Save a copy'],
            defaultId: 1,
            cancelId: 1,
            title: 'Export',
            message: `${basename(target)} already exists.`,
            detail: 'Overwrite it, or save a copy next to it?',
          })
        : await dialog.showMessageBox({
            type: 'question',
            buttons: ['Overwrite', 'Save a copy'],
            defaultId: 1,
            cancelId: 1,
            title: 'Export',
            message: `${basename(target)} already exists.`,
            detail: 'Overwrite it, or save a copy next to it?',
          })
      if (response === 1) target = await uniquePath(target)
    }
  }
  await fs.writeFile(target, bytes)
  return target
}

async function exportPdf(html: string, defaultName: string, baseDir: string | null): Promise<string | null> {
  const win = mainWindow ?? undefined
  const opts: Electron.SaveDialogOptions = {
    title: 'Export PDF',
    defaultPath: baseDir ? join(baseDir, defaultName) : defaultName,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  }
  const { canceled, filePath } = win
    ? await dialog.showSaveDialog(win, opts)
    : await dialog.showSaveDialog(opts)
  if (canceled || !filePath) return null

  // row 64 part 2: the one hidden-window printToPDF of purr (A4, backgrounds
  // on, no header/footer), shared with export_document and Save as
  const data = await renderPdfFromHtml(html)
  await fs.writeFile(filePath, data)
  return filePath
}

/* ---------------- IPC: memorie automata (row 03) ---------------- */

function regMemory(): void {
  // same pattern as projects:*: validation lives next to the data, a wrong
  // IPC payload is refused in main instead of poisoning memory.json (plan 1.4);
  // an unknown sessionId is not an error here, extract answers { extracted: 0}
  ipcMain.handle('memory:list', (_ev, req: unknown): Promise<MemoryFact[]> => {
    const scope = req && typeof req === 'object' && typeof (req as { scope?: unknown }).scope === 'string'
      ? (req as { scope: string }).scope
      : undefined
    return listFacts(scope)
  })
  ipcMain.handle('memory:remove', async (_ev, req: unknown): Promise<boolean> => {
    const id = req && typeof req === 'object' && typeof (req as { id?: unknown }).id === 'string'
      ? (req as { id: string }).id
      : ''
    if (!id) throw new Error('Invalid memory remove payload')
    const ok = await removeFact(id)
    // row 88: the user changed memory in Settings - every session's frozen
    // memory block is stale and is rebuilt at its next run
    invalidateMemorySnapshots()
    return ok
  })
  // row 42 part 18: an explicit "remember ..." request in plain chat saves
  // the fact at once. Row 88: the saved fact gets target 'user' when the
  // session has no project, else 'notes' in the project (the closest match to
  // the old scope rule); the source is 'explicit' and the dedupe as before.
  ipcMain.handle('memory:add', async (_ev, req: unknown): Promise<MemoryAddOutcome> => {
    const r = req && typeof req === 'object' ? (req as { fact?: unknown; projectId?: unknown }) : {}
    const fact = typeof r.fact === 'string' ? r.fact.trim() : ''
    if (!fact) throw new Error('Invalid memory add payload')
    const projectId = typeof r.projectId === 'string' && r.projectId.trim() ? r.projectId.trim() : ''
    const target = projectId ? 'notes' : 'user'
    const scope = projectId || 'global'
    const res = await addFact(fact, target, scope, 'explicit')
    // row 88: the user changed memory - every session's frozen block is stale
    invalidateMemorySnapshots()
    // 2026-12-18: the outcome reaches the renderer whole: an added save toasts,
    // a refused one (budget full) names the zone and its fill instead of staying
    // silent, a duplicate refresh stays silent; the refusal's entries stay
    // main-side (they are the agent's observation payload)
    return {
      status: res.status,
      fact: res.fact,
      refusal: res.refusal
        ? { target: res.refusal.target, scope: res.refusal.scope, used: res.refusal.used, budget: res.refusal.budget }
        : null,
    }
  })
  ipcMain.handle('memory:extract', (_ev, req: unknown): Promise<{ extracted: number }> => {
    const sessionId = req && typeof req === 'object' && typeof (req as { sessionId?: unknown }).sessionId === 'string'
      ? (req as { sessionId: string }).sessionId
      : ''
    // row 83: 'Remember things automatically' off = no automatic extraction
    if (getSettings().memoryAuto === false) return Promise.resolve({ extracted: 0 })
    return extractFactsForSession(sessionId)
  })
  // row 89: the Settings migration notice points at the v1 backup; the renderer
  // asks main for its existence and full path (main owns the memory dir)
  ipcMain.handle('memory:backup', (): Promise<{ exists: boolean; path: string }> => memoryV1Backup())
}

/* ---------------- bootstrap ---------------- */

// row 24: the privileged-scheme registration must happen ONCE, before the
// app is ready (protocol.registerSchemesAsPrivileged); module top level is
// the one place that runs before app.whenReady below. Row 77: the same call
// registers purr-pdf: too (the method may be called only once)
registerArtifactScheme()

/* Audit 55 zone 3 (F4): one purr per profile. Two processes on the same
   userData each persist their own full snapshot of purr-data.json and
   memory.json, and the last rename silently drops the other's changes. A
   second launch hands over to the running one (its window is shown and
   focused) and quits before it reads or writes anything. Electron keys the
   lock on the userData directory, so test instances with their own
   --user-data-dir are unaffected. */
const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (hiddenTestMode) return
    const win = mainWindow
    if (!win || win.isDestroyed()) {
      // row 84 part 1: a --hidden start never created a window; the next
      // launch (the user clicking purr again) shows one. Only after the
      // menu is set (whenReady), so the window never appears without it.
      if (menuReady) createWindow(); return
    }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

if (singleInstance) void app.whenReady().then(async () => {
  // row 24 review (F2): the window's session reaches no non-loopback host
  // (WebRTC TURN over TCP included); main's own network is Node's
  await lockRendererNetwork(session.defaultSession)
  // row 79 (O12): purr's own menu instead of Electron's default one (no
  // Reload, devtools or Close accelerators in the shipped app; the Edit
  // roles and the macOS app menu stay), lib/appMenu.ts
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate(process.platform, app.isPackaged)))
  menuReady = true
  regWinControls()
  regEngine(applyChatSummary)
  regAgent()
  regFiles()
  // row 43: the explorer + internal editor channels (explorer:list/read/save/
  // git-status/run-changes); the work folder comes from the persisted session
  regExplorer()
  regScm()
  regStore()
  regSettings()
  // row 59 part 2: in hidden test mode projects:pick answers from the same
  // queue as fs:pick-folder (outside test mode there is no queue)
  regProjects(hiddenTestMode ? () => (testPickFolderQueue.length > 0 ? testPickFolderQueue.shift() ?? null : undefined) : undefined)
  regSkills()
  regMcp()
  regMemory()
  regSession()
  // row 24: purr-artifact:// serving (protocol.handle after ready, on the
  // default session) and the artifacts:serve registration channel
  setupArtifactProtocol()
  regArtifacts(hiddenTestMode)
  // row 77: purr-pdf:// serving (read-only, scoped to a session's work
  // folder) for the editor's PDF viewer
  setupPdfProtocol()
  regPdfTest(hiddenTestMode)
  // row 17: canalele setup:probe / setup:recommend / setup:catalog;
  // row 19: si setup:install/download/start/stop/remove/cancel
  regSetup()
  // row 19: setup:progress e push catre fereastra principala (throttled in
  // manager); un renderer distrus nu mai primeste nimic
  getSetupManager()?.setProgressSink((p) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('setup:progress', p)
  })
  // row 03: memory.json lives next to purr-data.json, in userData
  initMemoryDir(app.getPath('userData'))
  // warm the settings cache before any probe or agent run reads it; audit 55
  // zone 3 (F7): awaited before the window exists, so no settings/projects
  // IPC can write over the file before it was read.
  try {
    await loadState()
  } catch {
    dialog.showErrorBox('Could not unlock saved credentials',
      'Unlock your system keyring and restart purr. If you moved this profile from another account, restore it with the original account. Your saved data has not been replaced.')
    app.quit()
    return
  }
  // row 84 part 1: sync 'Open purr when you log in' with the OS; the stored
  // value is the truth (settings:get / settings:set carry it) and every
  // later settings save applies a change (the same listener the update
  // check uses). The OS side is injected per platform (lib/loginItem.ts)
  // Only the packaged app registers itself: a dev run's execPath is the
  // Electron binary (a login entry would start a bare Electron) and hidden
  // test mode never touches the OS login state.
  if (app.isPackaged && !hiddenTestMode) {
    const loginItemDeps = (): LoginItemDeps => ({
      platform: process.platform,
      launchPath: process.platform === 'linux' ? linuxLaunchPath(process.env, process.execPath) : process.execPath,
      autostartDir: xdgAutostartDir(process.env, homedir()),
      setLoginItemSettings: (s) => app.setLoginItemSettings(s),
    })
    let lastOpenAtLogin: boolean | null = null
    const applyLoginItemSetting = (s: Settings): void => {
      if (s.openAtLogin === lastOpenAtLogin) return
      // best effort: a platform without a mechanism, or a failed write, keeps
      // the stored value as the truth; it is not recorded as applied, so the
      // next settings save retries (main logs nothing, row 33)
      if (applyLoginItem(s.openAtLogin, loginItemDeps()).applied) lastOpenAtLogin = s.openAtLogin
    }
    applyLoginItemSetting(getSettings())
    onSettingsSaved(applyLoginItemSetting)
  }
  ipcMain.handle('export:pdf', (_ev, req: { html: string; defaultName: string; baseDir: string | null }) =>
    exportPdf(req.html, req.defaultName, req.baseDir),
  )
  // row 64 part 2: export:document - the artifact cards' Save as (and any
  // renderer flow) produces a real file with the SAME builders as the agent
  // tool; placement follows the row (the session work folder, else the save
  // dialog seeded with Downloads) and the file is never overwritten without
  // asking (the dialog asks; hidden test mode has nobody to ask, so a free
  // name next door keeps the rule)
  ipcMain.handle('export:document', (_ev, req: unknown) => exportDocumentIpc(req))
  // row 67: the update check (Settings > About, on by default): the first
  // check 10 s after start, then every 24 h; the switch applies at once.
  // Hidden test mode contacts only the loopback fake (PURR_TEST_UPDATE_URL)
  // and checks nothing without it. Download links open through the same
  // external-open path as chat links (recorded, never opened, in test mode).
  initUpdates({ enabled: () => getSettings().checkUpdates !== false, openExternal: (url) => openExternalChecked(url), testMode: hiddenTestMode })
  onSettingsSaved((s) => applyUpdateSetting(s.checkUpdates !== false))
  // row 84 part 1: the login launch keeps the window away: no window until
  // a dock click ('activate' below) or the next launch (the second-instance
  // handler creates one). Linux / Windows: the --hidden flag of the
  // autostart Exec line and of the Run entry; macOS: Electron's
  // wasOpenedAtLogin, as Electron 45 has no login arguments there. Hidden
  // test mode always gets its window.
  const startHidden = !hiddenTestMode && shouldStartHidden(
    process.argv,
    process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true,
  )
  if (!startHidden) createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/* ---------------- quit sequence (rows 19, 26, 48, 55, 79) ----------------
   The sequence itself (two bounded holds: before-quit 8 s for the process
   trees, the engines, the MCP servers and the queued writes; will-quit 2 s
   for the writes the renderer's last flush queued) lives in
   lib/quitSequence.ts with its documentation. Row 79 (O13): on Windows a
   shutdown, restart or log off emits neither before-quit nor will-quit;
   the main window's 'session-end' runs the same work (see createWindow). */
const quitSequence = createQuitSequence({
  stopProcesses: () => processRegistry.stopAll(),
  stopUpdates: () => stopUpdates(),
  stopEngines: (graceMs) => (getSettings().keepEnginesRunning ? undefined : getSetupManager()?.stopEnginesNow(graceMs)),
  queuedWrites: () => Promise.all([pendingStoreWrites(), pendingMemoryWrites()]),
  hasLiveServers: () => hasLiveServers(),
  shutdownServers: () => shutdownAll(),
  quit: () => app.quit(),
  exit: () => app.exit(0),
  closeWindows: () => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.close() },
})
app.on('before-quit', (ev) => quitSequence.onBeforeQuit(ev))
app.on('will-quit', (ev) => quitSequence.onWillQuit(ev))
