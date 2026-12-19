/* ============================================================
   Shared contracts for the agent loop (implementation design
   section 2). Pure types: no runtime code, importable from
   main, preload and renderer alike.
   ============================================================ */
import type { ChatStats } from './providers'
import type { McpToolName } from '../mcp'
import type { RunWaitState } from '../runWait'

/** Row 48 part 1: the mode selector is GONE - every run gets the union of all
    tools and the model chooses. The type stays because sessions persisted
    before the feature carry a mode field (the loop and the renderer ignore
    it; an old session loads fine) and the event contract keeps its optional
    autoMode field for those old persisted events. */
export type ModeId = 'chat' | 'docs' | 'files' | 'media' | 'code' | 'auto'

// row 42 part 3: the session permission mode. 'ask' is today's behaviour,
// 'auto-accept' runs the edit tools without the approval card (run_shell and
// MCP still ask), 'bypass' removes every confirmation (owner decision
// 2026-12-15). The decision itself lives in src/main/domains/agent-runtime/internal/perm.ts; the type
// is shared so the session field and the composer dropdown type-check.
export type PermMode = 'ask' | 'auto-accept' | 'bypass'

export type ToolName =
  | 'list_files'
  | 'read_document'
  | 'search_in_documents'
  | 'extract_table'
  | 'move_file'
  | 'rename_file'
  | 'write_report'
  | 'remember_fact'
  | 'forget_fact'
  // 2026-12-17: the read-only memory listing (id + text + scope + source) so
  // the model can manage its memory: list_facts shows the ids, then
  // remember_fact adds or updates one and forget_fact removes one
  | 'list_facts'
  // row 90: the read-only search over earlier sessions (every session, not
  // destructive, no confirmation - the place for what memory refuses)
  | 'search_sessions'
  // M5B row 05: the files-mode shell/edit tools
  | 'run_shell'
  | 'edit_file'
  // M5B row 06: the user-gated web fetch tool (every mode)
  | 'fetch_url'
  // M5C row 09: the dynamic plan tool (every mode, not destructive)
  | 'update_plan'
  // M5C row 11: the user-gated web search tool (every mode, not destructive)
  | 'web_search'
  // row 63: the three read-only research helpers (every session when
  // Settings.fetchUrls is on, not destructive; they return clean text from
  // the Wikipedia REST/action APIs, the public GitHub search API and the
  // Stack Exchange API)
  | 'wikipedia_lookup'
  | 'github_search'
  | 'stackoverflow_search'
  // M5F row 25: the skills tools (every mode, not destructive)
  | 'use_skill'
  | 'read_skill_file'
  // row 40: the code-mode tree tools (read_file and search_code join the
  // files-mode shell/edit family; write_file is destructive like edit_file)
  | 'read_file'
  | 'search_code'
  | 'write_file'
  // row 48 part 6: the background process tools. start_process carries the
  // same permission gate as run_shell (it is in DESTRUCTIVE_TOOLS); the other
  // two only steer a process this run (or the session) started.
  | 'start_process'
  | 'process_output'
  | 'stop_process'
  // row 62 part 1a: the read-only computer-state tool (CPU, memory, swap,
  // disk, uptime, top processes, GPU). Every session has it, folderless
  // included; it reads no session file and runs no session command, so it
  // is never in DESTRUCTIVE_TOOLS (no approval in any mode).
  | 'system_info'
  // row 64 part 2: the export tool - produces a real file (pdf, docx,
  // xlsx, csv, md, txt, html, json) in the work folder instead of telling
  // the user how to convert; carries the write_file gate (it writes)
  | 'export_document'

/** Row 26 (§1.7, §4.3): the names a tool call may carry - the fixed ToolName
    union plus the dynamic MCP names mcp__<server>__<tool>. Every consumer
    that takes a list of accepted tool names (parseAgentReply, decideTurn,
    VerificationTracker.afterTool) takes this instead of ToolName, per the
    task instruction: widen the allowed-list type rather than casting unknown
    strings through ToolName. */
export type AllowedToolName = ToolName | McpToolName

export interface ToolCall {
  id: string
  name: AllowedToolName
  args: Record<string, unknown>
}

