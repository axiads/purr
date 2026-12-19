/* ============================================================
    AgentEvent -> DOM (M4). applyAgentEvent(runId, event) is the
    single entry point for the real agent events: it folds each
    event into the run's view and refreshes the run card in real
    time through the registered DOM updater.

    Idempotency (plan, M4 risks): events can arrive out of order
    or duplicated when a model retries, so everything is keyed
    by runId and folded idempotently - plan replaces the steps,
    step_start replaces the start, step_end updates the row in
    place, kpi/table/artifact upsert by key/title/path. A run
    that dies mid-step still finalizes the card (error state on
    the open steps), never a spinner forever.

    Row 48: tool calls fold into the activity list (calls), never
    into stepper rows (part 8); a failed run keeps the steps after
    the failure neutral (part 3); the confirm click state lives on
    the view (part 4); the done event carries the changed files
    (part 9a) and endedWithError (part 9c: the banner belongs to
    run-ending errors only).

    The view is plain serializable data so it survives the
    store round-trip; rendering itself stays in main.ts with the
    frozen component classes (.run-card, .s-row, .kpis,
    table.data, .summary-box, .codebox, .result-actions).
    ============================================================ */
import type { AgentEvent, ToolCall } from '../../shared/contracts/agent'
import type { RunWaitState } from '../../shared/runWait'
import { actionPhase, mergedPhaseLabel } from '../../shared/uxFixes'

export interface RunStepView {
  sid: string
  label: string
  detail: string
  state: 'pending' | 'active' | 'done' | 'stopped'
  startTs?: number
  durS?: string
  /** Row 42 part 1D: true when the label came from a plan event (the model's
      update_plan or the static initial plan). A row findStep created on its
      own carries no label of its own: when a tool ran in it, the step_end
      event's tool name replaces it. Row 48 part 8: no `Step N` label is
      created any more - a row without a plan label stays blank until its
      tool names it. Absent in views persisted before row 42. */
  labelOwned?: boolean
  /** Row 50 (owner addition 6): under the 'actions' source, the phase key
      of the calls merged into this step, how many calls and which targets */
  phaseKey?: string
  phaseCount?: number
  phaseTargets?: string[]
  phaseFirstLabel?: string
}

/** Row 48 part 8: one activity row per tool call (update_plan excepted - the
    stepper covers it). The collapsed summary line counts them by family; the
    expanded list shows one row per call. */
export interface RunCallView {
  /** the tool call id (loop: <runId>-t<turn>) */
  id: string
  tool: string
  /** human label with the main argument; the running form ('Editing ...')
      while ok is null, the done form ('Edited ...') once step_end folded */
  label: string
  /** the done form of the label, kept from the tool_call event so step_end
      can switch to it (the call args are not kept on the row) */
  doneLabel?: string
  family: 'read' | 'edit' | 'run' | 'other'
  /** null while the call runs; step_end decides */
  ok: boolean | null
  durS?: string
  /** the truncated observation (step_end obs), shown when the row is clicked */
  obs?: string
  /** row 48 part 9c: a recovered error of this call, shown on the row only */
  error?: string
  ts: number
}

export interface RunKpiView { key: string; label: string; value: string; sub?: string }
export interface RunTableView { title: string; columns: string[]; rows: string[][] }
export interface RunArtifactView { path: string; fileKind: 'csv' | 'md' | 'pdf' }
export interface RunConfirmView { callName: string; preview: string }

/** Row 48 part 9a: one row of the 'Files changed' block (built from the
    checkpoints on the done event, never from model text). */
export interface RunFilesChangedView { path: string; added: number; removed: number; tag?: 'new' | 'deleted' | 'moved' }

