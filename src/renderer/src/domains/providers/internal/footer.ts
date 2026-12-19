/* providers: the footer status pill and telemetry render */
import type { ModelMeta } from '../../../../../shared/contracts/providers'
import { footerPill } from '../../../../../shared/uxFixes'
import { engine, knownProviders, requestHealth, setupViewRef } from './state'
import { settings, $, esc, emit } from '../../../shell'
import { vramUsedGb, selectedModel } from './engine'
import { isLoopbackConnection, refreshServerInfo, providerIsLocal } from './serverInfo'
import { LOCAL_GROUP_ICON, CLOUD_GROUP_ICON } from './groupIcons'
import { pop } from './popovers'
import { ctlPill, renderEngineCtl } from './engineControl'
import { formatTokSpeed } from '../../../../../shared/speedText'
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
  const dotState = pill.state === 'none' || pill.state === 'offline' ? 'off' : (engine.reconnecting ? 'wait' : (pill.state === 'answering' ? 'run' : 'ok'))
  // owner 2026-12-18: the status dot is hidden; the provider icon itself is
  // filled green (reachable) or red (offline), pulsing while it changes
  $('#engineDot').className = 'dot' + (dotState === 'ok' ? '' : ` ${dotState}`)
  // owner 2026-12-18: the pill shows the provider title alone ('Qwen 4'),
  // marked local or cloud with the picker's own glyphs; the model name stays
  // in the tooltip and in the panel's model line
  const markPid = engine.selectedProvider ?? sel?.providerId ?? null
  const markSrc = (markPid ? engine.providers.find((p) => p.id === markPid) ?? knownProviders.get(markPid) : undefined)
    ?? (markPid ? settings.endpoints.find((e) => e.id === markPid) : undefined)
    ?? null
  const mark = markSrc && providerIsLocal(markSrc) ? LOCAL_GROUP_ICON : CLOUD_GROUP_ICON
  $('#modelPillText').innerHTML = `${markSrc ? `<span class="pill-ico st-${dotState}" aria-hidden="true">${mark}</span>` : ''}${pill.model ? `<b>${esc(pill.where)}</b>` : `<b>${esc(pill.text)}</b>`}`
  $('#modelPill').title = pill.title
  $('#modelPill').setAttribute('data-state', pill.state)
  // row 69: a managed local engine that is not running says so in plain
  // words (Starting..., Loading model..., Stopped, Failed, Can't reach)
  const ctlView = ctlPill()
  if (ctlView) {
    $('#engineDot').className = 'dot' + (ctlView.state === 'starting' ? ' wait' : ' off')
    $('#modelPillText').innerHTML = `${markSrc ? `<span class="pill-ico st-off${ctlView.state === 'starting' ? ' st-pulse' : ''}" aria-hidden="true">${mark}</span>` : ''}<b>${esc(ctlView.text)}</b>`
    $('#modelPill').setAttribute('data-state', ctlView.state === 'starting' ? 'starting' : 'offline')
    $('#modelPill').title = `${ctlView.text}. Start or stop it in Settings > AI.`
  }
  renderEngineCtl()
  const prov = engine.providers.find((p) => p.id === engine.selectedProvider)
  // owner 2026-12-17: the server's name and a coloured state badge (green
  // Online / red Offline) instead of 'name · online'
  const stateSig = `${engine.online}|${prov?.label ?? ''}`
  const stateEl = $('#engineState')
  if (stateEl.getAttribute('data-sig') !== stateSig) {
    stateEl.setAttribute('data-sig', stateSig)
    stateEl.innerHTML = engine.online
      ? `${esc(prov?.label ?? 'Local engine')} <span class="st-pill badge ok" data-role="engine-online"><span class="st-pill-dot"></span>Online</span>`
      : `<span class="st-pill badge bad" data-role="engine-online"><span class="st-pill-dot"></span>Offline</span>`
  }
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
  // owner 2026-12-17: a Strata or Basalt reports the cards' memory and the
  // KV in use itself; those figures replace the model-size estimate
  if (pop.classList.contains('open') && engine.online && isLoopbackConnection()) void refreshLiveStats()
  applyLiveStats(segs)
  // the figure follows the one display rule of the shared speed wording;
  // '-' while nothing is being generated (no '0 tok/s' next to TTFT '-')
  $('#speedText').textContent = engine.speed > 0 ? formatTokSpeed(engine.speed) : '-'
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
  // owner 2026-12-17: no Optimize link or count in this panel
  renderOptimizeHint(0)
  // row 14: the thinking controls follow the selected model (support) and
  // the current session (choice); renderEngine is the choke point every
  // state change that can move either one goes through (the chat's
  // syncThinkUI, subscribed on the bus)
  emit('engine:rendered', undefined)
}