/** Row 09 (plan 3.1): the status of one plan step. Optional so old persisted
    events and the initial static plan still type-check. */
export type PlanStepStatus = 'pending' | 'running' | 'done' | 'failed'

export interface AgentStepSpec { id: string; label: string; status?: PlanStepStatus }

export type AgentEvent =
  // row 09: source tells the renderer whose plan the steps are: 'initial' is
  // the static per-mode plan (today's behaviour), 'model' the first valid
  // update_plan (plan 3.2). Absent = 'initial' (old events). Row 50: 'actions'
  // = no plan yet, the steps are named after the tool calls really run (the
  // renderer folds them from the tool_call events; steps is empty).
  // row 42 part 4: autoMode carries the mode Auto picked for the run ('code',
  // 'docs' or 'chat') on the plan and done events; the run card shows it as
  // `Auto: Code`. Absent for a manual mode (old events too).
  | { kind: 'plan';       runId: string; steps: AgentStepSpec[]; source?: 'initial' | 'model' | 'actions'; autoMode?: 'code' | 'docs' | 'chat' }
  | { kind: 'step_start'; runId: string; stepId: string; ts: number }
  // row 42 part 1D: tool carries the name of the tool the step ran (a step
  // with no label of its own shows it instead of `Step N`); absent when no
  // tool ran (answer steps, rejections) and in old events.
  // row 48 part 8: obs carries the truncated observation of the call (the
  // activity row shows it on click); absent when no tool ran and in old events.
  | { kind: 'step_end';   runId: string; stepId: string; ts: number; ok: boolean; detail?: string; tool?: string; obs?: string }
  // row 48 part 8: one per tool call, emitted when the call is parsed (before
  // its confirmation and execution); the run card's activity list folds these
  // into rows (tool calls are no longer stepper items).
  | { kind: 'tool_call';  runId: string; stepId: string; call: ToolCall; ts: number }
  | { kind: 'token';      runId: string; text: string }
  // owner 2026-12-19: the answer streams live while the model writes it (the
  // loop forwards the content deltas as token events); a turn whose text is
  // NOT the answer (tool narration, an announce/verify nudge, a timed-out or
  // cut attempt) takes its streamed text back with this replacement, and the
  // answer turn replaces whatever was streamed with the exact final text
  | { kind: 'answer_replace'; runId: string; text: string }
  | { kind: 'kpi';        runId: string; key: string; label: string; value: string; sub?: string }
  | { kind: 'table';      runId: string; title: string; columns: string[]; rows: string[][] }
  // the plan's snippet repeats "kind" here (invalid TS); the second field
  // is fileKind, everything else stays exactly as in section 2
  | { kind: 'artifact';   runId: string; path: string; fileKind: 'csv' | 'md' | 'pdf' }
  | { kind: 'confirm';    runId: string; call: ToolCall; preview: string }
  // row 10 (§4.5 item 3): EVERY terminal done and every fatal error carries
  // the undo state of the run, so the Undo changes button shows on done,
  // stopped and error cards alike (a stopped or failed run may already have
  // changed files). Absent = false (old events).
  // row 40 (doc follow-ups): docsRead carries the per-run digests of the
  // documents the run read (read_document/extract_table successes, max 3);
  // the run message persists it like the artifacts and buildHistory turns it
  // into the `[documents read in this run: ...]` history line.
  // row 42 part 1C: codeModeHint and row 42 part 4: autoMode stay in the
  // contract for events persisted before row 48 removed the mode selector;
  // no run emits them any more.
  // row 48 part 9a: filesChanged carries the run's changed files (built from
  // the checkpoints, never from model text): one row per file with the
  // added/removed line counts and a 'new'/'deleted'/'moved' tag; the run card
  // renders the 'Files changed' block from it.
  // row 48 part 3/9c: endedWithError marks a done that follows an error which
  // ended the run (budget, timeout, cut, repetition guard): the card then
  // keeps the steps after the failure neutral instead of checking them.
  // row 80: engine names the connection when the run ended because the model
  // did not answer (managed: purr started it, so the card offers Restart).
  | { kind: 'done'; workingContext?: string;       runId: string; stats: ChatStats; summary: string; canUndo?: boolean; shellRan?: boolean; mcpRan?: boolean; docsRead?: { path: string; digest: string }[]; codeModeHint?: boolean; autoMode?: 'code' | 'docs' | 'chat'; endedWithError?: boolean; /** row 87 item 9d: the run hit its step limit and answered with what it had; the card notes the answer is partial above it */ partial?: boolean; filesChanged?: { path: string; added: number; removed: number; tag?: 'new' | 'deleted' | 'moved' }[]; engine?: { providerId: string; label: string; managed: boolean } }
  // row 80: what the run waits for right now (shared/runWait.ts): the model
  // phases ('reading' until the first token, 'generating' with the live
  // count, 'retry', 'none'), from purr's own timing for every engine
  | ({ kind: 'wait'; runId: string } & RunWaitState)
  // row 48 part 5: raw carries the first 2000 chars of the failing model reply
  // when a run ended on an unparsable tool-call attempt; the card keeps it on
  // the run's activity area instead of losing it.
  // review row 48 (F7): a fatal error carries filesChanged like done does
  | { kind: 'error';      runId: string; message: string; fatal: boolean; canUndo?: boolean; shellRan?: boolean; mcpRan?: boolean; raw?: string; filesChanged?: { path: string; added: number; removed: number; tag?: 'new' | 'deleted' | 'moved' }[] }

