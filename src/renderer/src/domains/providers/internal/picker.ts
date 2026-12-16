/* providers: the footer model picker and its empty state, Reconnect, the
   probe timers */
import { $, esc, CHECK_SVG, toast, schedulePersist, settings, api } from '../../../shell'
import { engine } from './state'
import { renderEngine, engineTick } from './footer'
import { setModelPop } from './popovers'
import { refreshEngineStatus } from './engine'
import { connectActionsRow } from './connectActions'
import { buildAllModelsHead, buildModelSearch, buildPickCards, refocusModelSearch } from '../../../modelPickCards'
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
  const kindOf = (pid: string) => engine.providers.find((p) => p.id === pid)?.kind
  const groups = [...new Set(engine.models.map((m) => m.providerId))]
  const multi = groups.length > 1
  for (const pid of groups) {
    if (multi) {
      const head = document.createElement('div')
      head.className = 'empty-hint'
      head.style.padding = '8px 9px 2px'
      head.textContent = engine.providers.find((p) => p.id === pid)?.label ?? pid
      box.appendChild(head)
    }
    const own = engine.models.filter((x) => x.providerId === pid)
    // row 75: a cloud connection shows its recommended picks first as cards
    // (only those its key's live list carries), then 'All models'
    const preset = engine.providers.find((p) => p.id === pid)?.preset
    const cards = buildPickCards({
      preset,
      models: own,
      selected: pid === engine.selectedProvider ? engine.selected : null,
      onPick: (name) => selectFromPicker({ name, providerId: pid }),
    })
    for (const c of cards) box.appendChild(c)
    if (cards.length > 0) box.appendChild(buildAllModelsHead())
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
      const vramGb = (m.loadedVramBytes || m.sizeBytes) / (1024 * 1024 * 1024)
      b.innerHTML = `
        <span class="m-top"><span class="m-name">${esc(m.name)}</span>
          <span class="m-check">${CHECK_SVG}</span></span>
        <span class="m-meta"><span class="m-badge">${esc(m.quantization || m.family || 'gguf')}</span>${kindOf(pid) === 'openai' ? '<span class="m-badge">OpenAI</span>' : ''}<span class="m-vram">${vramGb.toFixed(1)} GB${m.parameterSize ? ' · ' + esc(m.parameterSize) : ''}${m.contextLength ? ' · ctx ' + m.contextLength : ''}</span></span>`
      b.addEventListener('click', () => selectFromPicker(m))
      box.appendChild(b)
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
