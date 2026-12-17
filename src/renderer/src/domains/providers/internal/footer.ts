/* providers: the footer status pill and telemetry render */
import type { ModelMeta } from '../../../../../shared/contracts/providers'
import { footerPill } from '../../../../../shared/uxFixes'
import { engine, knownProviders, requestHealth, setupViewRef } from './state'
import { settings, $, esc, emit } from '../../../shell'
import { vramUsedGb, selectedModel } from './engine'
import { isLoopbackConnection, refreshServerInfo } from './serverInfo'
import { pop } from './popovers'
import { ctlPill, renderEngineCtl } from './engineControl'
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
  // row 69: a managed local engine that is not running says so in plain
  // words (Starting..., Loading model..., Stopped, Failed, Can't reach)
  const ctlView = ctlPill()
  if (ctlView) {
    $('#engineDot').className = 'dot' + (ctlView.state === 'starting' ? ' wait' : ' off')
    $('#modelPillText').innerHTML = `<b>${esc(ctlView.text)}</b>`
    $('#modelPill').setAttribute('data-state', ctlView.state === 'starting' ? 'starting' : 'offline')
    $('#modelPill').title = `${ctlView.text}. Click for the server controls.`
  }
  renderEngineCtl()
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
  // row 76: the findings are read only for a loopback connection with the
  // popover open (the local engines'; a remote server is not purr's to
  // tune); row 82 part 4: the Engines & models link itself is always there
  if (engine.online && loopback && pop.classList.contains('open')) void maybeRefreshOptimizeHint()
  else if (optimizeHintCache && engine.online && loopback) renderOptimizeHint(optimizeHintCache.count)
  else { optimizeHintCache = null; renderOptimizeHint(0) }
  // row 14: the thinking controls follow the selected model (support) and
  // the current session (choice); renderEngine is the choke point every
  // state change that can move either one goes through (the chat's
  // syncThinkUI, subscribed on the bus)
  emit('engine:rendered', undefined)
}

/* row 76: the quiet hint in the status popover - when something is clearly
   off on the local engine (the optimize report's findings), one line names
   the count and offers the Engines & models manager. Cached for a minute:
   renderEngine runs on every engine tick. */
const OPTIMIZE_HINT_TTL_MS = 60_000
let optimizeHintCache: { at: number; count: number } | null = null
// renderEngine runs on every tick: one report read at a time
let optimizeHintInFlight = false

function renderOptimizeHint(count: number): void {
  const hint = $('#optimizeHint')
  if (!hint) return
  // row 82 part 4: the popover always carries the way to Engines & models
  // (and its Optimize panels); when something is clearly off, one quiet line
  // above it names the count
  const sig = String(count > 0 ? count : 0)
  if (hint.getAttribute('data-sig') === sig && hint.childElementCount > 0) return
  hint.setAttribute('data-sig', sig)
  hint.style.display = ''
  const line = count > 0
    ? `<div class="set-row" style="font-size:10.5px;color:var(--warn);">${count} thing${count === 1 ? '' : 's'} on the local engine could be tuned.</div>`
    : ''
  hint.innerHTML = `${line}<button class="act" id="optimizeHintOpen" style="padding:2px 8px;font-size:10.5px;margin-top:4px;" title="Engines, models and Optimize in Settings > AI">${count > 0 ? 'Optimize in Settings &gt; AI' : 'Settings &gt; AI · Optimize'}</button>`
  $('#optimizeHintOpen', hint).addEventListener('click', () => setupViewRef?.openManager())
}

export async function maybeRefreshOptimizeHint(): Promise<void> {
  if (!pop.classList.contains('open')) return
  const now = Date.now()
  if (optimizeHintCache && now - optimizeHintCache.at < OPTIMIZE_HINT_TTL_MS) {
    renderOptimizeHint(optimizeHintCache.count)
    return
  }
  if (optimizeHintInFlight) return
  optimizeHintInFlight = true
  try {
    const report = await window.purr.setup.optimize()
    // 'clearly off' = a setting of the running engine (split model, small
    // context, flash attention off); a faster engine for this GPU is advice
    // the panel shows, not something off
    const count = report.engines.reduce((n, e) => n + e.findings.filter((f) => f.kind !== 'faster-engine').length, 0)
    optimizeHintCache = { at: now, count }
    renderOptimizeHint(count)
  } catch {
    // a failed read stays quiet: no hint, no error inside the telemetry popover
    renderOptimizeHint(0)
  } finally {
    optimizeHintInFlight = false
  }
}

export function engineTick(): void {
  if (!engine.running) engine.speed = engine.speed > 0.5 ? engine.speed * 0.6 : 0
  engine.speedHistory.push(engine.speed)
  engine.speedHistory.shift()
  renderEngine()
}
