/**
 * Tipuri partajate intre procesul principal, preload si renderer.
 * Nu importa nimic din node/electron: trebuie sa fie sigure pentru
 * ambii side-uri (preload ruleaz cu sandbox).
 * Contractele providerilor si ale chatului stau in ./providers.
 */
import type { ChatChunk, ChatRequest, EngineProbeResult, EndpointStatusMap, EndpointTestResult, ProviderKind, ServerInfoResult } from './providers'
import type { AgentEvent, AgentStartRequest, ProcessInfoView, UndoResult } from './agent'
import type { Settings } from '../settings'
import type { MemoryFact, MemoryTarget } from '../memory'
import type { SessionCompactResult } from '../summary'
import type { UpdateStatus } from '../updateCheck'
import type { ApplyOptimizeResult, CatalogModel, EngineId, LocalModelInfo, ModelSearchResult, ModelSource, OptimizeReport, Recommendation, SetupProbeResult, SetupProgress, SetupTaskResult, TooLargeOption, EngineTuningPreview } from './setup'
// row 25: the skills contracts, type-only (the re-export below keeps them
// part of the shared surface; no runtime import crosses into shared)
import type { InvalidSkill, SkillMeta } from './skills'

export type { ChatChunk, ChatRequest, ChatStats, EngineProbeResult, EndpointStatus, EndpointStatusMap, EndpointTestResult, ServerInfoResult } from './providers'
export type { ModelMeta, ProviderInfo, ProviderKind } from './providers'
// row 13 (model controls design §1.1): tipurile de model controls, re-exportate
// aici ca restul contractelor; valorile (REASONING_LEVELS, SAMPLING_PRESETS) se
// importa direct din shared/modelConfig (modul pur)
export type { ReasoningLevel, SamplingParams, SamplingPreset, ModelConfig, ResolvedParams } from '../modelConfig'
export type { Settings } from '../settings'
// row 26: the MCP contracts (server configs, tool names, status rows)
export type { McpServerConfig } from '../settings'
export type { McpTool, McpToolName, McpRunTool, McpServerStatus } from '../mcp'
import type { McpServerStatus } from '../mcp'
export type { MemoryFact } from '../memory'

/** row 88 + 2026-12-18: the outcome of an explicit memory:add. The status
    tells an added save from a duplicate refresh (silent) and from a refused
    one (budget full: the chat names the zone and its fill instead of staying
    silent); the refusal carries the store state, not its entries (those stay
    main-side: they are the agent's observation payload). */
export interface MemoryAddOutcome {
  status: 'added' | 'duplicate' | 'refused' | 'ignored'
  fact: MemoryFact | null
  refusal: { target: MemoryTarget; scope: string; used: number; budget: number } | null
}
// row 29: the session-summary contract, re-exported here like the rest
export type { SessionCompactResult, SessionSummary } from '../summary'
// row 25: the skills contracts, re-exported here like the rest
export type { SkillMeta, InvalidSkill }
// row 10: the undo contract, re-exported here like the rest
export type { UndoResult } from './agent'
// row 26: the widened allowed-list type (ToolName | McpToolName)
export type { AllowedToolName } from './agent'
// row 17 (M5E): the setup contracts, re-exported here like the rest
export type { EngineId, GpuInfo, HardwareReport, EngineStatus, ModelSource, CatalogModel, Recommendation, TooLargeOption, SetupProgress, SetupProbeResult, SetupTaskResult, LocalModelInfo, EngineTuningPreview, TuningField, EngineTuningOverrideSet, SpeedEstimate, OptimizeFinding, OptimizeSuggestion, OptimizeEngineEntry, OptimizeReport, ApplyOptimizeResult, ModelSearchRow, ModelSearchResult } from './setup'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface FileInfo {
  path: string
  name: string
  /** extensia, minuscule, fara punct */
  ext: string
  /** dimensiune reala pe disc, in bytes */
  size: number
}