export interface RunView {
  runId: string
  steps: RunStepView[]
  /** Row 09 (plan 3.2): whose plan the steps are. 'initial' keeps today's
      behaviour (step_start/step_end decide the state); 'model' leaves the
      state to the plan events (plan 3.4 items 3-4). Absent in views persisted
      before row 09, which behave as 'initial'. */
  planSource: 'initial' | 'model' | 'actions'
  /** Row 50 (owner addition 6): under the 'actions' source, the open turn's
      start time, whether a tool call happened in it, and whether the run
      already edited a file (later reads/runs are the verification) */
  actTurnTs?: number
  actTurnCall?: boolean
  actEdited?: boolean
  /** Row 48 part 8: the activity rows (tool calls), in call order. */
  calls: RunCallView[]
  kpis: RunKpiView[]
  tables: RunTableView[]
  artifacts: RunArtifactView[]
  answer: string
  status: 'running' | 'done' | 'stopped' | 'error'
  error: string | null
  /** Row 48 part 3/9c: the done event marked a run-ending error (budget,
      timeout, cut, repetition guard, step limit): the card keeps the steps
      after the failure neutral and shows the banner. */
  endedWithError: boolean
  /** Row 87 item 9d: the done event marked a step-limit run that answered
      with what it had: the card notes the answer is partial above it. */
  partial?: boolean
  /** Row 48 part 5: the first 2000 chars of the failing model reply (fatal
      JSON error), kept on the run's activity area. */
  rawError?: string
  /** Row 48 part 9a: the run's changed files, from the done event. */
  filesChanged: RunFilesChangedView[]
  confirm: RunConfirmView | null
  /** Row 48 part 4: what the user clicked on the confirm buttons (the click
      re-renders at once) or that the run is no longer active. */
  confirmAnswer?: 'approved' | 'rejected' | 'inactive'
  speed: number
  tokens: number
  summary: string
  /** Row 10 (§4.5 item 3): the undo state of the run, copied on every
      terminal done and on a fatal error, so the Undo changes button shows
      on done, stopped and error cards alike. `undone` is renderer state
      (set when the undo succeeds), never folded from an event. */
  canUndo: boolean
  undone: boolean
  shellRan: boolean
  /** Row 26 (§4.3): true once an MCP tool ran in the run; the card then says
       undo does not cover MCP effects. Copied on every terminal done and on a
       fatal error like the undo state. */
  mcpRan: boolean
  /** Row 11 review (plan §7, §5.3.3): every web_search query the run sent,
      as its step detail `web_search: "<query>"` without the thought and
      compaction notes. The step detail alone is overwritten by the next
      step_start ('running...'), so the card keeps these lines to show the
      user what left the machine. */
  searches: string[]
  /** Row 40 (doc follow-ups): the digests of the documents the run read, as
      the loop returns them on its done event (max 3); persisted with the run
      message like the artifacts, turned into the history line by buildHistory. */
  docsRead: { path: string; digest: string }[]
  /** Row 80: what the run waits for right now (the last 'wait' event);
      null once the run ended. The card's phase line reads it. */
  wait?: RunWaitState | null
  /** Row 80: the connection of a run that ended because the model did not
      answer (managed: purr started it, the banner offers Restart engine). */
  engine?: { providerId: string; label: string; managed: boolean } | null
}

/** Row 11 review: the loop's web_search step detail starts with this. */
const WEB_SEARCH_DETAIL_PREFIX = 'web_search: "'
/** The suffixes the loop appends to a step detail (thought, compaction). */
const DETAIL_NOTES_SUFFIX = /( · thought \d+ tokens)?( · context compacted \(\d+\))?( · summary failed, compacted without notes)?$/
/** At most this many search lines are kept per run (maxSteps is far below). */
const MAX_SEARCH_LINES = 20

const views = new Map<string, RunView>()

/** main.ts registers this once; applyAgentEvent calls it after every fold.
    The event rides along so the updater can throttle token bursts (row 62). */
let domUpdater: ((runId: string, ev?: AgentEvent) => void) | null = null

export function setDomUpdater(fn: ((runId: string, ev?: AgentEvent) => void) | null): void {
  domUpdater = fn
}

export function createRunView(runId: string): RunView {
  const view: RunView = {
    runId,
    steps: [],
    planSource: 'initial',
    calls: [],
    kpis: [],
    tables: [],
    artifacts: [],
    answer: '',
    status: 'running',
    error: null,
    endedWithError: false,
    partial: false,
    filesChanged: [],
    confirm: null,
    speed: 0,
    tokens: 0,
    summary: '',
    canUndo: false,
    undone: false,
    shellRan: false,
    mcpRan: false,
    searches: [],
    docsRead: [],
    wait: null,
    engine: null,
  }
  views.set(runId, view)
  return view
}

