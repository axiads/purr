/**
 * Preload: expun rendererului un API strict prin contextBridge.
 * Nu se expun node/fs/dialog direct: doar canale IPC numite, cu tipuri
 * din src/shared/types.ts. sandbox = true in fereastra principala.
 */
import { contextBridge, ipcRenderer, webUtils, IpcRendererEvent } from 'electron'
import type { ApplyOptimizeResult, CatalogModel, ChatChunk, ChatRequest, EngineId, EngineProbeResult, EndpointStatusMap, EndpointTestResult, ExplorerEntry, ExplorerReadResult, ExplorerSaveResult, FileReadResult, FileInfo, GitChange, InvalidSkill, LocalModelInfo, MemoryAddOutcome, MemoryFact, ModelSearchResult, ModelSource, OptimizeReport, ParsedDocument, PersistedState, Project, ProviderKind, PurrApi, Recommendation, ServerInfoResult, TooLargeOption, SessionCompactResult, Settings, SetupProbeResult, SetupProgress, SetupTaskResult, SkillMeta, ScmDiffMode, ScmLog, ScmResult, ScmStatus, UndoResult, McpServerStatus, EngineTuningPreview, ModelDeletePlan, EngineLiveStats } from '../shared/contracts/types'
import type { AgentEvent, AgentStartRequest, ProcessInfoView } from '../shared/contracts/agent'
import type { UpdateStatus } from '../shared/updateCheck'

