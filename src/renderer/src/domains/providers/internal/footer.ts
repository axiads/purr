/* providers: the footer status pill and telemetry render */
import type { ModelMeta } from '../../../../../shared/contracts/providers'
import { footerPill } from '../../../../../shared/uxFixes'
import { engine, knownProviders, requestHealth } from './state'
import { settings, $, esc, emit } from '../../../shell'
import { vramUsedGb, selectedModel } from './engine'
import { isLoopbackConnection, refreshServerInfo } from './serverInfo'
import { pop } from './popovers'
/** Row 50 (owner addition 7): the footer pill's view of the active provider. */
function pillView(sel: ModelMeta | undefined): ReturnType<typeof footerPill> {
  const pid = engine.selectedProvider ?? sel?.providerId ?? null
  const prov = (pid ? engine.providers.find((p) => p.id === pid) ?? knownProviders.get(pid) : undefined) ?? null
  const ep = pid ? settings.endpoints.find((e) => e.id === pid) : undefined
  const label = prov?.label ?? ep?.label ?? null
  const health = pid ? requestHealth.get(pid) : undefined
  const probeOnline = engine.online && !!pid && engine.providers.some((p) => p.id === pid)
  return footerPill({
    providerLabel: label && (sel || prov || ep) ? label : null,
    baseUrl: prov?.baseUrl ?? ep?.baseUrl ?? null,
    model: sel?.name ?? engine.selected ?? null,
    probeOnline,
    answering: engine.running,
    lastRequestOk: health ? health.ok : null,
    lastRequestAgeMs: health ? Date.now() - health.at : Number.POSITIVE_INFINITY,
  })
}

/** Row 56 part 2: the memory figure the run card shows - the local probe's
    number for a local engine on this machine (a loopback connection, the
    row 49 telemetry rule), null for a remote one (no '0.0 GB' there) and
    while the selected provider is not known yet (before the first probe). */
export function localVramGb(): number | null {
  const known = !!engine.selectedProvider && engine.providers.some((p) => p.id === engine.selectedProvider)
  return known && isLoopbackConnection() ? vramUsedGb() : null
}

export function renderEngine(): void {
  const vramTotal = engine.vramTotalGb ?? 32
  const used = engine.online ? vramUsedGb() : 0
  const sel = selectedModel()
  // row 50 (owner addition 7): the pill names the REAL active provider and
  // its state ('Local · Ollama · qwen3:8b', 'Basalt qwen4'), from the probe
  // AND the real request results; never 'Offline' while a model answers
  const pill = pillView(sel)
  $('#engineDot').className = 'dot' + (pill.state === 'none' || pill.state === 'offline' ? ' off' : (engine.reconnecting ? ' wait' : (pill.state === 'answering' ? ' run' : '')))
  $('#modelPillText').innerHTML = pill.model ? `${esc(pill.where)} · <b>${esc(pill.model)}</b>` : `<b>${esc(pill.text)}</b>`
  $('#modelPill').title = pill.title
  $('#modelPill').setAttribute('data-state', pill.state)
  const prov = engine.providers.find((p) => p.id === engine.selectedProvider)
  $('#engineState').textContent = !engine.online ? 'offline' : `${prov?.label ?? 'Local engine'} · online`
  if (sel) {
    const bits = [sel.quantization, sel.parameterSize ? `${sel.parameterSize} par.` : '', sel.contextLength ? `ctx ${sel.contextLength}` : ''].filter(Boolean)
    $('#modelMeta').textContent = `${bits.join(' · ')} · VRAM ${used.toFixed(1)} GB`.trim()
  } else {
    $('#modelMeta').textContent = engine.online ? 'no models installed' : 'engine offline'
  }
  const segs = 24
  const filled = Math.max(0, Math.min(segs, Math.round((used / vramTotal) * segs)))
  const bar = $('#vramBar')
  if (bar.children.length !== segs) {
    bar.innerHTML = ''
    for (let i = 0; i < segs; i++) { const d = document.createElement('div'); d.className = 'vseg'; bar.appendChild(d) }
  }
  ;[...bar.children].forEach((el, i) => { (el as HTMLElement).className = 'vseg' + (i < filled ? ' on' : '') })
  $('#vramText').textContent = `${used.toFixed(1)} / ${vramTotal} GB`
  // KV cache: Ollama does not expose this metric; keep it discreet
  $('#kvText').textContent = engine.running ? '~active' : '-'
  $('#kvFill').style.width = engine.running ? '35%' : '0%'
  $('#speedText').textContent = engine.speed.toFixed(0)
  $('#ttftText').textContent = engine.online && engine.ttftMs > 0 ? `${(engine.ttftMs / 1000).toFixed(2)} s` : '-'
  const h = engine.speedHistory
  const n = h.length
  const max = Math.max(60, ...h)
  const pts = h.map((v, i) => `${((i / (n - 1)) * 200).toFixed(1)},${(26 - (v / max) * 22).toFixed(1)}`).join(' ')
  $('#sparkLine').setAttribute('points', pts)
  // row 49 part 7: the pulse button hides when nothing is connected; the
  // local hardware block (VRAM/KV) shows only for a LOOPBACK connection, a
  // remote one shows what the server reports about itself under 'Server'
  // (tok/s and TTFT stay for both)
  const telBtn = $<HTMLButtonElement>('#btnTelemetry')
  if (telBtn) telBtn.style.display = engine.online ? '' : 'none'
  const loopback = isLoopbackConnection()
  const hwBlock = $('#hwBlock')
  if (hwBlock) hwBlock.style.display = engine.online && loopback ? '' : 'none'
  const serverBlock = $('#serverBlock')
  if (serverBlock) serverBlock.style.display = engine.online && !loopback ? '' : 'none'
  if (engine.online && !loopback && pop.classList.contains('open')) void refreshServerInfo()
  // row 14: the thinking controls follow the selected model (support) and
  // the current session (choice); renderEngine is the choke point every
  // state change that can move either one goes through (the chat's
  // syncThinkUI, subscribed on the bus)
  emit('engine:rendered', undefined)
}

export function engineTick(): void {
  if (!engine.running) engine.speed = engine.speed > 0.5 ? engine.speed * 0.6 : 0
  engine.speedHistory.push(engine.speed)
  engine.speedHistory.shift()
  renderEngine()
}
