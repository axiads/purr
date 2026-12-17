/* providers: the selected model, the engine probe and the endpoint selection
   after a local start */
import type { ModelMeta } from '../../../../../shared/contracts/providers'
import { engine, knownProviders, recentRequestOk, settingsViewHandle } from './state'
import { emit, api, settings, schedulePersist, setSettings, $ } from '../../../shell'
import type { EngineId } from '../../../../../shared/contracts/types'
import { renderEngine } from './footer'
import { modelPop } from './popovers'
import { renderModelList } from './picker'
import { chooseConnectionModel } from '../../../../../shared/providerPresets'
import { openSettingsAt } from '../../../settingsView'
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
    // row 83: the model of the engine purr manages stays selected while that
    // engine is off ("Selected model (not running)", Turn on <engine>);
    // purr never jumps to another connection behind the user's back
    const managedId = settings.managedEngine ? `purr:${settings.managedEngine.engine}` : null
    const keepManaged = !!engine.selected && managedId !== null && engine.selectedProvider === managedId
    if (keepManaged && !sel) {
      // nothing to change: the card and the chat say the engine is off
    } else if (!engine.selected || !sel) {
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

/** Row 83: selects a model of a connection that answers now (Settings > AI
    > Change model, the chat's 'Or use a model that is ready now'); the same
    steps as the picker's choice. */
export function selectModel(providerId: string, name: string): void {
  engine.selected = name
  engine.selectedProvider = providerId
  engine.ttftMs = 0
  renderEngine()
  if (modelPop.classList.contains('open')) renderModelList()
  schedulePersist()
}

/** Row 75: after the connection wizard saved a cloud connection, select the
    model picked on its last step, or (a NEW connection, nothing picked) the
    'Recommended' pick when the connection's live list carries it. The probe
    runs first so the connection's models are known; a model the list does
    not carry is never selected. The user can change it in the picker. */
export async function selectConnectionModel(providerId: string, explicit: string | null, auto: boolean): Promise<void> {
  await refreshEngineStatus()
  const own = engine.models.filter((m) => m.providerId === providerId)
  const preset = engine.providers.find((p) => p.id === providerId)?.preset
  const name = chooseConnectionModel({ preset, models: own, explicit, auto })
  if (name === null) return
  engine.selected = name
  engine.selectedProvider = providerId
  engine.ttftMs = 0
  renderEngine()
  if (modelPop.classList.contains('open')) renderModelList()
  schedulePersist()
}

/* row 21 (README item (d)): after a start task reaches done, run the existing
   provider probe and select the new endpoint + model. registerEndpoint in main
   put Settings.defaultModel pe modelul pornit, deci selectorul il gasesc. */
export async function selectStartedEngine(engineId: EngineId): Promise<{ label: string; model: string | null; online: boolean } | null> {
  const wasOnline = engine.online
  try {
    const st = await api.engine.probe()
    engine.online = st.online
    engine.providers = st.providers
    engine.models = st.models
    const prov = st.providers.find((p) => p.id === `purr:${engineId}`) ?? null
    if (prov) {
      const s = await api.settings.get()
      // row 69: main saved the new connection and the managed engine; the
      // renderer's copy follows so the server controls know the engine
      setSettings(s)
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
    // row 69 (part 6): online = the probe reached the started engine's
    // endpoint; the wizard says Ready only then
    return { label: prov?.label ?? 'Local engine', model: prov ? engine.selected : null, online: !!prov && prov.online }
  } catch {
    return null
  }
}

/* row 21 (§7): "I already have a server" opens the endpoints popover; the
   settings view keeps owning the pop's toggle, only the classes are set here */
export function openSettingsPop(): void {
  // row 83: the settings open on AI (connections and engines live there)
  openSettingsAt('ai')
}
