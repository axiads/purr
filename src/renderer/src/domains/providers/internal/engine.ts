/* providers: the selected model, the engine probe and the endpoint selection
   after a local start */
import type { ModelMeta } from '../../../../../shared/contracts/providers'
import { engine, knownProviders, recentRequestOk, settingsViewHandle } from './state'
import { emit, api, settings, $ } from '../../../shell'
import type { EngineId } from '../../../../../shared/contracts/types'
import { renderEngine } from './footer'
import { modelPop } from './popovers'
import { renderModelList } from './picker'
/* ---------------- local engine (real Ollama) ---------------- */

export function selectedModel(): ModelMeta | undefined {
  return (
    engine.models.find((m) => m.providerId === engine.selectedProvider && m.name === engine.selected) ??
    engine.models.find((m) => m.name === engine.selected)
  )
}

export function vramUsedGb(): number {
  const m = selectedModel()
  if (!m) return 0
  if ((m.loadedVramBytes ?? 0) > 0) return (m.loadedVramBytes ?? 0) / (1024 * 1024 * 1024)
  return m.sizeBytes > 0 ? m.sizeBytes / (1024 * 1024 * 1024) : 0
}

/** Row 44 review (F1): an empty session's content depends on engine.online
    (nothing online, the one-line notice offline), but the boot renders the
    messages before the first probe answers (engine.online starts false) and
    the periodic probe never re-rendered them, so an online engine kept the
    offline notice for good. Re-render an empty current session when the
    online state flips. */
function syncEmptySessionNotice(wasOnline: boolean): void {
  if (wasOnline === engine.online) return
  // the chat re-renders an empty current session (subscribed on the bus)
  emit('engine:online-changed', { online: engine.online })
}

export async function refreshEngineStatus(): Promise<void> {
  const wasOnline = engine.online
  try {
    const st = await api.engine.probe()
    for (const p of st.providers) knownProviders.set(p.id, p)
    // row 50 (owner addition 7): a probe that misses the selected provider
    // while it is answering (or right after it answered) does not turn it
    // offline - a busy server often misses the short probe deadline; the
    // real request result decides
    const selId = engine.selectedProvider
    const missed = selId !== null && engine.providers.some((p) => p.id === selId) &&
      !st.providers.some((p) => p.id === selId) && (engine.running || recentRequestOk(selId))
    engine.probeMissed = missed
    if (missed) {
      renderEngine()
      return
    }
    engine.online = st.online
    engine.providers = st.providers
    engine.models = st.models
    if (st.vramTotalGb) engine.vramTotalGb = st.vramTotalGb
    const sel = selectedModel()
    if (!engine.selected || !sel) {
      // M5: modelul implicit din setari are prioritate peste primul model listat
      const def = settings.defaultModel
        ? engine.models.find((m) => m.name === settings.defaultModel) ?? null
        : null
      const first = def ?? engine.models[0] ?? null
      engine.selected = first?.name ?? null
      engine.selectedProvider = first?.providerId ?? null
    } else {
      engine.selectedProvider = sel.providerId
    }
  } catch {
    engine.online = false
  }
  renderEngine()
  syncEmptySessionNotice(wasOnline)
  // row 49 part 5: the connection cards read the engine state at render time;
  // while the settings are open they follow the probe (model name + context,
  // the dot) on every refresh
  settingsViewHandle?.onEngineUpdate()
  if (modelPop.classList.contains('open')) renderModelList()
}

/* row 21 (README item (d)): after a start task reaches done, run the existing
   provider probe and select the new endpoint + model. registerEndpoint in main
   put Settings.defaultModel pe modelul pornit, deci selectorul il gasesc. */
export async function selectStartedEngine(engineId: EngineId): Promise<{ label: string; model: string | null } | null> {
  const wasOnline = engine.online
  try {
    const st = await api.engine.probe()
    engine.online = st.online
    engine.providers = st.providers
    engine.models = st.models
    const prov = st.providers.find((p) => p.id === `purr:${engineId}`) ?? null
    if (prov) {
      const s = await api.settings.get()
      const def = s.defaultModel
        ? st.models.find((m) => m.name === s.defaultModel && m.providerId === prov.id) ?? null
        : null
      const first = def ?? st.models.find((m) => m.providerId === prov.id) ?? null
      engine.selected = first?.name ?? null
      engine.selectedProvider = prov.id
    }
    renderEngine()
    syncEmptySessionNotice(wasOnline)
    if (modelPop.classList.contains('open')) renderModelList()
    return { label: prov?.label ?? 'Local engine', model: engine.selected }
  } catch {
    return null
  }
}

/* row 21 (§7): "I already have a server" opens the endpoints popover; the
   settings view keeps owning the pop's toggle, only the classes are set here */
export function openSettingsPop(): void {
  $('#settingsPop').classList.add('open')
  $('#btnSettings').setAttribute('aria-expanded', 'true')
}
