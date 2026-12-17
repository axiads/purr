/* chat: the run card's stepper and activity area, the inactive confirm and
   Retry */
import type { RunMsg, RunStep } from './types'
import { esc, schedulePersist, toast } from '../../../shell'
import type { RunCallView } from '../../../agentView'
import { computeStages, fmtStageTime } from './runStages'
import { openTrajectory } from './trajectory'
import { engine, renderEngine } from '../../providers'
import { state } from '../../workspace'
import { renderMessages } from './messages'
import { updateSendState } from './composer'
import { startAgentRun } from './agentRuns'
export function progressOf(m: RunMsg): number {
  const done = m.steps.filter((s) => s.state === 'done').length
  return Math.round((done / m.steps.length) * 100)
}

/** Review row 48 (F2): the stepper shows at most STEPPER_MAX plan steps on
    one line - a window around the active (else the first not-done) step, so
    a 10-step model plan never wraps; the labels end in an ellipsis (CSS). */
const STEPPER_MAX = 6
export function visiblePlanSteps(m: RunMsg): RunStep[] {
  const plan = m.steps.filter((st) => st.label !== '')
  if (plan.length <= STEPPER_MAX) return plan
  let focus = plan.findIndex((st) => st.state === 'active' || st.state === 'stopped')
  if (focus < 0) focus = plan.findIndex((st) => st.state !== 'done')
  if (focus < 0) focus = plan.length - 1
  const start = Math.max(0, Math.min(focus - 2, plan.length - STEPPER_MAX))
  return plan.slice(start, start + STEPPER_MAX)
}

export function stepInner(st: RunStep): string {
  const mark = st.state === 'done'
    ? `<span class="s-mark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4"><path d="M20 6 9 17l-5-5"/></svg></span>`
    : '<span class="s-dot"></span>'
  const dur = st.durS ? `<span class="s-dur">${esc(st.durS)}</span>` : ''
  return `<span class="s-row">${mark}<span class="s-label">${esc(st.label)}</span></span>${dur}`
}

/* ---------------- row 48 part 8: the run card's activity area ---------------- */

// Which run cards show their activity list expanded (renderer-only state,
// keyed by message id; never persisted).
const expandedActivity = new Set<string>()

// The row icons by tool family, the frozen icon style (currentColor stroke).
// Owner 2026-12-17: search, list and web got their own glyphs, so Trajectory
// tells the actions apart at a glance (family keys stay for ACTIVITY_ICONS.run
// users in processes.ts).
export const ACTIVITY_ICONS: Record<string, string> = {
  read: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  run: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m4 7 5 5-5 5"/><path d="M12 19h8"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>',
  web: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a13.5 13.5 0 0 1 0 18 13.5 13.5 0 0 1 0-18z"/></svg>',
  other: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/></svg>',
}

/** The icon kind and colour per tool: each action family gets its own glyph
    and a theme colour, so the Trajectory rows read at a glance. Unknown
    tools keep their family's icon and colour. */
const TOOL_ICON_KINDS: Record<string, string> = {
  read_file: 'read', read_document: 'read', read_skill_file: 'read',
  list_files: 'list',
  search_code: 'search', search_in_documents: 'search', web_search: 'search',
  github_search: 'search', stackoverflow_search: 'search', wikipedia_lookup: 'search',
  fetch_url: 'web',
  edit_file: 'edit', write_file: 'edit', write_report: 'edit', export_document: 'edit',
  move_file: 'edit', rename_file: 'edit',
  run_shell: 'run', start_process: 'run', stop_process: 'run', process_output: 'run',
}

const ICON_COLORS: Record<string, string> = {
  read: 'var(--text-2)',
  list: 'var(--text-3)',
  search: 'var(--accent)',
  web: 'var(--accent)',
  edit: 'var(--warn)',
  run: 'var(--ok)',
  other: 'var(--text-3)',
}

/** The collapsed summary chip ('76 reads · 1 edit · 7 cmds · 2m 04s').
    Owner 2026-12-17: the total is the run's own time (the sum of the stage
    pills, runStages.ts), never the sum of the tool calls alone, so the two
    always agree; the current call lives on the card's live line. Pure. */