export function getView(runId: string): RunView | undefined {
  return views.get(runId)
}

export function dropView(runId: string): void {
  views.delete(runId)
}

/** Row 48 part 4: records what the user clicked on a pending confirm (or
    that the run turned out to be inactive). The card re-renders at once on
    the click; main.ts calls this before refreshing. */
export function setConfirmAnswer(runId: string, answer: 'approved' | 'rejected' | 'inactive'): void {
  const view = views.get(runId)
  if (!view) return
  view.confirmAnswer = answer
  domUpdater?.(runId)
}

/* ---------------- row 48 part 8: the activity row labels ---------------- */

const READ_TOOLS = new Set(['read_file', 'read_document', 'list_files', 'search_code', 'search_in_documents', 'extract_table', 'system_info'])
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_report', 'export_document', 'move_file', 'rename_file'])
const RUN_TOOLS = new Set(['run_shell', 'start_process', 'process_output', 'stop_process'])

function callFamily(tool: string): RunCallView['family'] {
  if (READ_TOOLS.has(tool)) return 'read'
  if (EDIT_TOOLS.has(tool)) return 'edit'
  if (RUN_TOOLS.has(tool)) return 'run'
  return 'other'
}

function argStr(args: Record<string, unknown>, key: string): string {
  const v = args?.[key]
  return typeof v === 'string' ? v : ''
}

/** The main argument of a call, for the human label (row 48 part 8). */
function callMainArg(call: ToolCall): string {
  const a = call.args ?? {}
  switch (call.name) {
    case 'read_file':
    case 'read_document':
    case 'edit_file':
    case 'write_file':
    case 'write_report':
    case 'move_file':
    case 'rename_file':
      return argStr(a, 'path') || argStr(a, 'from') || argStr(a, 'to') || argStr(a, 'newName')
    case 'export_document':
      return argStr(a, 'fileName')
    case 'list_files':
      return argStr(a, 'dir') || 'the work folder'
    case 'search_code':
    case 'search_in_documents':
    case 'web_search':
    // row 63: the research helpers all take their main argument as "query"
    case 'wikipedia_lookup':
    case 'github_search':
    case 'stackoverflow_search':
      return argStr(a, 'query')
    case 'run_shell':
    case 'start_process':
      return argStr(a, 'command')
    case 'process_output':
    case 'stop_process':
      return argStr(a, 'id')
    case 'fetch_url':
      return argStr(a, 'url')
    case 'remember_fact':
      return argStr(a, 'fact')
    case 'forget_fact':
      return argStr(a, 'id') || argStr(a, 'orFact')
    case 'list_facts':
      // 2026-12-17: the read-only memory listing takes no args
      return 'the memory'
    case 'use_skill':
    case 'read_skill_file':
      return argStr(a, 'name')
    case 'update_plan':
      return 'the plan'
    case 'system_info':
      // row 62 part 1a: the read-only computer-state tool takes no args
      return 'the computer state'
    default:
      return call.name
  }
}

/** The running form of a call label ('Editing Navbar.astro...', row 48 part
    8: while the run works the summary shows the current call). */
function runningLabel(call: ToolCall): string {
  const arg = callMainArg(call)
  const short = arg.length > 60 ? arg.slice(0, 60) + '...' : arg
  const verbs: Record<string, string> = {
    read_file: 'Reading', read_document: 'Reading', list_files: 'Listing',
    search_code: 'Searching', search_in_documents: 'Searching', extract_table: 'Extracting',
    edit_file: 'Editing', write_file: 'Writing', write_report: 'Writing',
    move_file: 'Moving', rename_file: 'Renaming',
    run_shell: 'Running', start_process: 'Starting', process_output: 'Reading output of', stop_process: 'Stopping',
    fetch_url: 'Fetching', web_search: 'Searching', remember_fact: 'Remembering', forget_fact: 'Forgetting', list_facts: 'Listing memory',
    use_skill: 'Using skill', read_skill_file: 'Reading skill file', update_plan: 'Updating',
    system_info: 'Checking',
    // row 63: the research helpers
    wikipedia_lookup: 'Looking up', github_search: 'Searching GitHub', stackoverflow_search: 'Searching Stack Overflow',
  }
  const verb = verbs[call.name] ?? 'Calling'
  return short ? `${verb} ${short}...` : `${verb}...`
}