const api: PurrApi = {
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized') as Promise<boolean>,
    onMaximized: (cb: (maximized: boolean) => void) => {
      const listener = (_ev: IpcRendererEvent, maximized: boolean) => cb(maximized)
      ipcRenderer.on('win:maximized', listener)
      return () => ipcRenderer.removeListener('win:maximized', listener)
    },
    // row 30: the hidden-test-mode visibility probe, wired only when the app
    // itself runs with PURR_TEST_HIDDEN=1 (main registers the handler under
    // the same flag); normal runs never see this method
    // row 47 part 2: a chat link click; main repeats the scheme check
    openExternal: (url: string) => ipcRenderer.invoke('win:open-external', url) as Promise<boolean>,
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? {
          isVisible: () => ipcRenderer.invoke('win:test-is-visible') as Promise<boolean | null>,
          // row 47 part 2: the URLs recorded instead of opened (test mode only)
          testExternalOpens: () => ipcRenderer.invoke('win:test-external-opens') as Promise<string[]>,
          // row 79 (O12/O13): the application menu as set; emit 'session-end'
          testMenu: () => ipcRenderer.invoke('win:test-menu') as Promise<{ packaged: boolean; items: Array<{ label: string; role: string | null; accelerator: string | null }> }>,
          testSessionEnd: () => ipcRenderer.invoke('win:test-session-end') as Promise<boolean>,
        }
      : {}),
  },
  engine: {
    probe: () => ipcRenderer.invoke('engine:probe') as Promise<EngineProbeResult>,
    status: () => ipcRenderer.invoke('engine:status') as Promise<EngineProbeResult>,
    // row 46 part 1: the per-endpoint live status map of the Connections cards
    endpointStatus: () => ipcRenderer.invoke('engine:endpointStatus') as Promise<EndpointStatusMap>,
    // row 49 part 5: the wizard's Test button; part 7: the server-reported
    // telemetry fields of a remote connection
    testEndpoint: (req: { baseUrl: string; apiKey?: string; preset?: string; providerId?: string }) => ipcRenderer.invoke('engine:testEndpoint', req) as Promise<EndpointTestResult>,
    serverInfo: (req: { baseUrl: string; kind: ProviderKind; providerId?: string; model?: string }) => ipcRenderer.invoke('engine:serverInfo', req) as Promise<ServerInfoResult>,
    chat: (req: ChatRequest) => ipcRenderer.invoke('engine:chat', req) as Promise<boolean>,
    stop: (requestId: string) => ipcRenderer.invoke('engine:stop', requestId) as Promise<void>,
    onChunk: (cb: (chunk: ChatChunk) => void) => {
      const listener = (_ev: IpcRendererEvent, chunk: ChatChunk) => cb(chunk)
      ipcRenderer.on('engine:chunk', listener)
      return () => ipcRenderer.removeListener('engine:chunk', listener)
    },
  },
  agent: {
    start: (req: AgentStartRequest) => ipcRenderer.invoke('agent:start', req) as Promise<string>,
    onEvent: (cb: (ev: AgentEvent) => void) => {
      const listener = (_ev: IpcRendererEvent, agentEv: AgentEvent) => cb(agentEv)
      ipcRenderer.on('agent:event', listener)
      return () => ipcRenderer.removeListener('agent:event', listener)
    },
    // row 48 part 4: the invoke resolves with whether the confirm was applied
    confirm: (runId: string, approved: boolean) => ipcRenderer.invoke('agent:confirm', runId, approved) as Promise<boolean>,
    stop: (runId: string) => ipcRenderer.invoke('agent:stop', runId) as Promise<void>,
    // row 48 part 10: a steer note for the active run (the loop delivers it
    // as a user message at the next turn)
    note: (runId: string, text: string) => ipcRenderer.invoke('agent:note', runId, text) as Promise<boolean>,
    // row 10: the undo channel; main reads the work folder from the
    // persisted session, the renderer only sends { runId, sessionId }
    undo: (req: { runId: string; sessionId: string }) => ipcRenderer.invoke('agent:undo', req) as Promise<UndoResult>,
    // row 48 part 9a: the diff text of one changed file, for the editor tab
    runDiff: (req: { runId: string; sessionId: string; rel: string }) => ipcRenderer.invoke('agent:run-diff', req) as Promise<{ ok: boolean; diff: string | null; error?: string }>,
    runFile: (req: { runId: string; sessionId: string; rel: string }) => ipcRenderer.invoke('agent:run-file', req) as Promise<{ ok: boolean; text: string | null; error?: string }>,
    // row 48 part 6: the 'Processes' strip of the right panel
    processes: {
      list: (sessionId: string) => ipcRenderer.invoke('agent:processes:list', sessionId) as Promise<ProcessInfoView[]>,
      tail: (id: string, tail?: number) => ipcRenderer.invoke('agent:processes:tail', id, tail) as Promise<string>,
      stop: (id: string) => ipcRenderer.invoke('agent:processes:stop', id) as Promise<boolean>,
      stopSession: (sessionId: string) => ipcRenderer.invoke('agent:processes:stop-session', sessionId) as Promise<void>,
      openExternal: (url: string) => ipcRenderer.invoke('agent:processes:open-external', url) as Promise<boolean>,
      previewOpen: (id: string) => ipcRenderer.invoke('agent:processes:preview-open', id) as Promise<{ open: boolean; url: string | null; error: string | null }>,
      previewClose: () => ipcRenderer.invoke('agent:processes:preview-close') as Promise<void>,
      previewState: () => ipcRenderer.invoke('agent:processes:preview-state') as Promise<{ open: boolean; url: string | null }>,
    },
  },
  docs: {
    parse: (path: string) => ipcRenderer.invoke('docs:parse', path) as Promise<ParsedDocument>,
    // row 40: the parse-cache counters, exposed ONLY in test mode
    // (PURR_TEST_HIDDEN=1); main registers the handler under the same flag
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? { parseCacheStats: () => ipcRenderer.invoke('docs:parse-cache-stats') as Promise<{ entries: number; bytes: number; hits: number; misses: number }> }
      : {}),
  },
  fs: {
    pickFolder: () => ipcRenderer.invoke('fs:pick-folder') as Promise<string | null>,
    // row 48 part 7: the path of a dropped file (Electron removed File.path)
    // row 57 part 5a: the path of a real dropped file is reported to main,
    // which lets the read channels open exactly that file (the read gate);
    // a File built in script has no path and approves nothing
    getPathForFile: (file: File) => {
      const p = webUtils.getPathForFile(file)
      if (typeof p === 'string' && p !== '') ipcRenderer.sendSync('fs:approve-dropped', p)
      return p
    },
    // row 47 part 6: queue the next folder dialog's answer, ONLY in test
    // mode (PURR_TEST_HIDDEN=1); main registers the handler under the flag
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? {
          testQueuePickFolder: (p: string | null) => ipcRenderer.invoke('fs:test-queue-pick-folder', p) as Promise<boolean>,
          // row 59 part 2: the open-files dialog's next answer (test mode only)
          testQueuePickFiles: (ps: string[]) => ipcRenderer.invoke('fs:test-queue-pick-files', ps) as Promise<boolean>,
        }
      : {}),
    pickFiles: () => ipcRenderer.invoke('fs:pick-files') as Promise<string[]>,
    listFolder: (path: string) => ipcRenderer.invoke('fs:list-folder', path) as Promise<FileInfo[]>,
    stat: (path: string) => ipcRenderer.invoke('fs:stat', path) as Promise<FileInfo>,
    readFile: (path: string) => ipcRenderer.invoke('fs:read-file', path) as Promise<FileReadResult>,
    // row 77 part 3: an attached DOCX/XLSX in the default app (read gate first)
    openDefault: (path: string) => ipcRenderer.invoke('fs:open-default', path) as Promise<{ ok: boolean; path: string | null; error: string | null }>,
    writeFile: (path: string, content: string) => ipcRenderer.invoke('fs:write-file', path, content) as Promise<void>,
    saveDialog: (defaultName: string, baseDir: string | null) =>
      ipcRenderer.invoke('dialog:save', defaultName, baseDir) as Promise<string | null>,
  },
  // row 24 (canvas): registration of the session's artifact versions for
  // purr-artifact:// serving; main validates the payload and replaces its
  // map whole (empty entries on a session switch clear it). Row 64 part 4:
  // the optional theme travels with the serve call; testServed is the
  // hidden-mode window into the FINAL served document.
  artifacts: {
    serve: (req: { sessionId: string; entries: { id: string; n: number; content: string }[]; theme?: { colorScheme: 'light' | 'dark'; thumb: string; thumbHover: string } }) =>
      ipcRenderer.invoke('artifacts:serve', req) as Promise<boolean>,
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? {
          testServed: (req: { id: string; n: number }) =>
            ipcRenderer.invoke('artifacts:test-served', req) as Promise<{ html: string | null; theme: { colorScheme: 'light' | 'dark'; thumb: string; thumbHover: string } | null }>,
        }
      : {}),
  },
  export: {
    pdf: (req: { html: string; defaultName: string; baseDir: string | null }) =>
      ipcRenderer.invoke('export:pdf', req) as Promise<string | null>,
    // row 64 part 2: produce a real file (pdf, docx, xlsx, csv, md, txt,
    // html, json) - the artifact cards' Save as and any renderer flow
    document: (req: { format: string; source: string; content: string; fileName: string; baseDir: string | null }) =>
      ipcRenderer.invoke('export:document', req) as Promise<string | null>,
  },
  store: {
    get: () => ipcRenderer.invoke('store:get') as Promise<PersistedState | null>,
    save: (state: PersistedState) => ipcRenderer.invoke('store:save', state) as Promise<void>,
  },
  // row 42 part 9: the sidebar's version label is filled from here at boot
  // (app.getVersion() in main); no hardcoded version stays in index.html
  app: {
    version: () => ipcRenderer.invoke('app:version') as Promise<string>,
    openDataFolder: () => ipcRenderer.invoke('app:open-data-folder') as Promise<boolean>,
    // row 46 part 1: how often the Connections status refreshes while the
    // settings are open (30 s). The test-only override PURR_TEST_SETTINGS_REFRESH_MS
    // is honoured ONLY with PURR_TEST_HIDDEN=1 (the row 39 pattern), so a test
    // can see "stopping the fake turns the card Offline" within one refresh.
    testSettingsRefreshMs: (() => {
      if (process.env['PURR_TEST_HIDDEN'] === '1') {
        const n = Number(process.env['PURR_TEST_SETTINGS_REFRESH_MS'])
        if (Number.isFinite(n) && n >= 200) return Math.min(600000, Math.round(n))
      }
      return 30000
    })(),
  },
  // row 67: the update check; the renderer can only ask check, download,
  // install, cancel and open (main picks the URL); status is pushed too
  update: {
    status: () => ipcRenderer.invoke('update:status') as Promise<UpdateStatus>,
    check: () => ipcRenderer.invoke('update:check') as Promise<UpdateStatus>,
    download: () => ipcRenderer.invoke('update:download') as Promise<UpdateStatus>,
    cancel: () => ipcRenderer.invoke('update:cancel') as Promise<UpdateStatus>,
    install: () => ipcRenderer.invoke('update:install') as Promise<UpdateStatus>,
    open: (which: 'download' | 'release') => ipcRenderer.invoke('update:open', which) as Promise<boolean>,
    onStatus: (cb: (s: UpdateStatus) => void) => {
      const listener = (_ev: IpcRendererEvent, s: UpdateStatus) => cb(s)
      ipcRenderer.on('update:status', listener)
      return () => ipcRenderer.removeListener('update:status', listener)
    },
    // the install calls recorded instead of run (hidden test mode only;
    // main registers the channel under the same flag)
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? { testCalls: () => ipcRenderer.invoke('update:test-calls') as Promise<Array<{ op: string; args: unknown[] }>> }
      : {}),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get') as Promise<Settings>,
    set: (s: Settings) => ipcRenderer.invoke('settings:set', s) as Promise<Settings>,
  },
  // row 25 (skills): the list carries the valid + the invalid skills (with
  // their reason, plan §6); import copies the picked folder in main; open
  // asks the desktop file manager for the skill's folder
  skills: {
    list: (req?: { projectRoot?: string | null }) =>
      ipcRenderer.invoke('skills:list', req ?? {}) as Promise<{ skills: SkillMeta[]; invalid: InvalidSkill[] }>,
    import: (req: { folder: string }) =>
      ipcRenderer.invoke('skills:import', req) as Promise<{ name: string; copied: number }>,
    open: (req: { name: string; scope?: 'global' | 'project'; projectRoot?: string | null }) =>
      ipcRenderer.invoke('skills:open', req) as Promise<boolean>,
    // row 46 part 3: Add skill > From URL (fetch + preview, then install),
    // Create new and Remove; the rules live in skillsUrl.ts / skills.ts in main
    fetchUrl: (req: { url: string }) =>
      ipcRenderer.invoke('skills:fetchUrl', req) as Promise<{ previewId: string; name: string; description: string; skillText: string; files: { path: string; size: number }[]; url: string }>,
    installFromUrl: (req: { previewId: string }) =>
      ipcRenderer.invoke('skills:installFromUrl', req) as Promise<{ name: string; copied: number }>,
    create: (req: { name: string; description: string; body: string }) =>
      ipcRenderer.invoke('skills:create', req) as Promise<{ name: string }>,
    remove: (req: { name: string }) =>
      ipcRenderer.invoke('skills:remove', req) as Promise<boolean>,
  },
  // row 26 (mcp): the enabled stdio servers start their sessions lazily in
  // main, so the dot, the tool list and the log of the settings rows are
  // real; the payload is empty (§5)
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status') as Promise<McpServerStatus[]>,
  },
  // row 43 (explorer-editor): the file explorer and the internal editor;
  // main resolves the work folder from the persisted session and the
  // containment (row 40 rules), the renderer only sends relative paths
  explorer: {
    list: (req: { sessionId: string; rel: string }) =>
      ipcRenderer.invoke('explorer:list', req) as Promise<{ entries: ExplorerEntry[]; error: string | null; needsFolder?: boolean }>,
    // row 50 (owner addition 5): the header's 'N files in folder'
    count: (req: { sessionId: string }) =>
      ipcRenderer.invoke('explorer:count', req) as Promise<{ count: number | null; more: boolean }>,
    read: (req: { sessionId: string; rel: string }) =>
      ipcRenderer.invoke('explorer:read', req) as Promise<ExplorerReadResult>,
    search: (req: { sessionId: string; query: string }) =>
      ipcRenderer.invoke('explorer:search', req) as Promise<{ matches: string[]; error: string | null }>,
    save: (req: { sessionId: string; rel: string; content: string }) =>
      ipcRenderer.invoke('explorer:save', req) as Promise<ExplorerSaveResult>,
    gitStatus: (req: { sessionId: string }) =>
      ipcRenderer.invoke('explorer:git-status', req) as Promise<{ available: boolean; changes: GitChange[] } | null>,
    runChanges: (req: { sessionId: string; runIds: string[]; marks?: boolean }) =>
      ipcRenderer.invoke('explorer:run-changes', req) as Promise<{ changes: GitChange[] }>,
    // row 47 part 6: open the work folder in the system file manager
    reveal: (req: { sessionId: string }) =>
      ipcRenderer.invoke('explorer:reveal', req) as Promise<{ ok: boolean; path: string | null; error: string | null }>,
    // row 77 part 3: a DOCX/XLSX/HTML of the work folder in the default app
    openDefault: (req: { sessionId: string; rel: string }) =>
      ipcRenderer.invoke('explorer:open-default', req) as Promise<{ ok: boolean; path: string | null; error: string | null }>,
    // row 87 item 7: a file or folder of the work folder to the Trash
    trash: (req: { sessionId: string; rel: string }) =>
      ipcRenderer.invoke('explorer:trash', req) as Promise<{ ok: boolean; error: string | null; path: string | null }>,
    // row 77 (test mode only, main registers the handlers under the same
    // flag): a purr-pdf: URL fetched through the real protocol, and the
    // window's frame tree (the viewer's frames)
    ...(process.env['PURR_TEST_HIDDEN'] === '1'
      ? {
          testPdfFetch: (url: string) =>
            ipcRenderer.invoke('pdf:test-fetch', url) as Promise<{ status: number; contentType: string | null; head: string }>,
          testFrames: () =>
            ipcRenderer.invoke('pdf:test-frames') as Promise<Array<{ url: string; parentUrl: string | null; pid: number }>>,
        }
      : {}),
  },
  // row 45 part 4: the source-control panel; main spawns the system git
  // binary (no shell) in the work folder resolved from the persisted session
  scm: {
    status: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:status', req) as Promise<ScmStatus | null>,
    diff: (req: { sessionId: string; rel: string; mode: ScmDiffMode }) =>
      ipcRenderer.invoke('scm:diff', req) as Promise<ScmResult>,
    stage: (req: { sessionId: string; paths: string[] }) =>
      ipcRenderer.invoke('scm:stage', req) as Promise<ScmResult>,
    unstage: (req: { sessionId: string; paths: string[] }) =>
      ipcRenderer.invoke('scm:unstage', req) as Promise<ScmResult>,
    stageAll: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:stage-all', req) as Promise<ScmResult>,
    unstageAll: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:unstage-all', req) as Promise<ScmResult>,
    commit: (req: { sessionId: string; message: string }) =>
      ipcRenderer.invoke('scm:commit', req) as Promise<ScmResult>,
    push: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:push', req) as Promise<ScmResult>,
    pull: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:pull', req) as Promise<ScmResult>,
    // owner 2026-12-18: the VS Code-style graph (commits, refs, outgoing)
    log: (req: { sessionId: string }) =>
      ipcRenderer.invoke('scm:log', req) as Promise<ScmLog | null>,
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list') as Promise<Project[]>,
    add: (req: { rootFolder: string; name?: string }) => ipcRenderer.invoke('projects:add', req) as Promise<Project>,
    rename: (req: { id: string; name: string }) => ipcRenderer.invoke('projects:rename', req) as Promise<Project>,
    remove: (req: { id: string }) => ipcRenderer.invoke('projects:remove', req) as Promise<void>,
    instructions: (req: { id: string }) => ipcRenderer.invoke('projects:instructions', req) as Promise<{ instructions: string | null }>,
    pick: () => ipcRenderer.invoke('projects:pick') as Promise<string | null>,
  },
  memory: {
    // row 03: memory.json e al main-ului; preload-ul doar leaga canalele numite
    list: (req?: { scope?: string | null }) => ipcRenderer.invoke('memory:list', req) as Promise<MemoryFact[]>,
    remove: (req: { id: string }) => ipcRenderer.invoke('memory:remove', req) as Promise<boolean>,
    extract: (req: { sessionId: string }) => ipcRenderer.invoke('memory:extract', req) as Promise<{ extracted: number }>,
    // row 42 part 18: o cerere explicita de a memora, in chat simplu; null cand
    // o intrare echivalenta exista deja (a fost refresh-uit, nu duplicata)
    add: (req: { fact: string; projectId?: string | null }) => ipcRenderer.invoke('memory:add', req) as Promise<MemoryAddOutcome>,
    // row 89: the v1 migration backup (existence + full path) for the Settings notice
    backup: () => ipcRenderer.invoke('memory:backup') as Promise<{ exists: boolean; path: string }>,
  },
  session: {
    // row 29: the session-summary channel; main owns the decision and the
    // model call, the renderer only forwards the intent
    cancelCompact: (requestId: string) => ipcRenderer.invoke('session:cancel-compact', requestId) as Promise<boolean>,
    compact: (req: { sessionId: string; upTo: number; manual: boolean; requestId?: string }) =>
      ipcRenderer.invoke('session:compact', req) as Promise<SessionCompactResult>,
  },
  setup: {
    // row 17: wizard-ul de instalare doar leaga canalele numite; deciziile
    // (hardware, detectie, recomandare, catalog) sunt ale main-ului
    probe: () => ipcRenderer.invoke('setup:probe') as Promise<SetupProbeResult>,
    recommend: () => ipcRenderer.invoke('setup:recommend') as Promise<Recommendation[]>,
    catalog: () => ipcRenderer.invoke('setup:catalog') as Promise<CatalogModel[]>,
    // row 71 part 2: intrarile 'Too large' ale listei Other options din wizard
    tooLarge: () => ipcRenderer.invoke('setup:too-large') as Promise<TooLargeOption[]>,
    // row 84 part 2: the model search of the settings redesign (row 83 UI):
    // catalog + Strata packs + Hugging Face GGUF repos; offline or timeout
    // answers the local rows with a note
    search: (req: { query: string }) =>
      ipcRenderer.invoke('setup:model-search', req) as Promise<ModelSearchResult>,
    // row 76: the Optimize panel reads the engines' current settings from
    // their own documented endpoints (main cites every one)
    optimize: () => ipcRenderer.invoke('setup:optimize') as Promise<OptimizeReport>,
    // row 76: 'Apply' on an engine purr manages (row 70's tuning seam); the
    // restart runs through the existing stop + start path with progress
    applyOptimize: (req: { engine: EngineId; modelId?: string }) =>
      ipcRenderer.invoke('setup:apply-optimize', req) as Promise<ApplyOptimizeResult>,
    // row 19 (§2.2): task-urile de instalare/download/start si controlul lor;
    // progresul e push (setup:progress), throttled in main
    install: (req: { engine: EngineId }) => ipcRenderer.invoke('setup:install', req) as Promise<SetupTaskResult>,
    download: (req: { modelId: string } | { custom: ModelSource }) =>
      ipcRenderer.invoke('setup:download', req) as Promise<SetupTaskResult>,
    start: (req: { engine: EngineId; modelId?: string }) => ipcRenderer.invoke('setup:start', req) as Promise<SetupTaskResult>,
    stop: (req: { engine: EngineId }) => ipcRenderer.invoke('setup:stop', req) as Promise<boolean>,
    remove: (req: { engine: EngineId } | { modelId: string }) => ipcRenderer.invoke('setup:remove', req) as Promise<boolean>,
    deletePlan: (req: { modelId: string }) => ipcRenderer.invoke('setup:deletePlan', req) as Promise<ModelDeletePlan>,
    liveStats: (req: { providerId: string }) => ipcRenderer.invoke('setup:liveStats', req) as Promise<EngineLiveStats | null>,
    cancel: (req: { taskId: string }) => ipcRenderer.invoke('setup:cancel', req) as Promise<boolean>,
    // row 69: an engine's last output lines (Show log in the main window)
    engineLog: (req: { engine: EngineId }) => ipcRenderer.invoke('setup:engine-log', req) as Promise<string[]>,
    // row 82: 'Use an existing install...' (main shows the dialog and checks
    // the binary with its documented version/help command)
    pickEngineBinary: (req: { engine: EngineId }) =>
      ipcRenderer.invoke('setup:pick-engine-binary', req) as Promise<{ picked: boolean; ok: boolean; message: string }>,
    // row 21 (§7): modelele cunoscute de purr - catalog + GGUF-uri custom
    models: () => ipcRenderer.invoke('setup:models') as Promise<LocalModelInfo[]>,
    // row 70 (partea 2): tuning-ul de lansare (preview + overrides per
    // engine + model); deciziile (tuning, validare, persistare) sunt ale main-ului
    tuning: (req: { engine: EngineId; modelId?: string }) =>
      ipcRenderer.invoke('setup:tuning', req) as Promise<EngineTuningPreview>,
    tuningSet: (req: { engine: EngineId; modelId: string; overrides: Record<string, string> | null }) =>
      ipcRenderer.invoke('setup:tuning:set', req) as Promise<EngineTuningPreview>,
    onProgress: (cb: (p: SetupProgress) => void) => {
      const listener = (_ev: IpcRendererEvent, p: SetupProgress) => cb(p)
      ipcRenderer.on('setup:progress', listener)
      return () => ipcRenderer.removeListener('setup:progress', listener)
    },
  },
}

contextBridge.exposeInMainWorld('purr', api)