/* chat: row 83 - the chat states of the owner's mockup:
   - while purr starts the engine it manages (at launch, Turn on, Use), a
     banner above the messages: "Starting <engine>...", then "Loading
     <model> into memory... N%" with a bar and "You can type now; your
     message is sent when it is ready"; then a green "<model> is ready on
     <engine>. Ask anything." for a few seconds;
   - with that engine off, a card in the chat: "<engine> is off", Start
     <engine> (its progress inside the card) and "Or use a model that is
     ready now" (only models that answer now);
   - the composer hint and the model pill next to the attach button follow
     (ready / loading N% / off);
   - a message sent while the engine starts waits and goes out once the
     model answers.
   The state comes from the server controls (providers: ctlProgress). */
import { $, esc, on, toast } from '../../../shell'
import { engine, ctlProgress, startManaged, selectModel } from '../../providers'
import { ENGINE_LABELS } from '../../../setupPlan'
import { providerLogo } from '../../../providerLogos'
import type { EngineId } from '../../../../../shared/contracts/types'
import { engineStateApplies } from '../../../../../shared/engineBoot'
import { state } from '../../workspace'
import type { Session } from '../../workspace'

type View =
  | { kind: 'none' }
  | { kind: 'booting'; engine: EngineId; model: string; pct: number | null; stage: string; startedAt: number }
  | { kind: 'off'; engine: EngineId; model: string; failed: boolean }

/** the model name purr will start (managed model id -> a readable name) */
function modelName(modelId: string | null, id: EngineId): string {
  if (engine.selectedProvider === `purr:${id}` && engine.selected) return engine.selected
  if (!modelId) return ENGINE_LABELS[id]
  const base = modelId.split('/').pop() ?? modelId
  return base.replace(/\.gguf$/i, '')
}

/** The managed engine's state as the chat shows it. */
export function chatEngineView(): View {
  const p = ctlProgress()
  if (!p.engine) return { kind: 'none' }
  // only when the chat would use that engine (selected, or nothing selected)
  if (!engineStateApplies(engine.selectedProvider, p.engine)) return { kind: 'none' }
  const model = modelName(p.modelId, p.engine)
  if (p.status === 'starting' || p.status === 'loading') {
    return { kind: 'booting', engine: p.engine, model, pct: p.pct, stage: p.stage, startedAt: p.startedAt }
  }
  if (p.status === 'stopped' || p.status === 'failed') return { kind: 'off', engine: p.engine, model, failed: p.status === 'failed' }
  return { kind: 'none' }
}

function logo(id: string, px: number): string {
  const svg = providerLogo(id) ?? ''
  return svg.replace(/^<svg /, `<svg width="${px}" height="${px}" `)
}

function loadingWords(v: { engine: EngineId; model: string; pct: number | null; stage: string }): string {
  const loading = v.pct !== null || /loading|connecting|warm/i.test(v.stage)
  if (!loading) return `Starting ${ENGINE_LABELS[v.engine]}...`
  return `Loading ${v.model} into memory...${v.pct !== null ? ` ${Math.round(v.pct)}%` : ''}`
}

/* ---------------- the opening banner ---------------- */

let lastKind: View['kind'] = 'none'
let readyUntil = 0
let readyText = ''
/** the off card's Start was pressed: its progress shows in the card */
let startedFromCard = false

function renderBanner(v: View): void {
  const host = $('#chatBoot')
  if (!host) return
  if (v.kind === 'booting' && !startedFromCard) {
    const loading = v.pct !== null || /loading|connecting|warm/i.test(v.stage)
    const sub = (loading ? 'Usually under a minute. ' : 'purr starts your engine when it opens. ') + 'You can type now; your message is sent when it is ready.'
    const bar = v.pct === null ? '<span class="indet"></span>' : `<span style="width:${Math.max(0, Math.min(100, v.pct)).toFixed(1)}%;"></span>`
    const html = `<div class="chat-boot" data-role="chat-boot" data-phase="${loading ? 'loading' : 'starting'}">
      <span class="st-logo" aria-hidden="true">${logo(v.engine, 20)}</span>
      <div class="chat-boot-text"><div class="chat-boot-title" data-role="chat-boot-title">${esc(loadingWords(v))}</div><span class="st-bar sm">${bar}</span><div class="chat-boot-sub">${esc(sub)}</div></div>
    </div>`
    if (host.innerHTML !== html) host.innerHTML = html
    return
  }
  if (v.kind === 'off') readyUntil = 0
  if (Date.now() < readyUntil && readyText) {
    const html = `<div class="chat-ready" data-role="chat-ready">${esc(readyText)}</div>`
    if (host.innerHTML !== html) host.innerHTML = html
    return
  }
  if (host.innerHTML !== '') host.innerHTML = ''
}