/** The done form of a call label ('Read src/components/Hero.astro', 'Edited
    Navbar.astro', 'Ran npm run build', row 48 part 8). */
function doneLabel(call: ToolCall): string {
  const arg = callMainArg(call)
  const short = arg.length > 60 ? arg.slice(0, 60) + '...' : arg
  const verbs: Record<string, string> = {
    read_file: 'Read', read_document: 'Read', list_files: 'Listed',
    search_code: 'Searched', search_in_documents: 'Searched', extract_table: 'Extracted',
    edit_file: 'Edited', write_file: 'Wrote', write_report: 'Wrote',
    move_file: 'Moved', rename_file: 'Renamed',
    run_shell: 'Ran', start_process: 'Started', process_output: 'Read output of', stop_process: 'Stopped',
    fetch_url: 'Fetched', web_search: 'Searched', remember_fact: 'Remembered', forget_fact: 'Forgot', list_facts: 'Listed memory',
    use_skill: 'Used skill', read_skill_file: 'Read skill file', update_plan: 'Updated',
    system_info: 'Checked',
    // row 63: the research helpers
    wikipedia_lookup: 'Looked up', github_search: 'Searched GitHub', stackoverflow_search: 'Searched Stack Overflow',
  }
  const verb = verbs[call.name] ?? 'Called'
  return short ? `${verb} ${short}` : `${verb}`
}

function findStep(view: RunView, sid: string): RunStepView {
  let st = view.steps.find((x) => x.sid === sid)
  if (!st) {
    // row 48 part 8: no `Step N` label is created any more; the row stays
    // blank until a tool names it (step_end folds the tool name in)
    st = { sid, label: '', detail: '', state: 'pending' }
    view.steps.push(st)
  }
  return st
}

/** Review row 48 (F1/F3): under the INITIAL plan a turn past its last step
    (the loop numbers it s5, s6 ...) folds into the plan's last step instead
    of growing a new stepper row: tool calls are never stepper items (part 8;
    they live in the activity list) and a failure on turn 5+ still marks a
    visible plan step red (part 3). With no plan yet (old persisted events),
    the row is created as before. */
function planStep(view: RunView, sid: string): RunStepView {
  const hit = view.steps.find((x) => x.sid === sid)
  if (hit) return hit
  const last = view.steps[view.steps.length - 1]
  if (view.planSource !== 'model' && last && last.labelOwned === true) return last
  return findStep(view, sid)
}

/** Row 48 part 3: on a run that ended with an error the steps after the
    failure stay NEUTRAL (pending), never 'done'; the failing step was
    already marked stopped (red) by its ok-false step_end. */
function finalizeSteps(view: RunView, stopped: boolean, failed: boolean): void {
  view.steps.forEach((st) => {
    if (st.state === 'pending' || st.state === 'active') {
      st.state = failed ? 'pending' : stopped ? 'stopped' : 'done'
    }
  })
}

/** Row 50 (owner addition 6): one tool call under the 'actions' source.
    Consecutive calls of the same kind merge into one step ('Read 3 files');
    a new kind closes the previous step and opens its own, named after the
    action ('Scan project files', 'Read Base.astro', 'Edit Base.astro',
    'Verify changes'). The step's timer starts with its first call's turn. */