export type FileReadResult =
  | { kind: 'text'; text: string }
  | { kind: 'image'; dataUrl: string }

/** Rezultatul parse-ului unui document (contractul docs:parse, plan M2). */
export interface ParsedDocument {
  text: string
  /** PDF scanat: pagini fara strat de text; OCR-ul este in afara scope-ului */
  scanned?: boolean
  pages?: number
  sheets?: number
  /** row 52: the XLSX sheet names in workbook order (rows = the first one) */
  sheetNames?: string[]
  rows?: string[][]
  /** nume de fisiere/bucati lasate in afara contextului de chunker */
  omitted?: string[]
}

/**
 * Un proiect din sidebar (row 02): un folder ales cu dialogul nativ, afisat
 * ca grup separat. id-ul nu se deriva niciodata din nume (row 02); main-ul
 * e sursa de adevar (cache-ul din store.ts), rendererul doar trimite intentii.
 */
export interface Project {
  id: string
  name: string
  /** cale absoluta a folderului, doar din picker-ul nativ; niciodata schimbata la rename */
  rootFolder: string
  /** continutul cachat din <rootFolder>/.purr/instructions.md (limitat), citit la cerere */
  instructions?: string
  createdAt: number
}

/** owner 2026-12-18: the window geometry purr remembers between starts. */
export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
  /** true when the window was closed maximized; the next start maximizes */
  maximized: boolean
}

export interface PersistedState {
  version: number
  theme: 'dark' | 'light'
  selectedModel: string | null
  /** id-ul providerului modelului selectionat; null in date v1 */
  selectedProvider?: string | null
  currentId: string | null
  sessions: unknown[]
  /** setarile utilizatorului (schema v2, M5); main-ul e sursa de adevar */
  settings?: Settings
  /** proiectele (schema v3, row 02); main-ul e sursa de adevar, ca setarile */
  projects?: Project[]
  /** row 42 part 8: the project whose sessions the sidebar highlights as the
      active project (click on a project header); null or absent = none.
      Persisted across restarts through store:save like the rest of the state. */
  activeProjectId?: string | null
  /** owner 2026-12-18: the last window geometry (main-owned, like the
      settings): restored at the next start so a resized window stays resized. */
  windowBounds?: WindowBounds | null
  /** migrarile aplicate acestui fisier, ex: ['v1-to-v2'] */
  migrations?: string[]
  /** row 59 part 2: main's approval record (folders and files the user
      approved through a main-side picker or drop); main-owned like the
      settings, never read from a store:save payload, never sent to the
      renderer */
  approvals?: { roots: string[]; files: string[] }
}

/** Row 43 (explorer-editor): the file explorer tree entries and the
    internal editor's read/save results. The work folder is resolved by
    main from the persisted session; the renderer only ever sends paths
    relative to it (the agentUndo pattern). */
export interface ExplorerEntry {
  name: string
  /** '/'-separated, relative to the work folder */
  rel: string
  kind: 'dir' | 'file' | 'symlink'
  /** the row 43 part 1 dimmed folders (the row 40 skip list + release) */
  dimmed?: boolean
}

export type ExplorerReadNoticeReason = 'binary' | 'too-large' | 'rejected'

export type ExplorerReadResult =
  | { kind: 'text'; text: string; lang: string }
  | { kind: 'image'; dataUrl: string }
  /** row 77: viewUrl is the purr-pdf: URL of Chromium's viewer (main
      builds it); text is the 'Text' toggle, textNote says why it is empty */
  | { kind: 'pdf'; text: string; textNote?: string; viewUrl?: string | null }
  /** row 77 part 3: DOCX/XLSX extracted text, plus 'Open in the default app' */
  | { kind: 'document'; text: string; format: 'docx' | 'xlsx' }
  | { kind: 'notice'; reason: ExplorerReadNoticeReason; message: string }
  | { kind: 'error'; message: string }