export function activitySummaryParts(m: RunMsg): { counts: string; totalMs: number } {
  const calls = m.calls ?? []
  const counts = { read: 0, edit: 0, run: 0, other: 0 }
  for (const c of calls) counts[c.family]++
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`
  const parts: string[] = []
  if (counts.read + counts.other > 0) parts.push(n(counts.read + counts.other, 'read', 'reads'))
  if (counts.edit > 0) parts.push(n(counts.edit, 'edit', 'edits'))
  if (counts.run > 0) parts.push(n(counts.run, 'cmd', 'cmds'))
  return { counts: parts.join(' · '), totalMs: computeStages(m, Date.now()).totalMs }
}

/** One expanded activity row: icon by family, the human label (red with the
    error on a failed call), the duration; a click shows the observation (or
    the recovered error), truncated. */
export function activityRow(c: RunCallView): HTMLElement {
  const wrap = document.createElement('div')
  const row = document.createElement('div')
  row.className = 'act etab'
  row.style.cssText = 'max-width:none;cursor:pointer;'
  // owner 2026-12-17: icon and colour per action kind, family as fallback
  const kind = TOOL_ICON_KINDS[c.tool] ?? c.family
  const ico = document.createElement('span')
  ico.className = 'etab-ico'
  ico.style.color = ICON_COLORS[kind] ?? ICON_COLORS.other
  ico.innerHTML = ACTIVITY_ICONS[kind] ?? ACTIVITY_ICONS.other
  const name = document.createElement('span')
  name.className = 'etab-name'
  name.style.cssText = 'flex:1;min-width:0;'
  const failed = c.ok === false
  name.textContent = failed ? (c.label) : (c.doneLabel ?? c.label)
  if (failed) name.style.color = 'var(--bad)'
  const dur = document.createElement('span')
  dur.className = 'mono'
  dur.style.cssText = 'font-size:9.5px;color:var(--text-3);flex:none;'
  dur.textContent = c.durS ?? ''
  // owner 2026-12-17: Edit and Run stand out from the muted reads
  if (c.family === 'edit' || c.family === 'run') {
    const badge = document.createElement('span')
    badge.className = `rs-badge ${c.family}`
    badge.textContent = c.family === 'edit' ? 'Edit' : 'Run'
    row.append(ico, badge, name, dur)
  } else {
    row.classList.add('muted-read')
    row.append(ico, name, dur)
  }
  // the observation (or the recovered error), truncated, under the row
  const detailBox = document.createElement('div')
  detailBox.className = 'codebox'
  detailBox.style.cssText = 'display:none;margin:2px 0 4px;max-height:160px;overflow:auto;white-space:pre-wrap;'
  const text = c.error ?? c.obs ?? ''
  detailBox.textContent = text.length > 600 ? `${text.slice(0, 600)}...` : text
  row.addEventListener('click', () => {
    if (!detailBox.textContent) return
    detailBox.style.display = detailBox.style.display === 'none' ? 'block' : 'none'
  })
  wrap.append(row, detailBox)
  return wrap
}

/** The activity area of a run card, or null when there is nothing to show.
    Row 48 part 5: the raw failing reply (first 2000 chars) of a fatal parse
    error stays here, as its own row. */
export function renderActivitySection(m: RunMsg): HTMLElement | null {
  // owner 2026-12-17: the card keeps one short link; everything the run did
  // is listed in the session's Trajectory (the right panel's second tab)
  const calls = m.calls ?? []
  const raw = typeof m.rawError === 'string' ? m.rawError : ''
  if (calls.length === 0 && !raw) return null
  const box = document.createElement('div')
  box.className = 'run-summary'
  const head = document.createElement('button')
  head.type = 'button'
  head.className = 'run-chip mono'
  head.setAttribute('data-role', 'run-trajectory-link')
  head.title = 'Show every step of this run in Trajectory'
  const { counts, totalMs } = activitySummaryParts(m)
  head.innerHTML = `<span>${esc(counts || (raw ? 'model reply' : ''))}</span>${totalMs > 0 ? `<span class="rs-sep">·</span><span data-run-total>${esc(fmtStageTime(totalMs))}</span>` : ''}<span class="run-chip-chev">\u2192</span>`
  head.addEventListener('click', () => openTrajectory(m.id))
  box.appendChild(head)
  return box
}

/** Row 48 part 4: the confirm was not applied (the run is no longer active):
    the card ends as stopped with 'This run is no longer active' and the Retry
    button that resends the request. */
export function markRunInactive(m: RunMsg): void {
  m.confirmAnswer = 'inactive'
  m.confirm = null
  m.status = 'stopped'
  m.interrupted = true
  m.error = 'This run is no longer active'
  engine.running = false
  renderMessages()
  renderEngine()
  updateSendState()
  schedulePersist()
}

/** Row 48 part 4: the Retry button resends the request. The interrupted
    card stays as it is; a new run card starts below it. */
export function retryRun(m: RunMsg): void {
  const s = state.sessions.find((x) => x.messages.includes(m))
  if (!s) {
    toast('Could not retry: the session is gone.', '!')
    return
  }
  // review row 48 (S3): one run at a time, as the composer's send path
  if (engine.running) {
    toast('A run is active; stop it first or wait for it to end.', '!')
    return
  }
  const text = m.retryText ?? m.title
  void startAgentRun(s, text, s.messages.length)
}