function foldActionCall(view: RunView, call: ToolCall, ts: number): void {
  const name = call?.name ?? 'tool'
  const args = (call?.args ?? {}) as Record<string, unknown>
  const phase = actionPhase(name, args, view.actEdited === true)
  const target = typeof args['path'] === 'string' ? (args['path'] as string)
    : typeof args['command'] === 'string' ? (args['command'] as string) : name
  const last = view.steps[view.steps.length - 1]
  if (last && last.phaseKey === phase.key && last.state !== 'stopped') {
    last.phaseCount = (last.phaseCount ?? 1) + 1
    const targets = last.phaseTargets ?? []
    if (!targets.includes(target)) targets.push(target)
    last.phaseTargets = targets
    last.label = mergedPhaseLabel(phase.key, last.phaseFirstLabel ?? last.label, last.phaseCount, targets.length)
    last.state = 'active'
    last.detail = 'running...'
  } else {
    if (last && last.state === 'active') last.state = 'done'
    view.steps.push({
      sid: `a${view.steps.length + 1}`,
      label: phase.label,
      detail: 'running...',
      state: 'active',
      startTs: view.actTurnTs ?? ts,
      labelOwned: true,
      phaseKey: phase.key,
      phaseCount: 1,
      phaseTargets: [target],
      phaseFirstLabel: phase.label,
    })
  }
  if (phase.key === 'edit') view.actEdited = true
  view.actTurnCall = true
}

/** Row 50 (owner addition 6): a step_end under the 'actions' source times
    the step its call opened (or extended); a turn without a call (the final
    answer) leaves the steps alone unless it failed - then the last step (or
    an 'Answer' step when none ran) is marked stopped. */
function foldActionStepEnd(view: RunView, ev: Extract<AgentEvent, { kind: 'step_end' }>): void {
  const last = view.steps[view.steps.length - 1]
  if (view.actTurnCall === true && last) {
    if (last.startTs !== undefined) last.durS = `${((ev.ts - last.startTs) / 1000).toFixed(1)}s`
    if (ev.detail) last.detail = ev.detail
    if (!ev.ok) last.state = 'stopped'
  } else if (!ev.ok) {
    if (last) {
      last.state = 'stopped'
      if (ev.detail) last.detail = ev.detail
    } else {
      view.steps.push({ sid: 'a1', label: 'Answer', detail: ev.detail ?? '', state: 'stopped', labelOwned: true })
    }
  } else if (!last) {
    // an answer with no tool call at all under 'actions' (rare: the plan
    // went out for another reason) shows the one Answer step
    const st: RunStepView = { sid: 'a1', label: 'Answer', detail: ev.detail ?? '', state: 'done', labelOwned: true }
    if (view.actTurnTs !== undefined) st.durS = `${((ev.ts - view.actTurnTs) / 1000).toFixed(1)}s`
    view.steps.push(st)
  }
  // row 11 review: a web_search step keeps its query line on the card
  if (ev.ok && ev.detail && ev.detail.startsWith(WEB_SEARCH_DETAIL_PREFIX)) {
    if (!Array.isArray(view.searches)) view.searches = []
    if (view.searches.length < MAX_SEARCH_LINES) view.searches.push(ev.detail.replace(DETAIL_NOTES_SUFFIX, ''))
  }
  view.actTurnCall = false
}

/**
 * Folds one agent event into the run view (creating it on first
 * sight) and refreshes the DOM through the registered updater.
 * Safe to replay: applying the same event twice yields the same
 * state for plan/step_start/step_end/kpi/table/artifact.
 */