export interface ExplorerSaveResult {
  ok: boolean
  /** the checkpoint run id of this save; the session's Undo covers it */
  runId?: string
  error?: string
  /** row 85 (F19): the file was saved but its undo checkpoint could not be
      recorded (no runId then); the editor shows it with the saved toast */
  warning?: string
}

/** Row 43 part 6: git change colouring (and the agent-changed files from
    the checkpoints, coloured the same way even outside git). */
export type GitChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed'

export interface GitChange {
  path: string
  status: GitChangeStatus
  /** Row 45 part 10 (owner addition, VS Code style): the porcelain
      refinement behind the collapsed status - a '?'+'?' record (untracked,
      the row shows U) and a conflict C record (the row shows C). */
  untracked?: boolean
  conflicted?: boolean
}

/** Row 45 part 4: the source-control panel state and results. The pure
    parsing/building lives in src/main/gitScm.ts (unit-tested); the 'scm:*'
    channels resolve the work folder from the persisted session like the
    explorer ones. */
export interface ScmChange {
  path: string
  /** raw index status char */
  x: string
  /** raw worktree status char ('?' for untracked) */
  y: string
}

export interface ScmStatus {
  available: boolean
  /** row 79 (O7): git itself is missing (macOS: no Command Line Tools) */
  gitMissing?: boolean
  branch: string
  detached: boolean
  ahead: number | null
  behind: number | null
  upstream: { remote: string; branch: string } | null
  changes: ScmChange[]
}

export type ScmDiffMode = 'staged' | 'unstaged' | 'untracked'

/** owner 2026-12-18 (VS Code-style graph): one commit of the SCM panel's
    Graph section: the short ref names pointing at it (local branches, remote
    heads, tags) and whether the upstream does not have it yet. */
export interface ScmCommit {
  hash: string
  short: string
  author: string
  subject: string
  refs: string[]
  outgoing: boolean
}

/** The Graph section's payload: the last SCM_LOG_LIMIT commits of the work
    folder, HEAD first; head is null in a repository without commits. */
export interface ScmLog {
  available: boolean
  gitMissing?: boolean
  head: string | null
  commits: ScmCommit[]
}

export interface ScmResult {
  ok: boolean
  output?: string
  error?: string
}

