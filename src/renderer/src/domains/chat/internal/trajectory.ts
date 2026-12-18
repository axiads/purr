/* chat: the session's Trajectory (owner 2026-12-17) - the right panel's
   second tab. Every request of the session with everything its run did, in
   order: reads, searches, edits (Edit badge), commands (Run badge), errors
   in red, each with its time; a row opens its output. A run card's summary
   link opens this tab at that run. */
import type { RunMsg } from './types'
import { $, esc } from '../../../shell'
import { folderIcon, plainIconSvg } from '../../../fileIcons'
import { cur } from '../../workspace'
import { activityRow, activitySummaryParts } from './runActivity'
import { fmtStageTime } from './runStages'

export type RightTab = 'explorer' | 'trajectory' | 'scm'

let tab: RightTab = 'explorer'

export function trajectoryOpen(): boolean {
  return tab === 'trajectory'
}

function setTab(next: RightTab): void {
  tab = next
  const panel = document.querySelector<HTMLElement>('#rightPanel')
  panel?.classList.toggle('traj-on', tab === 'trajectory')
  panel?.classList.toggle('scm-on', tab === 'scm')
  document.querySelectorAll<HTMLElement>('#rightTabs [data-rtab]').forEach((b) => {
    const on = b.dataset.rtab === tab
    b.classList.toggle('on', on)
    b.setAttribute('aria-selected', String(on))
  })
  if (tab === 'trajectory') renderTrajectory()
}

/** The right panel's current tab (owner 2026-12-18): sourceControl.ts reads
    it to decide whether its section shows and falls back off it. */
export function rightTab(): RightTab {
  return tab
}

export function setRightTab(next: RightTab): void {
  setTab(next)
}

/** Opens the panel (when hidden) on Trajectory, at run msgId. */
export function openTrajectory(msgId?: string): void {
  const app = document.querySelector<HTMLElement>('#app')
  const panel = document.querySelector<HTMLElement>('#rightPanel')
  if (window.innerWidth <= 1150) { if (panel && !panel.classList.contains('open')) $('#btnRightToggle').click() }
  else if (app?.classList.contains('right-off')) $('#btnRightToggle').click()
  setTab('trajectory')
  if (msgId) {
    const el = document.querySelector<HTMLElement>(`#trajectoryList [data-traj-run="${CSS.escape(msgId)}"]`)
    if (el) {
      el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      el.classList.add('flash')
      setTimeout(() => el.classList.remove('flash'), 1200)
    }
  }
}

/** Re-renders the list when the tab is shown (the chat calls it after a
    render; cheap when the tab is hidden). */
export function renderTrajectory(): void {
  if (tab !== 'trajectory') return
  const box = document.querySelector<HTMLElement>('#trajectoryList')
  if (!box) return
  const s = cur()
  if (!s) return
  const keepScroll = box.parentElement?.scrollTop ?? 0
  box.innerHTML = ''
  let any = false
  for (const m of s.messages) {
    if (m.role === 'user') continue
    if (!(m.role === 'agent' && m.kind === 'run')) continue
    const run = m as RunMsg
    const calls = run.calls ?? []
    const raw = typeof run.rawError === 'string' ? run.rawError : ''
    if (calls.length === 0 && !raw) continue
    any = true
    const group = document.createElement('div')
    group.className = 'traj-run'
    group.dataset.trajRun = run.id
    const { counts, totalMs } = activitySummaryParts(run)
    // owner 2026-12-17: the prompt/title line is gone (the run card and the
    // session already show it); the head keeps only the counts and the time
    group.innerHTML = `<div class="traj-head"><div class="traj-meta mono">${esc(counts)}${totalMs > 0 ? ` · ${esc(fmtStageTime(totalMs))}` : ''}${run.status === 'running' ? ' · running' : ''}</div></div>`
    const list = document.createElement('div')
    list.className = 'traj-calls'
    calls.forEach((c) => list.appendChild(activityRow(c)))
    // the raw model reply that broke the JSON contract (it was on the card)
    if (raw) {
      const rawRow = document.createElement('div')
      rawRow.className = 'act etab'
      rawRow.style.cssText = 'max-width:none;cursor:pointer;'
      rawRow.innerHTML = '<span class="etab-name" style="flex:1;min-width:0;color:var(--bad);">Model reply (raw)</span>'
      const rawBox = document.createElement('div')
      rawBox.className = 'codebox'
      rawBox.style.cssText = 'display:none;margin:2px 0 4px;max-height:200px;overflow:auto;white-space:pre-wrap;'
      rawBox.textContent = raw
      rawRow.addEventListener('click', () => { rawBox.style.display = rawBox.style.display === 'none' ? 'block' : 'none' })
      list.append(rawRow, rawBox)
    }
    group.appendChild(list)
    box.appendChild(group)
  }
  if (!any) box.innerHTML = '<div class="empty-hint">Nothing yet: the steps of each request (reads, edits, commands) show up here.</div>'
  if (box.parentElement) box.parentElement.scrollTop = keepScroll
}

export function initTrajectory(): void {
  document.querySelectorAll<HTMLElement>('#rightTabs [data-rtab]').forEach((b) => {
    b.addEventListener('click', () => setTab((b.dataset.rtab ?? 'explorer') as RightTab))
  })
  // owner 2026-12-18: each tab carries its glyph, in the tab's own colour
  const glyphs: Record<string, ReturnType<typeof plainIconSvg>> = {
    explorer: plainIconSvg(folderIcon(false), 13),
    trajectory: plainIconSvg({ family: 'route', colorVar: '--accent' }, 13),
  }
  document.querySelectorAll<HTMLElement>('#rightTabs [data-rtab]').forEach((b) => {
    const ico = glyphs[b.dataset.rtab ?? '']
    if (ico && !b.querySelector('svg')) b.innerHTML = ico + b.innerHTML
  })
}
