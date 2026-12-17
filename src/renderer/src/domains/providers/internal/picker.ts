/* providers: the footer model picker and its empty state, Reconnect, the
   probe timers */
import { $, esc, CHECK_SVG, toast, schedulePersist, settings, api } from '../../../shell'
import { engine } from './state'
import { renderEngine, engineTick } from './footer'
import { setModelPop } from './popovers'
import { refreshEngineStatus } from './engine'
import { connectActionsRow } from './connectActions'
import { buildModelSearch, refocusModelSearch } from '../../../modelPickCards'
import { isLoopbackBaseUrl } from '../../../../../shared/runWait'
import { searchModels } from '../../../../../shared/providerPresets'
import type { ModelMeta } from '../../../../../shared/contracts/providers'

/** Row 75: the 'All models' search query per connection (UI state only). */
const pickerQueries = new Map<string, string>()

/** Selects a model of a connection (the pick card and the list row share it). */
function selectFromPicker(m: { name: string; providerId: string }): void {
  engine.selected = m.name
  engine.selectedProvider = m.providerId
  engine.ttftMs = 0
  renderEngine()
  renderModelList()
  setModelPop(false)
  toast(`Model switched: ${m.name}`)
  schedulePersist()
}

export function renderModelList(): void {
  const box = $('#modelList')
  // row 75: a re-render (the 5 s tick, a keystroke) keeps the search focus
  const active = document.activeElement
  const focusScope = active instanceof HTMLElement && box.contains(active) && active.getAttribute('data-role') === 'model-search'
    ? active.getAttribute('data-scope')
    : null
  box.innerHTML = ''
  if (!engine.online || engine.models.length === 0) {
    renderModelListEmpty(box)
    return
  }
  // owner 2026-12-17: the picker is only a model list, in two groups -
  // Local (this computer) and Cloud (cloud and other computers) - each model
  // with the connection it runs on; no server controls, no badges, no cards
  const provOf = (pid: string) => engine.providers.find((p) => p.id === pid)
  const isLocal = (pid: string) => {
    const p = provOf(pid)
    return !!p && !p.preset && isLoopbackBaseUrl(p.baseUrl)
  }
  const pids = [...new Set(engine.models.map((m) => m.providerId))]
  for (const [title, ids] of [['Local', pids.filter(isLocal)], ['Cloud', pids.filter((x) => !isLocal(x))]] as const) {
    if (ids.length === 0) continue
    const head = document.createElement('div')
    head.className = 'pop-lab'
    head.setAttribute('data-role', 'picker-group')
    // owner 2026-12-17: an icon before each group's name - a computer for
    // Local, a cloud for Cloud
    const icon = title === 'Local'
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4.25 4.25 0 0 1-.5 8.5H7Z"/></svg>'
    head.innerHTML = `<span class="picker-group-name">${icon}${esc(title)}</span>`
    box.appendChild(head)
    for (const pid of ids) {
      const own = engine.models.filter((x) => x.providerId === pid)
      const where = provOf(pid)?.label ?? pid
      // a long cloud list (OpenRouter) keeps its search box
      const query = pickerQueries.get(pid) ?? ''
      const search = buildModelSearch({
        count: own.length,
        value: query,
        scope: pid,
        onInput: (v) => {
          pickerQueries.set(pid, v)
          renderModelList()
          refocusModelSearch($('#modelList'), pid)
        },
      })
      if (search) box.appendChild(search)
      const shown: ModelMeta[] = search ? searchModels(own, query) : own
      for (const m of shown) {
        const b = document.createElement('button')
        b.className = 'm-item' + (m.providerId === engine.selectedProvider && m.name === engine.selected ? ' active' : '')
        b.setAttribute('data-role', 'picker-model')
        b.innerHTML = `<span class="m-top"><span class="m-name">${esc(m.displayName ?? m.name)}</span><span class="m-where">${esc(where)}</span><span class="m-check">${CHECK_SVG}</span></span>`
        b.title = `${m.name} on ${where}`
        b.addEventListener('click', () => selectFromPicker(m))
        box.appendChild(b)
      }
    }
  }
  refocusModelSearch(box, focusScope)
}

/* row 49 parts 1/2: the model picker's empty state. No engines at all: the
   row's two actions - 'Connect a cloud API' (row 57 part 3; was 'Add
   connection') opens Settings > Connections with the wizard open, 'Set up a
   local model' (row 49 wording replaced) opens the setup wizard. With configured
   connections that do not answer, they are listed under their name with the
   probe's reason ('Basalt qwen4 - unreachable') and a Retry. */
function renderModelListEmpty(box: HTMLElement): void {
  const hint = document.createElement('div')
  hint.className = 'empty-hint'
  hint.style.padding = '8px 9px'
  hint.textContent = engine.online
    ? 'No models installed. Run: ollama pull <model>'
    : 'No model connected.'
  box.appendChild(hint)
  if (engine.online) return
  // row 57 part 3: the same two actions, labels and order as the chat's
  // empty state and the failed send (connectActions.ts)
  const actions = connectActionsRow({
    roles: { cloud: 'picker-add-connection', local: 'picker-setup-engine' },
    before: () => setModelPop(false),
  })
  actions.style.padding = '0 9px'
  box.appendChild(actions)
  // the configured connections that do not answer, with their reason
  const configured = settings.endpoints
  if (configured.length === 0) return
  void api.engine.endpointStatus().then((statuses) => {
    const offline = configured.filter((ep) => statuses[ep.id]?.online !== true)
    for (const ep of offline) {
      const row = document.createElement('div')
      row.className = 'picker-offline'
      row.style.padding = '0 9px'
      row.setAttribute('data-role', 'picker-offline-row')
      const name = document.createElement('span')
      name.textContent = `${ep.label} - ${statuses[ep.id]?.reason ?? 'unreachable'}`
      const retry = document.createElement('button')
      retry.className = 'act'
      retry.setAttribute('data-role', 'picker-retry')
      retry.textContent = 'Retry'
      retry.addEventListener('click', () => { renderModelList() })
      row.append(name, retry)
      box.appendChild(row)
    }
  }).catch(() => undefined)
}

$('#btnReconnect').addEventListener('click', async () => {
  engine.reconnecting = true
  renderEngine()
  await refreshEngineStatus()
  engine.reconnecting = false
  renderEngine()
  toast(
    engine.online
      ? `Connected: ${engine.providers.map((p) => p.label).join(', ')}`
      : 'No connection is answering',
    engine.online ? '✓' : '!',
  )
})

setInterval(engineTick, 1500)
setInterval(() => { void refreshEngineStatus() }, 5000)