/** M5C (row 08, continuity design 1.1): one clean prior turn of
    the session; never a raw tool observation. Structurally a subset of
    ChatMessage (decision 1): the renderer must never be able to inject a
    `system` message into the loop. */
export interface HistoryMessage {
  role: 'user' | 'assistant'
  content: string
}

/** Row 48 part 6: the serializable view of a background process (the registry
    holds the ChildProcess; the IPC carries this to the 'Processes' strip). */
export interface ProcessInfoView {
  id: string
  sessionId: string
  /** the command line as the model wrote it */
  command: string
  cwd: string
  pid: number
  startedAt: number
  exited: boolean
  exitCode: number | null
  /** the first loopback URL the output showed (http://localhost:PORT or
      http://127.0.0.1:PORT ...), null when the output had none */
  url: string | null
}

export interface AgentStartRequest {
  sessionId: string
  /** Row 48 part 1: ignored. Sessions persisted before the feature carry it;
      new requests may omit it. Every run gets the union of all tools. */
  mode?: ModeId
  prompt: string
  filePaths: string[]      // explicitly attached files only
  /** Row 48 part 7: images pasted or dropped onto the composer, base64 WITHOUT
      the data: prefix (the ChatRequest convention: the OpenAI adapter wraps
      them as image_url data URLs, Ollama takes them in messages[].images).
      Absent or empty = no images. The renderer only sends them when the
      selected model reports vision (ModelMeta.vision). */
  images?: string[]
  /** M5C: prior turns of this session, oldest first, built by buildHistory in the renderer
   *  and re-validated by sanitizeHistory in main. Absent = no history (old callers). */
  history?: HistoryMessage[]
  /** row 29 (plan 2.6 item 2): the session summary as its own field, never a
      history entry (sanitizeHistory would cut it at 1500 and drop it first).
      Main validates it (a string, trimmed, cut at SUMMARY_MAX_CHARS, blank ->
      none) and applySessionSummary puts it in front of the first history
      entry. Absent = no summary (old callers). */
  summary?: string
  /** Row 58 part 1 (b): the artifacts the user is iterating on (newest
      first, max 2), each with the full source of its latest complete
      version; the history carries them only as reference lines. Main
      validates them (normalizeArtifactContext, its own cap scaled with the
      window, an over-cap body named and never cut) and appends the
      '[Current artifact source]' block to the prompt. Absent = none. */
  artifacts?: { kind: string; lang?: string; title: string; version: number; content: string }[]
}

/** Row 10 (plan §4.1): the result of one undoRun call; the payload of the
    agent:undo IPC. ok is true when the request was processed, even with
    skipped entries; error is a whole-request refusal (§4.5 item 4). */
export interface UndoResult {
  ok: boolean
  restored: number
  skipped: { path: string; reason: string }[]
  shellNotReverted: boolean
  error?: string
}