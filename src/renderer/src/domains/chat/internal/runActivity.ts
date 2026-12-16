/* chat: the run card's stepper and activity area, the inactive confirm and
   Retry */
import type { RunMsg, RunStep } from './types'
import { esc, schedulePersist, toast } from '../../../shell'
import type { RunCallView } from '../../../agentView'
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
export const ACTIVITY_ICONS: Record<string, string> = {
  read: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  run: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m4 7 5 5-5 5"/><path d="M12 19h8"/></svg>',
  other: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/></svg>',
}

/** The collapsed summary line of the activity area ('Read 6, edited 4, ran 7
    commands, 12.3 s'); while the run works it shows the current call
    ('Editing Navbar.astro...'). Pure. */
function activitySummaryText(m: RunMsg): string {
  const calls = m.calls ?? []
  if (m.status === 'running') {
    const running = [...calls].reverse().find((c) => c.ok === null) // review row 48 (F5): the CURRENT call is the last open one
    if (running) return running.label
  }
  if (calls.length === 0) return ''
  const counts = { read: 0, edit: 0, run: 0, other: 0 }
  let totalS = 0
  for (const c of calls) {
    counts[c.family]++
    if (c.durS) totalS += Number.parseFloat(c.durS) || 0
  }
  const parts: string[] = []
  if (counts.read > 0) parts.push(`Read ${counts.read}`)
  if (counts.edit > 0) parts.push(`edited ${counts.edit}`)
  if (counts.run > 0) parts.push(`ran ${counts.run} commands`)
  if (counts.other > 0) parts.push(`${counts.other} more`)
  if (totalS > 0) parts.push(`${totalS.toFixed(1)} s`)
  return parts.join(', ')
}

/** One expanded activity row: icon by family, the human label (red with the
    error on a failed call), the duration; a click shows the observation (or
    the recovered error), truncated. */
function activityRow(c: RunCallView): HTMLElement {
  const wrap = document.createElement('div')
  const row = document.createElement('div')
  row.className = 'act etab'
  row.style.cssText = 'max-width:none;cursor:pointer;'
  const ico = document.createElement('span')
  ico.className = 'etab-ico'
  ico.innerHTML = ACTIVITY_ICONS[c.family] ?? ACTIVITY_ICONS.other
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
  row.append(ico, name, dur)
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
  const calls = m.calls ?? []
  const raw = typeof m.rawError === 'string' ? m.rawError : ''
  if (calls.length === 0 && !raw) return null
  const box = document.createElement('div')
  box.className = 'summary-box'
  box.style.marginTop = '8px'
  const expanded = expandedActivity.has(m.id)
  const head = document.createElement('div')
  head.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;'
  head.setAttribute('role', 'button')
  head.tabIndex = 0
  head.setAttribute('aria-label', expanded ? 'Collapse the run activity' : 'Expand the run activity')
  const sum = document.createElement('span')
  sum.className = 'mono'
  sum.style.cssText = 'font-size:10.5px;color:var(--text-3);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  sum.textContent = activitySummaryText(m)
  const chev = document.createElement('span')
  chev.style.cssText = 'flex:none;color:var(--text-3);font-size:10px;'
  chev.textContent = expanded ? '\u25be' : '\u25b8'
  head.append(sum, chev)
  const toggle = (): void => {
    if (expandedActivity.has(m.id)) expandedActivity.delete(m.id)
    else expandedActivity.add(m.id)
    renderMessages()
  }
  head.addEventListener('click', toggle)
  head.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle() }
  })
  box.appendChild(head)
  if (expanded) {
    const list = document.createElement('div')
    list.style.cssText = 'display:flex;flex-direction:column;gap:2px;margin-top:6px;'
    calls.forEach((c) => list.appendChild(activityRow(c)))
    if (raw) {
      const rawRow = document.createElement('div')
      rawRow.className = 'act etab'
      rawRow.style.cssText = 'max-width:none;cursor:pointer;'
      rawRow.title = 'The raw model reply that broke the JSON contract'
      const rawName = document.createElement('span')
      rawName.className = 'etab-name'
      rawName.style.cssText = 'flex:1;min-width:0;color:var(--bad);'
      rawName.textContent = 'Model reply (raw)'
      rawRow.appendChild(rawName)
      const rawBox = document.createElement('div')
      rawBox.className = 'codebox'
      rawBox.style.cssText = 'display:none;margin:2px 0 4px;max-height:200px;overflow:auto;white-space:pre-wrap;'
      rawBox.textContent = raw
      rawRow.addEventListener('click', () => {
        rawBox.style.display = rawBox.style.display === 'none' ? 'block' : 'none'
      })
      rawRow.append(rawName)
      list.appendChild(rawRow)
      list.appendChild(rawBox)
    }
    box.appendChild(list)
  }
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