export function applyAgentEvent(runId: string, ev: AgentEvent): RunView {
  const view = views.get(runId) ?? createRunView(runId)
  switch (ev.kind) {
    case 'wait': {
      // row 80: the phase line; only while the run runs
      if (view.status === 'running') {
        const { kind: _k, runId: _r, ...w } = ev
        void _k; void _r
        view.wait = w.phase === 'none' ? null : w
        // the live count of a generating turn also drives the header meter
        if (w.phase === 'generating') {
          if (typeof w.tokPerSec === 'number') view.speed = w.tokPerSec
          if (typeof w.tokens === 'number') view.tokens = w.tokens
        }
      }
      break
    }
    case 'plan': {
      // row 09 (plan 3.2): running -> active, done -> done, failed -> the
      // existing stopped state, pending/missing -> pending; the source says
      // how later step_start/step_end events fold (plan 3.4 items 3-4)
      // row 50 (owner addition 6): 'actions' = no plan from the model yet;
      // the steps are named after the calls really run (tool_call below),
      // never after a static per-mode plan
      if (ev.source === 'actions') {
        if (view.planSource !== 'actions') view.steps = []
        view.planSource = 'actions'
        break
      }
      view.planSource = ev.source ?? 'initial'
      // review 1 (S3): a step the new plan keeps (same id) keeps its timing
      // and detail - under a model plan they come from step_start/step_end
      // only (plan 3.2), so a plan update must not wipe them
      const prev = new Map(view.steps.map((x) => [x.sid, x]))
      view.steps = ev.steps.map((st) => {
        const old = prev.get(st.id)
        const state = st.status === 'running' ? 'active' as const
          : st.status === 'done' ? 'done' as const
            : st.status === 'failed' ? 'stopped' as const
              : 'pending' as const
        // the transient 'running...' of a step_start never outlives the
        // step being active
        const keptDetail = old && !(old.detail === 'running...' && state !== 'active') ? old.detail : ''
        const row: RunStepView = { sid: st.id, label: st.label, detail: keptDetail, state, labelOwned: true }
        if (old?.startTs !== undefined) row.startTs = old.startTs
        if (old?.durS !== undefined) row.durS = old.durS
        return row
      })
      break
    }
    case 'step_start': {
      if (view.planSource === 'actions') {
        // a new turn: the previous action step is finished (a call of the
        // same kind in this turn reopens it)
        const prev = view.steps[view.steps.length - 1]
        if (prev && prev.state === 'active') prev.state = 'done'
        view.actTurnTs = ev.ts
        view.actTurnCall = false
        break
      }
      // plan 3.4 item 3: under a model plan an id the plan does not know
      // creates no row (V19: exactly three .s-row whatever ids the model
      // picks); the state is left to the next plan event, only the timing
      // and detail change
      if (view.planSource === 'model' && !view.steps.some((x) => x.sid === ev.stepId)) break
      const st = planStep(view, ev.stepId)
      if (view.planSource !== 'model') st.state = 'active'
      st.startTs = ev.ts
      st.detail = 'running...'
      break
    }
    case 'step_end': {
      // review row 48 (R4): an ANSWERED confirm leaves the view once its
      // call's outcome arrives - the box shows 'Approved - running...' until
      // then and never comes back afterwards (the old sync restored it on
      // every event until the run ended)
      if (view.confirm && view.confirmAnswer) view.confirm = null
      // plan 3.4 item 3: an id the model plan does not know changes nothing
      if (view.planSource === 'model' && !view.steps.some((x) => x.sid === ev.stepId)) break
      if (view.planSource === 'actions') {
        foldActionStepEnd(view, ev)
      } else {
      const st = planStep(view, ev.stepId)
      // row 42 part 1D: a row the plan never labelled shows the tool name it
      // ran; row 48 part 8 keeps that (the `Step N` label is gone)
      if (ev.tool && st.labelOwned !== true && !st.label) st.label = ev.tool
      // plan 3.4 item 4: under a model plan an ok step_end changes only the
      // timing and detail (the state comes from the plan events), but a
      // FAILED run (ok false: budget, fatal, timeout, cut, repetition guard,
      // stop) still marks the step stopped, so a failed run never finalizes
      // its active step as done
      if (view.planSource === 'model') {
        if (!ev.ok) st.state = 'stopped'
      } else {
        st.state = ev.ok ? 'done' : 'stopped'
      }
      // real durations: ts deltas between step_start and step_end
      if (st.startTs !== undefined) st.durS = `${((ev.ts - st.startTs) / 1000).toFixed(1)}s`
      if (ev.detail) st.detail = ev.detail
      // row 11 review: a web_search step keeps its query line on the card
      if (ev.ok && ev.detail && ev.detail.startsWith(WEB_SEARCH_DETAIL_PREFIX)) {
        if (!Array.isArray(view.searches)) view.searches = []
        if (view.searches.length < MAX_SEARCH_LINES) view.searches.push(ev.detail.replace(DETAIL_NOTES_SUFFIX, ''))
      }
      }
      // row 48 part 8: the activity row of this call takes its outcome
      const row = ev.tool ? lastOpenCallRow(view, ev.tool) : undefined
      // review row 48 (F5): a call that ended WITHOUT running (rejected by the
      // user, stopped, refused by the repetition guard, an unavailable MCP
      // tool) gets a step_end with no tool: its open row closes as failed,
      // with the step's detail ('user rejected the action') as what it shows
      const unran = !ev.tool ? lastOpenCallRow(view, null) : undefined
      if (unran) {
        unran.ok = false
        if (ev.ts !== undefined && unran.ts !== undefined) unran.durS = `${Math.max(0, (ev.ts - unran.ts) / 1000).toFixed(1)}s`
        if (ev.detail) unran.obs = ev.detail
      }
      if (row) {
        // row 48 part 8: a recovered tool error still marks its activity row
        // as failed (red): the loop's step_end keeps ok:true for a recovered
        // error (the plan step must not stop, the run goes on), and the error
        // itself travels as the observation, which always starts with
        // 'TOOL ERROR' (tools.ts wraps every failed call that way)
        row.ok = ev.ok && !(typeof ev.obs === 'string' && ev.obs.startsWith('TOOL ERROR'))
        if (row.doneLabel) row.label = row.doneLabel
        if (ev.ts !== undefined && row.ts !== undefined) row.durS = `${Math.max(0, (ev.ts - row.ts) / 1000).toFixed(1)}s`
        if (ev.obs !== undefined) row.obs = ev.obs
      }
      break
    }
    // row 48 part 8: one activity row per tool call, emitted before the call
    // runs. update_plan is the plan itself: the stepper covers it, the
    // activity list does not repeat it.
    case 'tool_call': {
      if (ev.call?.name === 'update_plan') break
      if (view.planSource === 'actions') foldActionCall(view, ev.call, ev.ts)
      if (!Array.isArray(view.calls)) view.calls = []
      view.calls.push({
        id: ev.call?.id ?? `c${view.calls.length + 1}`,
        tool: ev.call?.name ?? 'tool',
        label: runningLabel(ev.call),
        doneLabel: doneLabel(ev.call),
        family: callFamily(ev.call?.name ?? ''),
        ok: null,
        ts: ev.ts,
      })
      break
    }
    case 'token':
      view.answer += ev.text
      break
    case 'answer_replace':
      // owner 2026-12-19: the live stream is provisional; a turn that is not
      // the answer takes its text back, and the answer turn lands the exact
      // final text over whatever was streamed
      view.answer = ev.text
      break

    case 'kpi': {
      const hit = view.kpis.find((k) => k.key === ev.key)
      if (hit) {
        hit.label = ev.label
        hit.value = ev.value
        hit.sub = ev.sub
      } else {
        view.kpis.push({ key: ev.key, label: ev.label, value: ev.value, sub: ev.sub })
      }
      break
    }
    case 'table': {
      const hit = view.tables.find((t) => t.title === ev.title)
      if (hit) {
        hit.columns = ev.columns
        hit.rows = ev.rows
      } else {
        view.tables.push({ title: ev.title, columns: ev.columns, rows: ev.rows })
      }
      break
    }
    case 'artifact': {
      const hit = view.artifacts.find((a) => a.path === ev.path)
      if (hit) hit.fileKind = ev.fileKind
      else view.artifacts.push({ path: ev.path, fileKind: ev.fileKind })
      break
    }
    case 'confirm':
      view.confirm = { callName: ev.call.name, preview: ev.preview }
      // a fresh confirm is pending again (row 48 part 4): any earlier click
      // state of a previous confirm does not leak into this one
      view.confirmAnswer = undefined
      break
    case 'done': {
      const wasStopped = ev.summary.startsWith('Stopped')
      const endedWithError = ev.endedWithError === true
      finalizeSteps(view, wasStopped, endedWithError)
      view.status = wasStopped ? 'stopped' : 'done'
      view.speed = ev.stats.tokPerSec
      view.tokens = ev.stats.evalCount
      view.summary = ev.summary
      view.wait = null
      // row 80: a run that ended on an error shows it ONCE, in the banner
      // (it used to become the answer text too, a duplicate line)
      // (and a stopped run shows 'Stopped by user.' once, as its note)
      if (!view.answer && !endedWithError && !wasStopped) view.answer = ev.summary
      view.engine = ev.engine ? { providerId: String(ev.engine.providerId), label: String(ev.engine.label), managed: ev.engine.managed === true } : null
      view.confirm = null
      // row 10 (§4.5 item 3): every terminal done carries the undo state
      view.canUndo = ev.canUndo === true
      view.shellRan = ev.shellRan === true
      // row 26 (§4.3): an MCP tool ran -> the card notes undo does not cover it
      view.mcpRan = ev.mcpRan === true
      // row 40 (doc follow-ups): the digests of the documents this run read
      view.docsRead = (Array.isArray(ev.docsRead) ? ev.docsRead : [])
        .filter((d) => !!d && typeof d.path === 'string' && typeof d.digest === 'string')
        .slice(0, 3)
        .map((d) => ({ path: d.path, digest: d.digest }))
      // row 48 part 3/9c: a run-ending error keeps its banner (the steps
      // after the failure stayed neutral in finalizeSteps)
      view.endedWithError = endedWithError
      // row 87 item 9d: a step-limit run answered with what it had; the
      // card notes the answer is partial above it
      view.partial = ev.partial === true
      if (endedWithError && !view.error) view.error = ev.summary
      // row 48 part 9a: the changed files of the run, from the checkpoints
      view.filesChanged = foldFilesChanged(ev.filesChanged)
      break
    }
    case 'error': {
      // section 4 taxonomy: fatal false is recoverable (the model gets the error
      // back as an observation and the run continues). Row 48 part 9c: a
      // recovered error lands on its activity row ONLY - never a banner under
      // the final answer; the banner belongs to run-ending errors (fatal here,
      // the done event's endedWithError there).
      if (ev.fatal) {
        view.wait = null
        view.error = ev.message
        // row 48 part 5: the raw failing reply stays on the activity area
        if (ev.raw) view.rawError = ev.raw
        finalizeSteps(view, true, true)
        view.status = 'error'
        view.confirm = null
        // row 10 (§4.5 item 3): a fatal error carries the undo state too;
        // a stopped or failed run may already have changed files
        view.canUndo = ev.canUndo === true
        view.shellRan = ev.shellRan === true
        view.mcpRan = ev.mcpRan === true
        // review row 48 (F7): the files it changed before it died
        view.filesChanged = foldFilesChanged(ev.filesChanged)
      } else {
        // review row 48 (S3): a tool's own error arrives while its row is
        // still open; a run-ending error (budget, timeout, cut, step limit)
        // comes after the last row closed and belongs to the banner, never
        // to an earlier call that succeeded
        const row = lastOpenCallRow(view, null)
        if (row) row.error = ev.message
      }
      break
    }
  }
  domUpdater?.(runId, ev)
  return view
}

/** Row 48 part 9a: the done/fatal-error filesChanged payload, validated. */
function foldFilesChanged(raw: unknown): RunFilesChangedView[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((f): f is { path: string; added?: unknown; removed?: unknown; tag?: unknown } => !!f && typeof f.path === 'string')
    .map((f) => ({
      path: f.path,
      added: typeof f.added === 'number' ? f.added : 0,
      removed: typeof f.removed === 'number' ? f.removed : 0,
      ...(f.tag === 'new' || f.tag === 'deleted' || f.tag === 'moved' ? { tag: f.tag } : {}),
    }))
}

/** The last activity row of `tool` (any tool when null) that has not taken
    its outcome yet. */
function lastOpenCallRow(view: RunView, tool: string | null): RunCallView | undefined {
  if (!Array.isArray(view.calls)) return undefined
  for (let i = view.calls.length - 1; i >= 0; i--) {
    const row = view.calls[i]
    if ((tool === null || row.tool === tool) && row.ok === null) return row
  }
  return undefined
}

/** The confirm payload of a destructive call, for the preview box. */
export type { ToolCall }