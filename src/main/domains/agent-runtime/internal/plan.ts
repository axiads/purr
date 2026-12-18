/* ============================================================
    Dynamic plan and self-verification (row 09, plan
    continuity design 3.1). Pure module: no electron, no
    I/O, no timers; importable from scripts/test-continuity.mjs
    through the registerHooks pattern. update_plan itself is
    handled in the loop (it changes loop state, not the disk),
    so nothing here executes anything.
    ============================================================ */
import type { AgentStepSpec, AllowedToolName, ModeId, PlanStepStatus, ToolName } from '../../../../shared/contracts/agent'
import { isMcpToolName } from '../../../../shared/mcp'

/** A model plan holds at most this many steps (plan 3.1). */
export const PLAN_MAX_STEPS = 10
/** One step label is cut here, after trimming (plan 3.1). */
export const PLAN_LABEL_MAX = 80
/** Step ids: 1-24 chars of letters, digits, underscore or dash (plan 3.1). */
export const PLAN_ID_PATTERN = /^[A-Za-z0-9_-]{1,24}$/

const PLAN_STATUSES: PlanStepStatus[] = ['pending', 'running', 'done', 'failed']

/** The labels planSteps has today (loop.ts, M3), the first one 'running',
    the rest 'pending' (plan 3.1). */
export function initialPlan(mode: ModeId, hasFiles: boolean): AgentStepSpec[] {
  const labels: Record<ModeId, string[]> = {
    chat: hasFiles
      ? ['Review the attached files', 'Compose the answer']
      : ['Understand the request', 'Compose the answer'],
    docs: ['Read the documents', 'Extract the information', 'Write the summary'],
    files: ['Scan the folder', 'Plan the changes', 'Apply the changes', 'Report the result'],
    media: ['Inspect the media files', 'Prepare the output'],
    // row 40: the code mode - inspect, read, change, verify
    code: ['Inspect the project tree', 'Read the relevant files', 'Apply the change', 'Verify the result'],
    // row 42 part 4: the loop resolves 'auto' to code/docs/chat before the
    // plan is built, so these labels are never the ones a run sees; the
    // chat pair keeps the Record total.
    auto: hasFiles
      ? ['Review the attached files', 'Compose the answer']
      : ['Understand the request', 'Compose the answer'],
  }
  const list = labels[mode] ?? labels.chat
  return list.map((label, i) => ({ id: `s${i + 1}`, label, status: i === 0 ? 'running' as const : 'pending' as const }))
}

/** Row 48 part 1: the ONE initial plan of every run - no mode, no mode
    wording: a run with attached files starts from reviewing them, every run
    starts from the project tree. The per-mode initialPlan above stays for
    the events and tests persisted before the mode selector was removed. */
export function initialPlanUnified(hasFiles: boolean): AgentStepSpec[] {
  const list = hasFiles
    ? ['Review the attached files', 'Apply the change', 'Verify the result']
    : ['Inspect the project tree', 'Read the relevant files', 'Apply the change', 'Verify the result']
  return list.map((label, i) => ({ id: `s${i + 1}`, label, status: i === 0 ? 'running' as const : 'pending' as const }))
}

/**
 * Validates update_plan args (plan 3.1); never throws. Rules, in order:
 * `steps` is an array of 1 to PLAN_MAX_STEPS objects; each `id` matches
 * PLAN_ID_PATTERN and is unique; `label` is a non-blank string, trimmed and
 * cut to PLAN_LABEL_MAX; `status` is one of the four values (missing ->
 * 'pending'); at most one step is 'running'. The first problem is named.
 */