export interface PurrApi {
  win: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    isMaximized(): Promise<boolean>
    onMaximized(cb: (maximized: boolean) => void): () => void
    /** row 30: exposed ONLY under PURR_TEST_HIDDEN=1; verify-runtime asserts the hidden window stays hidden */
    isVisible?(): Promise<boolean | null>
    /** row 47 part 2: opens a chat link in the system browser / mail client
        (http, https, mailto only; main repeats the scheme check); false when refused */
    openExternal(url: string): Promise<boolean>
    /** row 47 part 2: exposed ONLY under PURR_TEST_HIDDEN=1; the URLs recorded instead of opened */
    testExternalOpens?(): Promise<string[]>
    /** row 79 (O12): the application menu as set (hidden test mode only) */
    testMenu?(): Promise<{ packaged: boolean; items: Array<{ label: string; role: string | null; accelerator: string | null }> }>
    /** row 79 (O13): emits the window's 'session-end' (hidden test mode only) */
    testSessionEnd?(): Promise<boolean>
  }
  engine: {
    probe(): Promise<EngineProbeResult>
    /** alias de compatibilitate: acelasi payload ca probe() */
    status(): Promise<EngineProbeResult>
    /** row 46 part 1: the per-endpoint live status map of the Connections cards */
    endpointStatus(): Promise<EndpointStatusMap>
    /** row 49 part 5: the wizard's Test button; main probes both shapes at the
        typed address (trailing /v1 stripped first) and lists the models */
    testEndpoint(req: { baseUrl: string; apiKey?: string; preset?: string; providerId?: string }): Promise<EndpointTestResult>
    /** row 49 part 7: the server-reported telemetry fields of a remote
        connection (address + plain label/value pairs) */
    serverInfo(req: { baseUrl: string; kind: ProviderKind; providerId?: string; model?: string }): Promise<ServerInfoResult>
    chat(req: ChatRequest): Promise<boolean>
    stop(requestId: string): Promise<void>
    onChunk(cb: (chunk: ChatChunk) => void): () => void
  }
  /** Bucla de agent (M3): start/confirm/stop prin invoke, evenimente prin push.
      Row 10: undo takes { runId, sessionId }; main reads the work folder from
      the persisted session, the renderer never sends a path (§4.4). */
  agent: {
    start(req: AgentStartRequest): Promise<string>
    onEvent(cb: (ev: AgentEvent) => void): () => void
    /** Row 48 part 4: returns WHETHER the confirm was applied (a confirm was
        pending for that run); false means the run is no longer active */
    confirm(runId: string, approved: boolean): Promise<boolean>
    stop(runId: string): Promise<void>
    /** Row 48 part 10: a steer note for the active run; the loop delivers it
        as a user message at the next turn. False when no run is active */
    note(runId: string, text: string): Promise<boolean>
    undo(req: { runId: string; sessionId: string }): Promise<UndoResult>
    /** row 48 part 9a: the unified diff text of one file the run changed
        (pre-run backup vs current), for the 'Files changed' row's click */
    runDiff(req: { runId: string; sessionId: string; rel: string }): Promise<{ ok: boolean; diff: string | null; error?: string }>
    /** owner 2026-12-19: a file the run wrote, as text (the folder-less chat's canvas) */
    runFile(req: { runId: string; sessionId: string; rel: string }): Promise<{ ok: boolean; text: string | null; error?: string }>
    /** Row 48 part 6: the 'Processes' strip of the right panel */
    processes: {
      list(sessionId: string): Promise<ProcessInfoView[]>
      /** the last `tail` log lines of the process (the strip's expand) */
      tail(id: string, tail?: number): Promise<string>
      stop(id: string): Promise<boolean>
      /** stops every process of the session (the renderer calls it when the
          session is deleted) */
      stopSession(sessionId: string): Promise<void>
      /** opens a loopback URL (localhost / 127.0.0.1 / [::1]) in the system
          browser; any other URL is refused */
      openExternal(url: string): Promise<boolean>
      /** opens the Preview pane (the main-hosted Electron view) on the
          process's loopback URL; the state is queryable for the runtime checks */
      previewOpen(id: string): Promise<{ open: boolean; url: string | null; error: string | null }>
      previewClose(): Promise<void>
      previewState(): Promise<{ open: boolean; url: string | null }>
    }
  }
  docs: {
    parse(path: string): Promise<ParsedDocument>
    /** row 40 (doc follow-ups): exposed ONLY under PURR_TEST_HIDDEN=1; the
        runtime checks use the counters to prove a second read of an
        unchanged file came from the parse cache (row 40, "a counter exposed
        only in test mode") */
    parseCacheStats?(): Promise<{ entries: number; bytes: number; hits: number; misses: number }>
  }
  fs: {
    pickFolder(): Promise<string | null>
    /** row 48 part 7: the absolute path of a file dropped on the composer
        (Electron removed File.path; webUtils.getPathForFile is the way) */
    getPathForFile(file: File): string
    /** row 47 part 6: test mode only (PURR_TEST_HIDDEN=1) - the next
        folder dialog answers this path without showing a dialog */
    testQueuePickFolder?(p: string | null): Promise<boolean>
    /** row 59 part 2: test mode only - the next open-files dialog answers
        these paths without showing a dialog */
    testQueuePickFiles?(ps: string[]): Promise<boolean>
    pickFiles(): Promise<string[]>
    listFolder(path: string): Promise<FileInfo[]>
    stat(path: string): Promise<FileInfo>
    readFile(path: string): Promise<FileReadResult>
    /** row 77 part 3: an attached DOCX/XLSX in the system's default app */
    openDefault(path: string): Promise<{ ok: boolean; path: string | null; error: string | null }>
    writeFile(path: string, content: string): Promise<void>
    saveDialog(defaultName: string, baseDir: string | null): Promise<string | null>
  }
  /** Row 43 (explorer-editor): the file explorer and the internal editor.
      Every request carries the sessionId; main resolves the work folder
      from the persisted session and the containment (row 40 rules), the
      renderer only sends relative paths. */
  explorer: {
    /** row 59 part 2: needsFolder = the folder was never approved in main
        (the Explorer offers Choose folder) */
    list(req: { sessionId: string; rel: string }): Promise<{ entries: ExplorerEntry[]; error: string | null; needsFolder?: boolean }>
    read(req: { sessionId: string; rel: string }): Promise<ExplorerReadResult>
    search(req: { sessionId: string; query: string }): Promise<{ matches: string[]; error: string | null }>
    save(req: { sessionId: string; rel: string; content: string }): Promise<ExplorerSaveResult>
    /** null = skipped (git missing, not a repository, or timeout) */
    gitStatus(req: { sessionId: string }): Promise<{ available: boolean; changes: GitChange[] } | null>
    /** the files the session's agent runs changed (checkpoints), coloured
        like git changes even outside a repository */
    /** row 47 part 3: marks=true asks for the tree's letters (none in a git
        repository); without it, the raw checkpoint list (the after-run tab reload) */
    runChanges(req: { sessionId: string; runIds: string[]; marks?: boolean }): Promise<{ changes: GitChange[] }>
    /** row 47 part 6: open the work folder in the system file manager */
    reveal(req: { sessionId: string }): Promise<{ ok: boolean; path: string | null; error: string | null }>
    /** row 77 part 3: open a DOCX/XLSX/HTML of the work folder in the system's
        default app (hidden test mode answers the path, opens nothing) */
    openDefault(req: { sessionId: string; rel: string }): Promise<{ ok: boolean; path: string | null; error: string | null }>
    /** row 87 item 7: move a file or folder of the work folder to the Trash
        (hidden test mode trashes nothing and answers the path) */
    trash(req: { sessionId: string; rel: string }): Promise<{ ok: boolean; error: string | null; path: string | null }>
    /** row 77, ONLY under PURR_TEST_HIDDEN=1: a purr-pdf: URL fetched
        through the real protocol (status, Content-Type, first 5 bytes) */
    testPdfFetch?(url: string): Promise<{ status: number; contentType: string | null; head: string }>
    /** row 77, ONLY under PURR_TEST_HIDDEN=1: the window's frame tree */
    testFrames?(): Promise<Array<{ url: string; parentUrl: string | null; pid: number }>>
    /** row 50: the work folder's file count (the agent's listing); count null = no folder */
    count(req: { sessionId: string }): Promise<{ count: number | null; more: boolean }>
  }
  /** Row 45 part 4: the source-control panel. Every command spawns the
      system git binary (no shell) inside the work folder; purr never stores
      credentials and Push/Pull run only on an explicit, confirmed click. */
  scm: {
    /** null = no work folder on the session */
    status(req: { sessionId: string }): Promise<ScmStatus | null>
    diff(req: { sessionId: string; rel: string; mode: ScmDiffMode }): Promise<ScmResult>
    stage(req: { sessionId: string; paths: string[] }): Promise<ScmResult>
    unstage(req: { sessionId: string; paths: string[] }): Promise<ScmResult>
    stageAll(req: { sessionId: string }): Promise<ScmResult>
    unstageAll(req: { sessionId: string }): Promise<ScmResult>
    commit(req: { sessionId: string; message: string }): Promise<ScmResult>
    push(req: { sessionId: string }): Promise<ScmResult>
    pull(req: { sessionId: string }): Promise<ScmResult>
    /** owner 2026-12-18: the VS Code-style graph (null = no work folder) */
    log(req: { sessionId: string }): Promise<ScmLog | null>
  }
  /** Row 24 (canvas): the renderer registers the current session's artifact
      versions for serving; main replaces its map whole (so a session switch
      serves nothing until the new session registers) and purr-artifact://
      answers only what is in it. Row 64 part 4: the optional theme is the
      app's resolved scrollbar colours; testServed exists ONLY under
      PURR_TEST_HIDDEN=1 and returns the FINAL served document. */
  artifacts: {
    serve(req: {
      sessionId: string
      entries: { id: string; n: number; content: string }[]
      theme?: { colorScheme: 'light' | 'dark'; thumb: string; thumbHover: string }
    }): Promise<boolean>
    testServed?(req: { id: string; n: number }): Promise<{
      html: string | null
      theme: { colorScheme: 'light' | 'dark'; thumb: string; thumbHover: string } | null
    }>
  }
  export: {
    pdf(req: { html: string; defaultName: string; baseDir: string | null }): Promise<string | null>
    /** row 64 part 2: produce a real file (format: pdf, docx, xlsx, csv,
        md, txt, html or json) in the session work folder (baseDir) or
        through the save dialog; never overwrites without asking; null when
        the user cancels the dialog */
    document(req: { format: string; source: string; content: string; fileName: string; baseDir: string | null }): Promise<string | null>
  }
  store: {
    get(): Promise<PersistedState | null>
    save(state: PersistedState): Promise<void>
  }
  /** row 42 part 9: the app version (app.getVersion()), read once by the
      renderer at boot to fill the sidebar's version label; no hardcoded
      version stays in index.html. */
  app: {
    version(): Promise<string>
    /** row 83: opens purr's data folder (userData) in the file manager */
    openDataFolder(): Promise<boolean>
    /** row 46 part 1: the Connections status refresh interval in ms (30 s;
        the test-only PURR_TEST_SETTINGS_REFRESH_MS override is honoured ONLY
        with PURR_TEST_HIDDEN=1, computed in preload) */
    testSettingsRefreshMs: number
  }
  /** Row 67: the update check (main checks, downloads, verifies the
      SHA-256 and installs; the renderer only asks). testCalls exists ONLY
      under PURR_TEST_HIDDEN=1: the install calls recorded instead of run. */
  update: {
    status(): Promise<UpdateStatus>
    check(): Promise<UpdateStatus>
    download(): Promise<UpdateStatus>
    cancel(): Promise<UpdateStatus>
    install(): Promise<UpdateStatus>
    open(which: 'download' | 'release'): Promise<boolean>
    onStatus(cb: (s: UpdateStatus) => void): () => void
    testCalls?(): Promise<Array<{ op: string; args: unknown[] }>>
  }
  /** Setari (M5): get/set prin IPC; main-ul normalizeaza si persista in store-ul v2. */
  settings: {
    get(): Promise<Settings>
    set(s: Settings): Promise<Settings>
  }
  /** Skills (row 25, plan §3): listarea combina skill-urile valide cu cele
      invalide (cu motivul, §6); importul copiaza folderul ales in skills-ul
      global (main-ul decide, addendum 4); open deschide folderul skill-ului
      in file manager. Toate payload-urile sunt validate in main (§5). */
  skills: {
    list(req?: { projectRoot?: string | null }): Promise<{ skills: SkillMeta[]; invalid: InvalidSkill[] }>
    import(req: { folder: string }): Promise<{ name: string; copied: number }>
    open(req: { name: string; scope?: 'global' | 'project'; projectRoot?: string | null }): Promise<boolean>
    /** row 46 part 3: Add skill > From URL - fetch + validate, the preview
        step; nothing is written until installFromUrl confirms the previewId */
    fetchUrl(req: { url: string }): Promise<{ previewId: string; name: string; description: string; skillText: string; files: { path: string; size: number }[]; url: string }>
    installFromUrl(req: { previewId: string }): Promise<{ name: string; copied: number }>
    /** row 46 part 3: Create new - name + description + body -> SKILL.md folder */
    create(req: { name: string; description: string; body: string }): Promise<{ name: string }>
    /** row 46 part 3: Remove - the global skill folder only (QUESTIONS.md 5) */
    remove(req: { name: string }): Promise<boolean>
  },
  /** MCP servers (row 26, extensions design §4.4): the status rows of the
      settings popover (connection, era, tools, capped log); the enabled
      stdio servers start lazily here, so the dot and the tool list are
      real. The payload is empty; any other payload is refused in main (§5). */
  mcp: {
    status(): Promise<McpServerStatus[]>
  },
  /** Proiecte (row 02): CRUD + instructiuni la cerere; cache-ul e al main-ului. */
  projects: {
    list(): Promise<Project[]>
    add(req: { rootFolder: string; name?: string }): Promise<Project>
    rename(req: { id: string; name: string }): Promise<Project>
    remove(req: { id: string }): Promise<void>
    /** reciteste <rootFolder>/.purr/instructions.md; null cand lipseste */
    instructions(req: { id: string }): Promise<{ instructions: string | null }>
    /** picker-ul nativ de folder pentru un proiect nou (dialogul fs:pick-folder) */
    pick(): Promise<string | null>
  }
  /** Memoria automata (row 03): memory.json apartine main-ului; rendererul
      doar citeste, sterge si cere extragerea in fundal (fire-and-forget). */
  memory: {
    /** fara scope = toate; 'global' = doar global; id de proiect = global + proiectul acela */
    list(req?: { scope?: string | null }): Promise<MemoryFact[]>
    remove(req: { id: string }): Promise<boolean>
    /** extrage fapte din conversia persistata a sesiunii; sessionId necunoscut -> { extracted: 0 } */
    extract(req: { sessionId: string }): Promise<{ extracted: number }>
    /** row 42 part 18: salveaza o fapta la o cerere explicita in chat simplu
        (fara bucla de agent); projectId null (sau inexistent) = global, ca la
        remember_fact; 2026-12-18: returneaza outcome-ul complet (status +
        intrarea + refuzul cu umplerea), ca rendererul sa poata arata refuzul */
    add(req: { fact: string; projectId?: string | null }): Promise<MemoryAddOutcome>
    /** row 89: backup-ul migrarii v1->v2 (existenta + calea completa) pentru
        notice-ul din Settings; main-ul stie directorul memoriei */
    backup(): Promise<{ exists: boolean; path: string }>
  },
  /** Sumarul sesiunii (row 29): main-ul citeste sesiunea persistata, poate
      face un singur apel de model si raspunde { summary } | { skipped };
      starea persistata apartine rendererului, main-ul nu scrie niciodata
      sesiunea (plan 2.6 item 7). */
  session: {
    /** upTo = indexul promptului curent in session.messages, sau lungimea
        pentru butonul Compact; manual = apelul de buton (fara prag) */
    cancelCompact(requestId: string): Promise<boolean>
    compact(req: { sessionId: string; upTo: number; manual: boolean; requestId?: string }): Promise<SessionCompactResult>
  },
  /** Wizard-ul de instalare (row 17, plan §2.2): probe/recommend/catalog;
      row 19: install/download/start/stop/remove/cancel + push-ul de progres. */
  setup: {
    probe(): Promise<SetupProbeResult>
    recommend(): Promise<Recommendation[]>
    catalog(): Promise<CatalogModel[]>
    /** row 71 part 2: intrarile 'Too large' ale listei Other options (pure in main) */
    tooLarge(): Promise<TooLargeOption[]>
    /** row 84 part 2: the model search, IPC 'setup:model-search' (catalog +
        Strata packs + Hugging Face GGUF repos). The query is trimmed and
        capped in main (200 chars); an empty query answers the local rows
        without any network. Offline, timeout or a failed repo answers what
        it has plus a note. Each non-empty query makes up to 9 Hub requests:
        the UI debounces typing. */
    search(req: { query: string }): Promise<ModelSearchResult>
    /** row 76: the Optimize report - each engine's current settings read
     *  from its own documented endpoints (main cites every one) */
    optimize(): Promise<OptimizeReport>
    /** row 76: 'Apply' on an engine purr manages (row 70's tuning seam); the
     *  restart runs through the existing stop + start path with progress */
    applyOptimize(req: { engine: EngineId; modelId?: string }): Promise<ApplyOptimizeResult>
    /** row 19 (§2.2): un task de instalare; progresul vine pe onProgress */
    install(req: { engine: EngineId }): Promise<SetupTaskResult>
    /** row 19 (§2.2): model din catalog sau sursa custom (Ollama tag / HF) */
    download(req: { modelId: string } | { custom: ModelSource }): Promise<SetupTaskResult>
    /** row 19 (§2.2): porneste un motor si selecteaza modelul */
    start(req: { engine: EngineId; modelId?: string }): Promise<SetupTaskResult>
    /** row 19 (§2.2): opreste motorul pornit de purr; false = nu era al lui */
    stop(req: { engine: EngineId }): Promise<boolean>
    /** row 19 (§2.2): doar ce a instalat purr; false = nu e al lui purr */
    remove(req: { engine: EngineId } | { modelId: string }): Promise<boolean>
    /** owner 2026-12-17: what deleting a model frees and what stays (shown
        in the inline confirm before any file goes) */
    deletePlan(req: { modelId: string }): Promise<ModelDeletePlan>
    /** owner 2026-12-17: the telemetry panel's live figures (Strata/Basalt) */
    liveStats(req: { providerId: string }): Promise<EngineLiveStats | null>
    /** row 19 (§2.2): anuleaza un task; false = inexistent/sfarsit */
    cancel(req: { taskId: string }): Promise<boolean>
    /** row 69: the last output lines of an engine purr started (newest last) */
    engineLog(req: { engine: EngineId }): Promise<string[]>
    /** row 82: 'Use an existing install...' (main dialog + documented check) */
    pickEngineBinary(req: { engine: EngineId }): Promise<{ picked: boolean; ok: boolean; message: string }>
    /** row 19 (§2.2): push-ul setup:progress; intoarce unsubscribe */
    onProgress(cb: (p: SetupProgress) => void): () => void
    /** row 21 (§7): modelele cunoscute de purr - catalog + fisiere GGUF custom
       din modelsDir; managerul le listeza si le porneste/sterge */
    models(): Promise<LocalModelInfo[]>
    /** row 70 (partea 2): linia simpla + campurile panoului 'Advanced' pentru
       tuning-ul de lansare al unui motor (+ model), cu overrides-urile tinute */
    tuning(req: { engine: EngineId; modelId?: string }): Promise<EngineTuningPreview>
    /** row 70 (partea 2): salveaza (obiect) sau uita (null) overrides-urile
       pentru un engine + model; intoarce preview-ul actualizat */
    tuningSet(req: { engine: EngineId; modelId: string; overrides: Record<string, string> | null }): Promise<EngineTuningPreview>
  },
}

/** Owner 2026-12-17: the confirm of a model delete - the files that go
    (with sizes), the ones that stay because another model uses them, and
    how the engine deletes it. */
export interface ModelDeletePlan {
  remove: Array<{ path: string; bytes: number; what: string }>
  keep: Array<{ path: string; usedBy: string[] }>
  bytes: number
  /** one plain sentence: 'Ollama deletes the tag', 'Strata has no delete
      command: purr deletes these files' ... */
  how: string
}

/** Owner 2026-12-17: what a Strata or Basalt reports now, for the
    telemetry panel (null fields: not reported). */
export interface EngineLiveStats {
  engine: 'strata' | 'basalt'
  vramUsedBytes: number | null
  vramTotalBytes: number | null
  kvUsedTokens: number | null
  kvCapacityTokens: number | null
  decodeTokS: number | null
  /** Strata: the KV format, the context tokens whose KV stays on the GPU,
      the context, and the conversation cache in RAM */
  kvFormat: string | null
  kvResidentTokens: number | null
  contextTokens: number | null
  convCacheBytes: number | null
  convCacheBudgetMib: number | null
}
