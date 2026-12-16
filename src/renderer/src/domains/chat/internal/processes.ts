/* chat: the Processes strip of the current session */
import type { ProcessInfoView } from '../../../../../shared/contracts/agent'
import { api, toast, $ } from '../../../shell'
import { cur } from '../../workspace'
import { ACTIVITY_ICONS } from './runActivity'
/* row 49 part 2: the demo run pipeline (DemoStepDef, runPipeline) is gone
   with the demo path - the offline send now says 'No model connected' and
   offers the two ways to connect one (send() below, renderMessage). */

/* row 49 part 2: detectScenario + SCENARIOS (the offline demo runs) are gone
   with the demo path. */

/* row 49 part 2: CHAT_ANSWERS + chatAnswer (the offline demo answers) are
   gone with the demo path. */

/* ---------------- row 48 part 6: the 'Processes' strip ---------------- */

// The right panel's Processes strip: the session's background processes
// (start_process) with command, uptime, the live log tail on expand and a
// Stop button; a loopback URL in the output offers 'Open in browser' (the
// system browser, loopback only) and 'Preview' (the main-hosted view).

// Which processes show their log tail (renderer-only state, by process id).
const expandedProcesses = new Set<string>()
export let processesPollTimer: number | null = null

function fmtUptime(startedAt: number): string {
  const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

function processRow(p: ProcessInfoView): HTMLElement {
  const wrap = document.createElement('div')
  const row = document.createElement('div')
  row.className = 'act etab'
  row.style.cssText = 'max-width:none;cursor:pointer;'
  row.title = p.command
  const ico = document.createElement('span')
  ico.className = 'etab-ico'
  ico.innerHTML = ACTIVITY_ICONS.run
  const name = document.createElement('span')
  name.className = 'etab-name mono'
  name.style.cssText = 'flex:1;min-width:0;'
  name.textContent = p.command
  const up = document.createElement('span')
  up.className = 'mono'
  up.style.cssText = 'font-size:9.5px;color:var(--text-3);flex:none;white-space:nowrap;'
  up.textContent = p.exited
    ? `exited${p.exitCode !== null ? ` (${p.exitCode})` : ''}`
    : fmtUptime(p.startedAt)
  row.append(ico, name, up)
  const stop = document.createElement('button')
  stop.type = 'button'
  stop.className = 'icon-btn'
  stop.style.cssText = 'width:22px;height:22px;flex:none;'
  stop.title = p.exited ? 'The process has exited' : 'Stop the process'
  stop.setAttribute('aria-label', 'Stop the process')
  stop.textContent = '\u00d7'
  stop.disabled = p.exited
  stop.addEventListener('click', (ev) => {
    ev.stopPropagation()
    void api.agent.processes.stop(p.id).then(() => { void renderProcesses() })
  })
  row.appendChild(stop)
  wrap.appendChild(row)
  // the toggle listener goes on BEFORE the collapsed early return: a row
  // that never got its listener could never be expanded in the first place
  row.addEventListener('click', () => {
    if (expandedProcesses.has(p.id)) expandedProcesses.delete(p.id)
    else expandedProcesses.add(p.id)
    void renderProcesses()
  })
  if (!expandedProcesses.has(p.id)) return wrap
  // expanded: the live log tail + the URL actions (loopback only)
  const actions = document.createElement('div')
  actions.className = 'result-actions'
  actions.style.cssText = 'margin:2px 0 4px;flex-wrap:wrap;'
  if (p.url) {
    const openBtn = document.createElement('button')
    openBtn.className = 'act'
    openBtn.style.cssText = 'padding:3px 9px;font-size:10.5px;'
    openBtn.textContent = 'Open in browser'
    openBtn.title = p.url
    openBtn.addEventListener('click', () => {
      void api.agent.processes.openExternal(p.url ?? '').then((ok) => {
        if (!ok) toast('That URL cannot be opened', '!')
      })
    })
    const prevBtn = document.createElement('button')
    prevBtn.className = 'act'
    prevBtn.style.cssText = 'padding:3px 9px;font-size:10.5px;'
    prevBtn.textContent = 'Preview'
    prevBtn.title = 'Open the process in the preview pane'
    prevBtn.addEventListener('click', () => {
      void api.agent.processes.previewOpen(p.id).then((res) => {
        if (!res.open) toast(res.error ?? 'The preview could not be opened.', '!')
      })
    })
    actions.append(openBtn, prevBtn)
    wrap.appendChild(actions)
  }
  const tailBox = document.createElement('div')
  tailBox.className = 'codebox'
  tailBox.style.cssText = 'margin:2px 0 4px;max-height:140px;overflow:auto;white-space:pre-wrap;'
  tailBox.textContent = 'Loading output...'
  wrap.appendChild(tailBox)
  void api.agent.processes.tail(p.id, 40).then((text) => {
    tailBox.textContent = text.length > 0 ? text : '(no output yet)'
  })
  return wrap
}

/** Renders the strip for the current session; called on session switch and
    on a 2 s poll (uptime ticks, new output, processes that exited). */
export async function renderProcesses(): Promise<void> {
  const box = $('#processesList')
  const section = $('#processesSection')
  if (!box || !section) return
  const s = cur()
  if (!s) {
    section.style.display = 'none'
    return
  }
  let procs: ProcessInfoView[] = []
  try {
    procs = await api.agent.processes.list(s.id)
  } catch {
    procs = []
  }
  // drop the expand state of processes that are gone
  const alive = new Set(procs.map((p) => p.id))
  for (const id of Array.from(expandedProcesses)) if (!alive.has(id)) expandedProcesses.delete(id)
  section.style.display = procs.length > 0 ? '' : 'none'
  box.textContent = ''
  for (const p of procs) box.appendChild(processRow(p))
}

/** row 48 part 6: the Processes strip polls while the app runs (the poll
    dies with the window; the registry itself is stopped on quit) */
export function startProcessesPoll(): void {
  void renderProcesses()
  if (processesPollTimer === null) {
    processesPollTimer = window.setInterval(() => { void renderProcesses() }, 2000)
  }
}