/* ---------------- the engine-off card ---------------- */

/** The models that answer now (not the engine that is off), one per
    connection: its selected or first model. */
function readyAlternatives(off: EngineId): Array<{ providerId: string; name: string; where: string; logo: string }> {
  const out: Array<{ providerId: string; name: string; where: string; logo: string }> = []
  for (const p of engine.providers) {
    if (p.id === `purr:${off}` || p.online === false) continue
    const own = engine.models.filter((m) => m.providerId === p.id)
    if (own.length === 0) continue
    const name = own[0].name
    const preset = p.preset
    const where = preset ? `Cloud · ${p.label}` : /localhost|127\.0\.0\.1/.test(p.baseUrl) ? `This computer · ${p.label}` : p.label
    const named = ['basalt', 'strata', 'ollama', 'lmstudio', 'vllm'].find((k) => p.label.toLowerCase().replace(/\s+/g, '').includes(k))
    const logoId = preset ? (preset === 'anthropic' ? 'cloud-anthropic' : `cloud-${preset}`) : (/^purr:(\w+)/.exec(p.id)?.[1] ?? named ?? (p.kind === 'ollama' ? 'ollama' : 'other'))
    out.push({ providerId: p.id, name, where, logo: logoId })
    if (out.length >= 4) break
  }
  return out
}

/** The card the empty (or any) chat shows while the engine purr manages is
    off; null when it is not. */
