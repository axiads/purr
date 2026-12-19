/* Refactor C2: the agent:processes:* channels, the Preview pane and session:compact,
   moved verbatim from src/main/index.ts. Channel names and payloads unchanged; the
   app passes its openExternalChecked (the one way a URL leaves the app, with the
   hidden-test-mode stub) to regProcesses. */
import { BrowserWindow, ipcMain, WebContentsView } from 'electron'
import type { SessionCompactResult } from '../../../../shared/contracts/types'
import { lockWebRtc } from '../../documents/ipc'
import { isLoopbackUrl, processRegistry, toProcessView } from './processes'
import { cancelOwnedCompactions, cancelSessionCompaction, compactSession } from './sessionCompact'
import { dropMemorySnapshot } from './memorySnapshot'

/** set by regProcesses: the app's checked external open (index.ts) */
let openExternalChecked: (raw: unknown) => boolean = () => false

export function regProcesses(openExternal: (raw: unknown) => boolean): void {
  openExternalChecked = openExternal
  // row 48 part 6: the 'Processes' strip. The registry owns everything;
  // the IPC is a thin view of it.
  ipcMain.handle('agent:processes:list', (_ev, sessionId: unknown) =>
    processRegistry.list(String(sessionId)).map(toProcessView))
  ipcMain.handle('agent:processes:tail', (_ev, id: unknown, tail: unknown) => {
    // the strip's live log tail: the last `tail` lines (default 40), oldest
    // first; an unknown id answers '' (the strip re-lists and drops it)
    try {
      const n = typeof tail === 'number' && Number.isFinite(tail) && tail > 0 ? Math.min(Math.floor(tail), 200) : 40
      const entry = processRegistry.tail(String(id), n)
      return entry.lines.slice(-n).join('\n')
    } catch {
      return ''
    }
  })
  ipcMain.handle('agent:processes:stop', (_ev, id: unknown) => processRegistry.stop(String(id)))
  // the renderer calls this when the session is deleted: no orphans
  ipcMain.handle('agent:processes:stop-session', (_ev, sessionId: unknown) => {
    const id = String(sessionId)
    processRegistry.stopSession(id)
    // row 88: the session is deleted - its frozen memory snapshot goes with it
    dropMemorySnapshot(id)
  })
  ipcMain.handle('agent:processes:open-external', (_ev, url: unknown) => {
    // loopback ONLY (row 48 part 6): any other URL is refused before the
    // shared scheme check even runs
    if (!isLoopbackUrl(url)) return false
    return openExternalChecked(url)
  })
  ipcMain.handle('agent:processes:preview-open', (ev, id: unknown) => openProcessPreview(ev, String(id)))
  ipcMain.handle('agent:processes:preview-close', () => {
    closeProcessPreview()
  })
  ipcMain.handle('agent:processes:preview-state', () => previewState())
}

/* ---------------- row 48 part 6: the Preview pane ---------------- */
/* The Preview pane is a MAIN-hosted Electron view (WebContentsView): no
   preload, contextIsolation + sandbox on, nodeIntegration off, navigation
   limited to the process's loopback origin. It is NOT a renderer iframe -
   the renderer CSP (frame-src purr-artifact:) stays untouched. */
let previewView: { view: WebContentsView; win: BrowserWindow } | null = null
let previewUrl: string | null = null
/** review row 48 (F4): the preview's webContents, refused every permission */
let previewPermissionWc: Electron.WebContents | null = null

function closeProcessPreview(): void {
  if (!previewView) return
  const { view, win } = previewView
  previewView = null
  previewUrl = null
  try {
    if (!win.isDestroyed()) win.contentView.removeChildView(view)
    view.webContents.close()
  } catch {
    // the window is already gone: nothing to detach
  }
}

function openProcessPreview(ev: Electron.IpcMainInvokeEvent, id: string): { open: boolean; url: string | null; error: string | null } {
  const entry = processRegistry.get(id)
  if (!entry) return { open: false, url: null, error: 'unknown process id' }
  if (!entry.url) return { open: false, url: null, error: 'the process did not report a local URL' }
  if (!isLoopbackUrl(entry.url)) return { open: false, url: null, error: 'the URL is not loopback' }
  const win = BrowserWindow.fromWebContents(ev.sender)
  if (!win || win.isDestroyed()) return { open: false, url: null, error: 'no window to host the preview' }
  closeProcessPreview()
  const view = new WebContentsView({
    webPreferences: {
      // hardened: no preload, isolation + sandbox on, node off
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  // navigation limited to the process's own loopback origin (review row 48
  // F4: not any loopback URL - another local service on another port is
  // another origin); a link outside it opens in the system browser instead
  // (the row's 'navigation outside that origin opens externally', through the
  // shared http/https scheme check); popups take the same path
  const origin = new URL(entry.url).origin
  const sameOrigin = (url: string): boolean => {
    try {
      return new URL(url).origin === origin
    } catch {
      return false
    }
  }
  view.webContents.setWindowOpenHandler(({ url }) => {
    openExternalChecked(url)
    return { action: 'deny' }
  })
  view.webContents.on('will-navigate', (e, url) => {
    if (sameOrigin(url)) return
    e.preventDefault()
    openExternalChecked(url)
  })
  view.webContents.on('will-redirect', (e, url) => {
    if (!sameOrigin(url)) e.preventDefault()
  })
  // review row 48 (F4): a dev-server page is model-written code: no camera,
  // microphone, geolocation, notifications ... (Electron grants by default),
  // and no WebRTC UDP around the dead proxy (the app window's own lock)
  previewPermissionWc = view.webContents
  view.webContents.session.setPermissionRequestHandler((wc, _perm, cb) => cb(wc !== previewPermissionWc))
  view.webContents.session.setPermissionCheckHandler((wc) => wc !== previewPermissionWc)
  lockWebRtc(view.webContents)
  const [w, h] = win.getSize()
  view.setBounds({ x: 0, y: Math.round(h * 0.55), width: w, height: Math.round(h * 0.45) })
  win.contentView.addChildView(view)
  previewView = { view, win }
  previewUrl = entry.url
  void view.webContents.loadURL(entry.url).catch(() => {
    // a server that died before the load: the pane shows the error page;
    // the state stays honest (open, with the URL it tried)
  })
  win.once('closed', () => {
    if (previewView?.view === view) {
      previewView = null
      previewUrl = null
    }
  })
  return { open: true, url: entry.url, error: null }
}

function previewState(): { open: boolean; url: string | null } {
  return { open: previewView !== null, url: previewUrl }
}

/* ---------------- IPC: sumarul sesiunii (row 29) ---------------- */

export function regSession(): void {
  // same pattern as memory:extract (plan 2.6 item 7): validation lives next to
  // the decision (sessionCompact.ts), a wrong IPC payload is a skip, never a
  // throw; main never writes the session itself (the renderer owns it)
  const watched = new WeakSet<Electron.WebContents>()
  ipcMain.handle('session:compact', (ev, req: unknown): Promise<SessionCompactResult> => {
    const sender = ev?.sender
    if (sender && !watched.has(sender)) {
      watched.add(sender)
      sender.once?.('destroyed', () => cancelOwnedCompactions(sender.id))
      sender.on?.('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) cancelOwnedCompactions(sender.id)
      })
    }
    return compactSession(req, sender?.id ?? 0)
  })
  ipcMain.handle('session:cancel-compact', (ev, requestId: unknown) => cancelSessionCompaction(requestId, ev?.sender?.id ?? 0))
}
