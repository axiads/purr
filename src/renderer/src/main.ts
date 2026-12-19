/* ============================================================
   Purr - local AI companion. Electron desktop app.
   Design identical to the HTML prototype; data now comes from
   the real file system and the local Ollama engine over IPC
   (window.purr, exposed by the preload). Demo fallback when
   Ollama is not running. UI language: English.

   Row 53: this module is the composition root. The code lives in
   shell/ (layout, panels, theme, persistence, the typed UI event
   bus) and in domains/ (workspace, chat, canvas, providers,
   onboarding), each behind its index.ts; this file wires them
   (the hooks the shell reads, the full re-render, the Escape
   order, the standalone explorer/source-control modules) and
   boots the app.
   ============================================================ */

import { setRichNotifier, setLinkOpener } from './richRender'
// row 47 (ux-batch-3) parts 1/4/5/6: the pure layout rules (project view id,
// editor/chat split, attachment chips, folder menu), shared with main and
// the unit tests
import { folderMenuItems, type FolderAction } from '../../shared/layoutUx'
// row 50 (ux-fixes): the pure rules of the owner's additions 1-8
import { autoTitleFor, fixProjectSessionFolders } from '../../shared/uxFixes'
import { api, toast, $, schedulePersist, flushPersist, settings, setSettings, setPersistBody, leaveExpandedEditor, closeEditorView, applySplitLayout, openEditorView, setEditorExpanded, editorExpanded, editorSplitRatio, initSplitDivider, chatDockWidth, applyRightPanelWidth, initRightPanelDrag, setLayoutHooks, setEditorSplitRatio, setChatDockWidth, setRenderAll, renderAll, initTooltips, syncRightPanelVisibility } from './shell'
import { cur, newSession, projectViewId, state, projects, activeProjectId, bumpUidPast, setActiveProjectId, setProjects, persistBody, currentSessionProject, currentSessionProjectRoot, attachPathsToSession, renderSessions, renderHeader, renderProjectView, syncNewSessionButton, explorerSession, ensureSessionForProjectView, folderLockedToProject, pickWorkFolder, chooseFolderAgain, closeWorkFolder, revealWorkFolder } from './domains/workspace'
import type { Session } from './domains/workspace'
// row 43 (explorer-editor) + row 45 part 4: the explorer tree, the internal
// editor and the source-control panel (standalone modules of the workspace)
import { explorerSyncSession, initExplorerEditor, initSourceControl, scmSyncSection, initSearch } from './domains/workspace'
import { initTrajectory, rightTab, setRightTab } from './domains/chat'
import { engine, selectedModel, renderEngine, refreshEngineStatus, initSettingsPanel, bootEngines } from './domains/providers'
import { syncPermUI, syncThinkUI, renderMessages, renderActiveFiles, updateSendState, renderProcesses, scheduleComposerMeter, renderReasonMenu, setStopUi, startProcessesPoll } from './domains/chat'
import { leaveExpandedCanvas, renderArtifactsList, setRightView, canvasViewOpen, canvasExpanded, applyCanvasViewport, toggleChatCanvas } from './domains/canvas'
import { initOnboarding } from './domains/onboarding'
// row 67: the update pill, dialog and About switch (main does the work)
import { initUpdateView } from './updateView'

// the shell's debounced writer saves the workspace snapshot
setPersistBody(persistBody)
// the full re-render the domains ask for (renderAll)
setRenderAll(renderApp)
// what the shell's layout reads from the domains
setLayoutHooks({
  canvasExpanded: () => canvasExpanded,
  rightPanelDragged: () => applyCanvasViewport(),
  projectViewShown: () => projectViewId !== null,
  // owner 2026-12-19: a folder-less chat hides the right panel unless the
  // canvas earns it
  hasWorkFolder: () => !!explorerSession()?.workFolder,
  canvasViewOpen: () => canvasViewOpen,
  toggleCanvas: () => toggleChatCanvas(),
})

// richRender toasts through this hook (setDomUpdater pattern of agentView.ts)
setRichNotifier(toast)
// row 47 part 2: a chat link opens in the system browser through main (the
// app window never navigates); a refused URL says so
setLinkOpener((url) => {
  void api.win.openExternal(url).then((ok) => { if (!ok) toast('That link cannot be opened', '!') }, () => undefined)
})