/* owner 2026-12-17: live figures of a Strata / Basalt (setup:liveStats),
   read at most every 3 s while the panel is open */
let live: { pid: string; at: number; stats: Awaited<ReturnType<typeof window.purr.setup.liveStats>> } | null = null
let liveInFlight = false

async function refreshLiveStats(): Promise<void> {
  const pid = engine.selectedProvider
  if (!pid || liveInFlight) return
  if (live && live.pid === pid && Date.now() - live.at < 3000) return
  liveInFlight = true
  try {
    const stats = await window.purr.setup.liveStats({ providerId: pid })
    live = { pid, at: Date.now(), stats }
  } catch {
    live = { pid, at: Date.now(), stats: null }
  } finally {
    liveInFlight = false
  }
}

function applyLiveStats(segs: number): void {
  const s = live && live.pid === engine.selectedProvider ? live.stats : null
  if (!s) return
  const gb = (b: number) => b / (1024 * 1024 * 1024)
  if (s.vramUsedBytes !== null && s.vramTotalBytes !== null && s.vramTotalBytes > 0) {
    const usedGb = gb(s.vramUsedBytes)
    const totalGb = gb(s.vramTotalBytes)
    $('#vramText').textContent = `${usedGb.toFixed(1)} / ${totalGb.toFixed(0)} GB`
    const filled = Math.max(0, Math.min(segs, Math.round((usedGb / totalGb) * segs)))
    ;[...$('#vramBar').children].forEach((el, i) => { (el as HTMLElement).className = 'vseg' + (i < filled ? ' on' : '') })
    const meta = $('#modelMeta')
    meta.textContent = meta.textContent.replace(/VRAM [0-9.]+ GB/, `VRAM ${usedGb.toFixed(1)} GB`)
  }
  if (s.kvUsedTokens !== null && s.kvCapacityTokens !== null && s.kvCapacityTokens > 0) {
    const pct = Math.round((s.kvUsedTokens / s.kvCapacityTokens) * 100)
    $('#kvText').textContent = `${s.kvUsedTokens.toLocaleString('en-US')} / ${s.kvCapacityTokens.toLocaleString('en-US')} tokens`
    $('#kvFill').style.width = `${Math.max(0, Math.min(100, pct))}%`
  } else if (s.kvResidentTokens !== null && s.contextTokens !== null && s.contextTokens > 0) {
    // Strata reports how its KV is placed, not how full it is: the context
    // tokens whose KV stays on the GPU; the rest streams from RAM
    const k = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n))
    const kvText = $('#kvText')
    kvText.textContent = `${s.kvFormat ? `${s.kvFormat} · ` : ''}${k(s.kvResidentTokens)} of ${k(s.contextTokens)} on the GPU`
    const cc = s.convCacheBytes !== null && s.convCacheBudgetMib !== null
      ? ` Conversation cache in RAM: ${gb(s.convCacheBytes).toFixed(1)} of ${(s.convCacheBudgetMib / 1024).toFixed(0)} GB.`
      : ''
    kvText.title = `The KV of the first ${k(s.kvResidentTokens)} context tokens stays on the GPU; the rest is kept in RAM.${cc}`
    $('#kvFill').style.width = `${Math.max(1, Math.min(100, Math.round((s.kvResidentTokens / s.contextTokens) * 100)))}%`
  } else {
    $('#kvText').textContent = 'not reported'
    $('#kvFill').style.width = '0%'
  }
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
  // owner 2026-12-17: no Settings > AI · Optimize link in this panel any
  // more; Optimize lives on the engine card
  void count
  hint.style.display = 'none'
  hint.innerHTML = ''
  hint.removeAttribute('data-sig')
  return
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