export function validatePlanArgs(args: Record<string, unknown>):
  | { ok: true; steps: AgentStepSpec[] }
  | { ok: false; error: string } {
  const raw = args?.['steps']
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'steps must be an array of 1 to 10 steps' }
  }
  if (raw.length === 0) {
    return { ok: false, error: 'steps must have at least 1 step' }
  }
  if (raw.length > PLAN_MAX_STEPS) {
    return { ok: false, error: `steps must have at most ${PLAN_MAX_STEPS} steps` }
  }
  const seen = new Set<string>()
  const steps: AgentStepSpec[] = []
  let running = 0
  for (let i = 0; i < raw.length; i++) {
    const at = `step ${i + 1}`
    const entry = raw[i]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `${at} must be an object with id, label and status` }
    }
    const o = entry as Record<string, unknown>
    const id = o['id']
    if (typeof id !== 'string' || !PLAN_ID_PATTERN.test(id)) {
      return { ok: false, error: `${at}: id must be 1-24 chars of letters, digits, _ or - (got ${preview(id)})` }
    }
    if (seen.has(id)) {
      return { ok: false, error: `${at}: duplicate id "${id}"` }
    }
    seen.add(id)
    const labelRaw = o['label']
    if (typeof labelRaw !== 'string' || labelRaw.trim().length === 0) {
      return { ok: false, error: `${at}: label must be a non-blank string` }
    }
    // trimmed and cut: a plan label is UI chrome, so a hard cut at the cap
    // (no truncation marker, which would push the label past PLAN_LABEL_MAX)
    const label = labelRaw.trim().slice(0, PLAN_LABEL_MAX)
    let status: PlanStepStatus = 'pending'
    if (o['status'] !== undefined && o['status'] !== null) {
      if (typeof o['status'] !== 'string' || !PLAN_STATUSES.includes(o['status'] as PlanStepStatus)) {
        return { ok: false, error: `${at}: status must be one of pending, running, done, failed` }
      }
      status = o['status'] as PlanStepStatus
    }
    if (status === 'running') {
      running += 1
      if (running > 1) {
        return { ok: false, error: `${at}: at most one step may be running` }
      }
    }
    steps.push({ id, label, status })
  }
  return { ok: true, steps }
}

/** The step a model turn is attributed to (plan 3.1): first 'running',
    else first 'pending', else the last. An empty plan has no active step
    and gives '' (the loop never calls it with an empty plan). */
export function activeStepId(plan: AgentStepSpec[]): string {
  if (!Array.isArray(plan) || plan.length === 0) return ''
  const running = plan.find((s) => s.status === 'running')
  if (running) return running.id
  const pending = plan.find((s) => (s.status ?? 'pending') === 'pending')
  if (pending) return pending.id
  return plan[plan.length - 1].id
}

const PLAN_MARKERS: Record<PlanStepStatus, string> = {
  done: '[x]',
  running: '[>]',
  pending: '[ ]',
  failed: '[!]',
}

/** The block appended to the system message every turn (plan 3.1):
 *  "Current plan (keep it updated with update_plan):\n[x] s1 Read the files\n
 *   [>] s2 ...\n[ ] s3 ...\n[!] s4 ..." */
export function renderPlanBlock(plan: AgentStepSpec[]): string {
  const lines = (Array.isArray(plan) ? plan : []).map(
    (s) => `${PLAN_MARKERS[s.status ?? 'pending']} ${s.id} ${s.label}`,
  )
  return `Current plan (keep it updated with update_plan):\n${lines.join('\n')}`
}

/** Tools that change the work folder or the machine (plan 3.1). Row 40:
    write_file joins the list (it creates or overwrites a source file). Row
    64: export_document too (it creates a file; VERIFY_RULE names it). */
export const MUTATING_TOOLS: ToolName[] = ['edit_file', 'write_file', 'write_report', 'export_document', 'move_file', 'rename_file', 'run_shell']
/** Successful reads verify matching changed files; listings and searches do not. */
export const VERIFYING_TOOLS: ToolName[] = ['read_document', 'read_file']

/** Row 52: a run_shell command that only checks the project (build,
    typecheck, tests, lint, git status/diff/log) rather than changing it. The
    first word is a package runner or a known checker; npm/pnpm/yarn/bun need
    a check-named script. Pure, for the tracker and the unit checks. */
export function isCheckCommand(command: string): boolean {
  const words = command.trim().split(/\s+/).filter(Boolean).map((w) => w.toLowerCase())
  if (words.length === 0) return false
  const CHECK_WORD = /^(test|tests|build|typecheck|type-check|check|lint|verify|tsc|vitest|jest|pytest|mypy|ruff|eslint)(:[\w-]+)?$/
  const [first, second, third] = words
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(first)) {
    const script = second === 'run' || second === 'run-script' ? third : second
    return typeof script === 'string' && CHECK_WORD.test(script)
  }
  if (first === 'npx') return typeof second === 'string' && CHECK_WORD.test(second)
  if (['python', 'python3', 'py'].includes(first) && second === '-m') return ['pytest', 'unittest', 'mypy', 'ruff'].includes(third ?? '')
  if (first === 'node' && second === '--test') return true
  if (first === 'git') return ['status', 'diff', 'log', 'show'].includes(second ?? '')
  if (first === 'cargo' || first === 'go') return ['test', 'build', 'check', 'vet'].includes(second ?? '')
  if (first === 'make') return typeof second === 'string' && CHECK_WORD.test(second)
  return ['tsc', 'vitest', 'jest', 'pytest', 'mypy', 'ruff', 'eslint'].includes(first)
}