// Esc leaves the expanded view (the setup modal manages its own Escape and
// sits above the overlay; the other Escape handlers keep running)
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return
  if ($('#setupModal')?.classList.contains('open')) return
  if (leaveExpandedCanvas()) return
  // row 43: Esc leaves the expanded editor the same way
  leaveExpandedEditor()
})

async function renderApp(): Promise<void> {
  const s = cur()
  if (!s) return
  syncPermUI()
  syncThinkUI()
  renderSessions()
  // row 47 part 1: the project view (or the chat) in the main area
  renderProjectView()
  renderHeader()
  syncNewSessionButton()
  applySplitLayout()
  renderMessages()
  renderArtifactsList()
  await renderActiveFiles()
  updateSendState()
  // row 48 part 6: the Processes strip follows the session
  void renderProcesses()
  // row 43: the explorer section's rule + the session's tabs/tree sync
  explorerSyncSession()
  // row 45 part 4: the source-control panel's rule + status refresh
  scmSyncSection()
}

/* ---------------- startup ---------------- */

async function boot(): Promise<void> {
  const persisted = await api.store.get()
  // M5: setarile se incarca inainte de prima probe, ca defaultModel sa aleaga
  try {
    setSettings(await api.settings.get())
  } catch { /* fallback: default-urile din memorie */ }
  // the setup wizard (first run, hardware, local installs)
  const setupView = initOnboarding({ onSettingsChanged: (s) => { setSettings(s); scheduleComposerMeter() } })
  // the settings popover (connections, presets, Test connection, memory, skills)
  initSettingsPanel({
    // row 58 part 2: a permission change in Settings > Agent moves the pill
    onChange: (s) => { setSettings(s); scheduleComposerMeter(); syncPermUI() },
    currentProject: currentSessionProject,
    getProjectRoot: currentSessionProjectRoot,
    projectName: (id) => projects.find((p) => p.id === id)?.name ?? null,
  })
  initUpdateView()

  // row 43 (explorer-editor): the explorer tree + the internal editor; the
  // hooks are the pieces of main.ts the module must not own (session, toast,
  // persistence, the '+ Add' attach, the right-panel views and the row 34
  // (A2) expand geometry)
  initExplorerEditor({
    // row 47 part 1: the project view's pseudo session while it shows
    getSession: explorerSession,
    toast,
    schedulePersist,
    flushPersist,
    attachFiles: (paths) => { void attachPathsToSession(paths) },
    setRightView: (mode) => setRightView(mode),
    isRightViewOpen: () => canvasViewOpen,
    openEditorView,
    closeEditorView,
    toggleEditorExpand: () => setEditorExpanded(!editorExpanded),
    isEditorExpanded: () => editorExpanded,
    // row 47 parts 1/6: the project view needs a session before a file opens;
    // the Explorer root row's folder actions
    ensureSession: ensureSessionForProjectView,
    folderMenu: () => folderMenuItems({ hasFolder: !!explorerSession()?.workFolder, inProject: folderLockedToProject() }),
    folderAction: (action: FolderAction) => {
      if (action === 'change') void pickWorkFolder()
      else if (action === 'close') closeWorkFolder()
      else void revealWorkFolder()
    },
    // row 59 part 2: the refused folder's Choose folder (the picker approves)
    chooseFolderAgain,
  })
  // row 45 part 4: the source-control panel (the same hook pattern)
  initSourceControl({
    getSession: explorerSession,
    toast,
    isRightViewOpen: () => canvasViewOpen,
    flushPersist,
    // owner 2026-12-18: source control is its own right-panel tab; the tab
    // bar lives in the chat domain
    getRightTab: () => rightTab(),
    setRightTab: (tab) => setRightTab(tab),
  })
  // row 34 (A4): the persisted right-panel width and its drag handle
  applyRightPanelWidth(settings.rightPanelWidth)
  initRightPanelDrag()
  // owner 2026-12-17: the right panel's Explorer / Trajectory tabs
  initTrajectory()
  // owner 2026-12-17: the header's search icon opens the session search modal
  initSearch()
  // row 47 part 4: the persisted editor/chat ratio and its divider
  setEditorSplitRatio(settings.editorSplitRatio ?? null)
  initSplitDivider()
  // row 56 part 7: the app tooltip (data-tip; native titles are invisible on Linux)
  initTooltips()
  // row 49 part 14: the LEFT sidebar is a fixed 288px now (no resize
  // handle, the persisted leftPanelWidth is ignored); row 49 part 13: the
  // chat dock's width starts from the persisted setting
  setChatDockWidth(settings.chatDockWidth ?? null)
  // row 02: projects are owned by main; the sidebar groups read its cache
  try {
    setProjects(await api.projects.list())
  } catch { setProjects([]) }
  // row 42 part 8: the active project survives a restart (persisted with the
  // state); a stale id (the project removed elsewhere) falls back to none
  if (typeof persisted?.activeProjectId === 'string' && projects.some((p) => p.id === persisted.activeProjectId)) {
    setActiveProjectId(persisted.activeProjectId)
  }
  if (persisted && Array.isArray(persisted.sessions) && persisted.sessions.length) {
    state.sessions = persisted.sessions as Session[]
    state.currentId = persisted.currentId && state.sessions.some((s) => s.id === persisted.currentId)
      ? persisted.currentId
      : state.sessions[0].id
    // row 42 part 13: advance the id counter past every persisted id before
    // any new one is handed out (the two-active-rows bug of the row)
    for (const sess of state.sessions) bumpUidPast(sess)
    // row 50 (owner additions 3/4): persisted sessions are fixed on load - a
    // project session with no folder gets its project's folder, a session
    // with messages never stays 'New session'
    let fixedOnLoad = fixProjectSessionFolders(state.sessions, projects)
    for (const sess of state.sessions) {
      const t = autoTitleFor(sess)
      if (t) { sess.title = t; fixedOnLoad++ }
    }
    if (fixedOnLoad > 0) schedulePersist()
    if (persisted.selectedModel) engine.selected = persisted.selectedModel
    if (persisted.selectedProvider) engine.selectedProvider = persisted.selectedProvider
    if (persisted.theme === 'light') {
      document.documentElement.dataset.theme = 'light'
      $('#icoMoon').style.display = 'none'
      $('#icoSun').style.display = ''
    }
    // row 14: the toggle that needed the seeded last level is gone
    // (row 45 part 8); the sessions keep their persisted reasoning choice
    // row 48 part 4: a run in progress (or awaiting confirm) when the app
    // closed is marked interrupted: the card shows the note and a Retry
    // button that resends the request
    state.sessions.forEach((s) => s.messages.forEach((m) => {
      if (m.kind === 'run' && (m.status === 'running' || m.confirm)) {
        m.status = 'stopped'
        m.interrupted = true
        m.confirm = null
        m.confirmAnswer = m.confirmAnswer ?? 'inactive'
        if (!m.error) m.error = 'This run was interrupted because the app restarted.'
        m.steps.forEach((st) => { if (st.state === 'active' || st.state === 'pending') st.state = 'stopped' })
      }
    }))
  } else {
    // row 57 part 2 (owner decision 2026-12-16): a fresh profile starts
    // clean - one empty session, no demo sessions. Row 87 item 3 removed
    // the optional 'Try an example prompt' link the empty chat used to offer
    const first = newSession()
    state.currentId = first.id
  }

  renderReasonMenu()
  renderEngine()
  // row 48 part 6: the Processes strip polls while the app runs
  startProcessesPoll()
  await renderAll()
  // owner 2026-12-19: the restored session decides the right panel's place
  syncRightPanelVisibility()
  await refreshEngineStatus()
  setStopUi(false)
  // row 21 (README item (a)): decizia de a deschide wizard-ul se ia DOAR
  // dupa ce sonda de provideri a boot-ului si-a dat raspunsul (refreshEngineStatus
  // de mai sus); se deschide doar cand niciun provider nu e online si
  // setupDismissed e false (R02/R07)
  // row 69: the launch decision (shared/engineBoot.ts): a managed engine
  // that is down starts again, an offline saved connection is retried, and
  // the wizard opens only with nothing set up
  void bootEngines(() => setupView.maybeOpenFirstRunWizard(false))
}

void boot()