export function engineOffCard(): HTMLElement | null {
  const v = chatEngineView()
  const starting = startedFromCard && v.kind === 'booting'
  if (v.kind !== 'off' && !starting) return null
  const id = v.kind === 'off' ? v.engine : (v as { engine: EngineId }).engine
  const model = v.kind === 'off' ? v.model : (v as { model: string }).model
  const label = ENGINE_LABELS[id]
  const card = document.createElement('div')
  card.className = 'chat-off'
  card.setAttribute('data-role', 'engine-off-card')
  const failed = v.kind === 'off' && v.failed
  let body: string
  if (starting && v.kind === 'booting') {
    const secs = v.startedAt ? Math.max(0, Math.round((Date.now() - v.startedAt) / 1000)) : 0
    const loading = v.pct !== null || /loading|connecting|warm/i.test(v.stage)
    const text = loading ? `Loading ${model} into memory...${v.pct !== null ? ` ${Math.round(v.pct)}%` : ''}` : `Starting the server... ${secs} s`
    const bar = v.pct === null ? '<span class="indet"></span>' : `<span style="width:${v.pct.toFixed(1)}%;"></span>`
    body = `<div style="margin-top:16px;"><span class="st-bar">${bar}</span></div><div class="st-line" style="margin-top:8px;" data-role="engine-off-progress">${esc(text)}</div>`
  } else {
    body = `<button class="st-btn big primary" type="button" data-role="engine-off-start" style="margin-top:16px;font-size:13.5px;padding:9px 18px;">${failed ? 'Try again' : `Start ${esc(label)}`}</button>`
  }
  const alts = readyAlternatives(id)
  card.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;">
      <span class="st-logo lg" aria-hidden="true">${logo(id, 22)}</span>
      <div><div class="chat-off-title" data-role="engine-off-title">${esc(failed ? `${label} did not start` : `${label} is off`)}</div><div class="chat-off-sub">Your model, ${esc(model)}, runs on ${esc(label)}. Start it to chat.</div></div>
    </div>
    ${body}
    ${alts.length ? `<div class="chat-off-alts">Or use a model that is ready now:</div>${alts.map((a, i) => `<button class="chat-alt" type="button" data-role="engine-off-alt" data-i="${i}">${logo(a.logo, 18)}<span class="chat-alt-name">${esc(a.name)}</span><span class="chat-alt-where">${esc(a.where)}</span></button>`).join('')}` : ''}`
  card.querySelector('[data-role="engine-off-start"]')?.addEventListener('click', () => {
    startedFromCard = true
    void startManaged(id)
  })
  for (const b of card.querySelectorAll<HTMLElement>('[data-role="engine-off-alt"]')) {
    b.addEventListener('click', () => {
      const a = alts[Number(b.getAttribute('data-i'))]
      if (!a) return
      selectModel(a.providerId, a.name)
      toast(`Model switched: ${a.name}`)
    })
  }
  return card
}

/* ---------------- composer hint and model pill ---------------- */

export function composerHint(): string {
  const v = chatEngineView()
  if (v.kind === 'booting') return 'Write a request... (sent when the model is ready)'
  if (v.kind === 'off') return `Start ${ENGINE_LABELS[v.engine]} or pick a model above to chat`
  return 'Write a request... (Enter sends, Shift+Enter new line)'
}

function renderComposerModel(v: View): void {
  const el = $('#composerModel')
  if (!el) return
  let text = ''
  if (v.kind === 'booting') text = `${v.model} · loading${v.pct !== null ? ` ${Math.round(v.pct)}%` : '...'}`
  else if (v.kind === 'off') text = `${v.model} · off`
  else if (engine.selected) {
    const online = engine.online && engine.providers.some((p) => p.id === engine.selectedProvider && p.online !== false)
    text = `${engine.selected} · ${online ? 'ready' : 'off'}`
  }
  if (el.textContent !== text) el.textContent = text
  el.title = text
  el.setAttribute('data-state', v.kind === 'booting' ? 'loading' : v.kind === 'off' ? 'off' : text ? (text.endsWith('ready') ? 'ready' : 'off') : 'none')
}

/* ---------------- a message sent while the engine starts ---------------- */

interface Pending { sessionId: string; text: string; upTo: number; images: string[] }
let pending: Pending | null = null
let runner: ((s: Session, text: string, upTo: number, images: string[]) => Promise<void>) | null = null

/** send() asks before saying "No model connected": while the engine purr
    manages starts, the message waits and goes out when the model answers. */
export function queueWhileBooting(s: Session, text: string, upTo: number, images: string[], run: (s: Session, text: string, upTo: number, images: string[]) => Promise<void>): boolean {
  if (chatEngineView().kind !== 'booting') return false
  pending = { sessionId: s.id, text, upTo, images }
  runner = run
  toast('Sent when the model is ready')
  return true
}

function flushPending(v: View): void {
  if (!pending || v.kind === 'booting') return
  const p = pending
  const run = runner
  pending = null
  if (v.kind === 'off' || !engine.online || !run) {
    toast('The model did not start: your message was not sent. Start the engine or pick another model, then send it again.', '!')
    return
  }
  const s = state.sessions.find((x) => x.id === p.sessionId)
  if (s) void run(s as Session, p.text, p.upTo, p.images)
}

/* ---------------- the one update ---------------- */

let renderMessagesHook: (() => void) | null = null
let updateSendHook: (() => void) | null = null
export function setEngineStateHooks(h: { renderMessages: () => void; updateSendState: () => void }): void {
  renderMessagesHook = h.renderMessages
  updateSendHook = h.updateSendState
}

let lastCardSig = ''

export function syncEngineStates(): void {
  const v = chatEngineView()
  if (lastKind === 'booting' && v.kind === 'none' && engine.online && engine.selected) {
    const p = ctlProgress()
    readyText = `${engine.selected} is ready${p.engine ? ` on ${ENGINE_LABELS[p.engine]}` : ''}. Ask anything.`
    readyUntil = Date.now() + 8000
    window.setTimeout(() => syncEngineStates(), 8100)
  }
  if (v.kind !== 'booting') startedFromCard = false
  lastKind = v.kind
  renderBanner(v)
  renderComposerModel(v)
  flushPending(v)
  // the off card in the chat follows the state (and the start's progress)
  const sig = v.kind === 'off' ? `off:${v.engine}:${v.failed}:${engine.providers.map((p) => p.id + p.online).join(',')}` : v.kind === 'booting' && startedFromCard ? `start:${Math.round(v.pct ?? -1)}:${v.stage}:${Math.floor((Date.now() - v.startedAt) / 1000)}` : 'none'
  if (sig !== lastCardSig) {
    lastCardSig = sig
    renderMessagesHook?.()
  }
  updateSendHook?.()
}

on('engine:rendered', () => syncEngineStates())
window.setInterval(() => { if (chatEngineView().kind === 'booting') syncEngineStates() }, 1000)