/** The one nudge message the loop sends when the model wants to answer
    right after a change it never checked (plan 3.1). */
export const VERIFY_NUDGE =
  'VERIFY FIRST: you changed files and have not checked the result yet. ' +
  'Read the changed files or run the project test/build command. Fix failed checks or explicitly report what remains failing, ' +
  'then give the final answer and say what the check showed.'

/** Path-specific readback and structured project-check outcomes. A new edit
 * gets a new nudge; unrelated reads and passing unrelated checks cannot hide
 * failures. Unresolved checks remain explicit in the final answer without
 * forcing an infinite retry loop on a broken project. */
export interface VerificationResult {
  args?: Record<string, unknown>
  executed?: boolean
  exitCode?: number | null
}

export class VerificationTracker {
  private unverified = false
  private revision = 0
  private nudgedRevision = -1
  private paths = new Set<string>()
  private unknownChanges = false
  private failedChecks = new Set<string>()

  private path(args?: Record<string, unknown>): string | null {
    const path = args?.['path']
    return typeof path === 'string' && path.trim() ? path.trim().replace(/\\/g, '/').replace(/^\.\//, '') : null
  }

  afterTool(name: AllowedToolName, success: boolean, command?: string, details: VerificationResult = {}): void {
    if (isMcpToolName(name)) return
    if (name === 'run_shell' && typeof command === 'string' && isCheckCommand(command)) {
      const checkKey = command.trim().replace(/\s+/g, ' ')
      const metadataOnly = /^git\s+(status|log|show|diff)(?:\s|$)/.test(checkKey) && !checkKey.includes('--check')
      if (!success || details.exitCode !== undefined && details.exitCode !== 0) {
        if (details.executed || details.exitCode !== undefined) this.failedChecks.add(checkKey)
        return
      }
      this.failedChecks.delete(checkKey)
      if (metadataOnly) return
      this.unverified = false
      this.unknownChanges = false
      this.paths.clear()
      return
    }
    if (!success && !details.executed) return
    if (MUTATING_TOOLS.includes(name as ToolName) || name === 'start_process') {
      this.unverified = true
      this.revision++
      const path = this.path(details.args)
      if (name === 'edit_file' && Array.isArray(details.args?.edits) && details.args.edits.length > 0) {
        for (const edit of details.args.edits) {
          const editedPath = edit && typeof edit === 'object' ? this.path(edit as Record<string, unknown>) : null
          if (editedPath) this.paths.add(editedPath)
          else this.unknownChanges = true
        }
        return
      }
      if (path && ['edit_file', 'write_file', 'write_report', 'export_document'].includes(name)) this.paths.add(path)
      else this.unknownChanges = true
      return
    }
    if (success && (name === 'read_file' || name === 'read_document')) {
      const path = this.path(details.args)
      if (path) this.paths.delete(path)
      if (!this.unknownChanges && this.paths.size === 0) this.unverified = false
    }
  }

  snapshot(): { paths: string[]; unknownChanges: boolean; failedChecks: string[] } {
    return { paths: [...this.paths], unknownChanges: this.unknownChanges || this.unverified && this.paths.size === 0, failedChecks: [...this.failedChecks] }
  }
  restore(value?: { paths: string[]; unknownChanges: boolean; failedChecks: string[] }): void {
    if (!value) return
    this.paths = new Set(value.paths)
    this.unknownChanges = value.unknownChanges
    this.failedChecks = new Set(value.failedChecks)
    this.unverified = this.unknownChanges || this.paths.size > 0
  }

  beforeAnswer(): 'nudge' | 'accept' {
    if ((this.unverified || this.failedChecks.size > 0) && this.nudgedRevision !== this.revision) {
      this.nudgedRevision = this.revision
      return 'nudge'
    }
    return 'accept'
  }

  finalWarning(): string | null {
    if (this.failedChecks.size > 0) return 'Verification warning: a project check failed and has not subsequently passed.'
    if (this.unverified) return 'Verification warning: the latest changes have not been verified.'
    return null
  }
}

function preview(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)
  return s.length > 40 ? `${s.slice(0, 40)}...` : s
}
