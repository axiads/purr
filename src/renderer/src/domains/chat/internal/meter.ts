import { contextSafetyTokens, allocateAnswerTokens, TOKEN_ESTIMATE_DIVISOR } from '../../../../../shared/contextPolicy'
/* chat: the composer context meter (system prompt, files part, window and
   reserve, the ring) */
import { chatSystemPrompt } from '../../../../../shared/chatPrompt'
import { settings, api, $, hideTip } from '../../../shell'
import type { Session } from '../../workspace'
import { ensureMeta, cur } from '../../workspace'
import { selectedModel, engine } from '../../providers'
import { budgetContextWindow, modelKey, resolveParams } from '../../../../../shared/modelConfig'
// row 42 part 6: the ring's warn colour starts at the loop's compaction
// threshold; context.ts is a pure module (the continuity tests import it)
import { COMPACT_THRESHOLD } from '../../../../../main/domains/agent-runtime/browser'
import { buildHistoryContext, normalizeArtifactContext, formatArtifactContextBlock } from '../../../../../shared/history'
import { SUMMARY_HISTORY_PREFIX } from '../../../../../shared/summary'
import { estimateContext, countTokens, formatTokenCount } from '../../../../../shared/contextMeter'
import { ctxWindowSource, ctxRingTip, type CtxWindowSource } from '../../../../../shared/uxBatch4a'
import { CONTEXT_EXTENSIONS } from './send'
import { activeSummary, compactConversation } from './summary'
import { toHistorySource } from './agentRuns'
/* ---------------- context meter (row 23, extensions design §2.1) ---------------- */

/** The one system message of the chat path; the composer meter builds it
    (row 62: the single-shot sendReal path is gone, every message runs
    through the agent loop). */
export function systemPromptBase(): string {
  // row 52: the text lives in shared/chatPrompt.ts (the eval script and the
  // unit checks build the very same string); the artifact fence rule and the
  // shared MEMORY_PROMPT_NOTE are part of it
  return chatSystemPrompt(settings.systemPrompt)
}

/** row 23: the server-reported prompt tokens of the latest finished turn
    (OpenAI usage.prompt_tokens / Ollama prompt_eval_count, read only when the
    server reports them). While the composer draft is empty the meter shows
    this real value (source 'server'); any draft input falls back to the
    estimate of the next turn. Never persisted, never sent anywhere. */
export let serverCtx: { sessionId: string; tokens: number; contextKey: string } | null = null

let composerMeterTimer: ReturnType<typeof setTimeout> | null = null
/** row 23: the draft-input meter update, debounced 300 ms (plan §2.1). */
export function scheduleComposerMeter(): void {
  if (composerMeterTimer) clearTimeout(composerMeterTimer)
  composerMeterTimer = setTimeout(() => {
    composerMeterTimer = null
    updateComposerCtx()
  }, 300)
}

/* The meter's files part: the attached files' text, parsed once per file
   change (renderActiveFiles) and cached, so the debounced draft updates stay
   synchronous. The send path keeps parsing on its own (buildFileContext);
   this cache is an estimate input only. */
const METER_FILES_MAX_CHARS = 400_000
let filesCtxCache: { key: string; text: string } | null = null
function filesCtxKey(s: Session): string {
  return `${s.id}|${s.workFolder ?? ''}|${s.files.join('|')}`
}
function meterFilesText(s: Session): string {
  return filesCtxCache && filesCtxCache.key === filesCtxKey(s) ? filesCtxCache.text : ''
}
export async function refreshFilesCtxCache(s: Session): Promise<void> {
  const key = filesCtxKey(s)
  if (filesCtxCache?.key === key) return
  const out: string[] = []
  let total = 0
  for (const p of s.files) {
    if (total >= METER_FILES_MAX_CHARS) break
    try {
      const meta = await ensureMeta(p)
      if (!CONTEXT_EXTENSIONS.includes(meta.ext)) continue
      const doc = await api.docs.parse(p)
      const t = typeof doc.text === 'string' ? doc.text : ''
      if (!t.trim()) continue
      out.push(t)
      total += t.length
    } catch { /* unreadable file: not counted in the estimate */ }
  }
  filesCtxCache = { key, text: out.join('\n\n') }
}

/** Row 58 part 1 (a): the context window (tokens) the history caps scale
    with - the window the loop budgets with (row 56 part 8: an override
    capped at the model's maximum, else the probed length); undefined when
    unknown (the caps stay at their floors). */
export function historyWindow(): number | undefined {
  const providerId = selectedModel()?.providerId ?? 'auto-ollama'
  const cfg = (settings.modelConfigs ?? []).find((c) => c.key === modelKey(providerId, engine.selected ?? ''))
  return budgetContextWindow(cfg?.contextWindow, selectedModel()?.contextLength, selectedModel()?.contextMax)
}

/** Every send uses the agent. Show its shared safety and reply allocation. */
function meterWindowAndReserve(s: Session, protectedTokens = 0): { windowTokens: number | undefined; reserveTokens: number; source: CtxWindowSource } {
  const providerId = selectedModel()?.providerId ?? 'auto-ollama'
  const cfg = (settings.modelConfigs ?? []).find((c) => c.key === modelKey(providerId, engine.selected ?? ''))
  const resolved = resolveParams(cfg, s.reasoning, selectedModel()?.contextLength, 'agent')
  const windowTokens = budgetContextWindow(cfg?.contextWindow, selectedModel()?.contextLength, selectedModel()?.contextMax)
  const safetyTokens = contextSafetyTokens(windowTokens)
  return {
    // row 56 part 8: the same window the loop budgets with (an override capped
    // at the Ollama model's maximum)
    windowTokens,
    reserveTokens: safetyTokens + allocateAnswerTokens(windowTokens, safetyTokens, resolved.maxTokens ?? 8192, protectedTokens),
    // row 56 part 15: where the window comes from, for the ring's popover
    source: ctxWindowSource(cfg?.contextWindow, selectedModel()?.contextLength),
  }
}

/* ---------------- row 56 part 15: the ring is a button with a popover ----------------
   Hover/focus shows the app tooltip (data-tip, part 7) starting with
   'used / window (pct%)'; a click opens a small .pop portalled to body,
   upward from the ring, with the used tokens, the window and its source,
   the percent, the compaction threshold and 'Compact now' (the /compact
   slash command's compactConversation). Escape or an outside click close it. */
interface CtxInfo { used: number; window: number | undefined; source: CtxWindowSource; ratio: number | null; measured: boolean }
let lastCtx: CtxInfo | null = null
let ctxPop: HTMLElement | null = null

function closeCtxPop(): void {
  if (!ctxPop) return
  ctxPop.classList.remove('open')
  $('#composerCtx')?.setAttribute('aria-expanded', 'false')
}

function ctxPopRow(label: string, value: string, role: string): HTMLElement {
  const row = document.createElement('div')
  row.style.cssText = 'display:flex;justify-content:space-between;gap:14px;font-size:12px;padding:2px 0;'
  const l = document.createElement('span')
  l.style.color = 'var(--text-2)'
  l.textContent = label
  const v = document.createElement('span')
  v.className = 'mono'
  v.setAttribute('data-role', role)
  v.style.color = 'var(--text)'
  v.textContent = value
  row.append(l, v)
  return row
}

function openCtxPop(): void {
  const ring = $<HTMLElement>('#composerCtx')
  if (!ring) return
  updateComposerCtx()
  const info = lastCtx
  if (!ctxPop || !ctxPop.isConnected) {
    ctxPop = document.createElement('div')
    ctxPop.className = 'pop'
    ctxPop.id = 'ctxPop'
    ctxPop.setAttribute('role', 'dialog')
    ctxPop.setAttribute('aria-label', 'Context usage')
    document.body.appendChild(ctxPop)
  }
  const pop = ctxPop
  pop.textContent = ''
  const head = document.createElement('div')
  head.style.cssText = 'font-size:12px;font-weight:600;color:var(--text);margin-bottom:6px;'
  head.textContent = 'Context'
  pop.appendChild(head)
  const sourceText = info?.source === 'set' ? 'set for this model' : info?.source === 'server' ? 'server-reported' : 'fallback (not reported)'
  pop.appendChild(ctxPopRow('Used', info ? `${formatTokenCount(info.used)} tokens${info.measured ? ' (measured)' : ' (estimate)'}` : '-', 'ctx-used'))
  pop.appendChild(ctxPopRow('Context window', info?.window ? `${formatTokenCount(info.window)} tokens` : 'unknown', 'ctx-window'))
  pop.appendChild(ctxPopRow('Window source', sourceText, 'ctx-source'))
  pop.appendChild(ctxPopRow('Used', info && info.ratio !== null ? `${Math.round(info.ratio * 100)}%` : '-', 'ctx-pct'))
  pop.appendChild(ctxPopRow('Compacts at', `${Math.round(COMPACT_THRESHOLD * 100)}%`, 'ctx-threshold'))
  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;justify-content:flex-end;margin-top:8px;'
  const compact = document.createElement('button')
  compact.type = 'button'
  compact.className = 'act'
  compact.setAttribute('data-role', 'ctx-compact')
  compact.textContent = 'Compact now'
  compact.addEventListener('click', () => {
    closeCtxPop()
    void compactConversation()
  })
  actions.appendChild(compact)
  pop.appendChild(actions)
  // fixed against the viewport, above the ring, right edges aligned, kept
  // inside the window (the .pop class gives the look; position is inline)
  pop.style.position = 'fixed'
  pop.style.right = 'auto'
  pop.style.bottom = 'auto'
  pop.style.width = '260px'
  pop.style.zIndex = '60'
  pop.classList.add('open')
  const r = ring.getBoundingClientRect()
  const pb = pop.getBoundingClientRect()
  const left = Math.max(6, Math.min(window.innerWidth - pb.width - 6, r.right - pb.width))
  const top = Math.max(6, r.top - 8 - pb.height)
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(top)}px`
  ring.setAttribute('aria-expanded', 'true')
  hideTip()
}

{
  const ring = $<HTMLElement>('#composerCtx')
  ring?.addEventListener('click', (ev) => {
    ev.stopPropagation()
    if (ctxPop?.classList.contains('open')) closeCtxPop()
    else openCtxPop()
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && ctxPop?.classList.contains('open')) closeCtxPop()
  })
  document.addEventListener('mousedown', (ev) => {
    if (!ctxPop?.classList.contains('open')) return
    const t = ev.target as Node | null
    if (t && (ctxPop.contains(t) || ring?.contains(t))) return
    closeCtxPop()
  }, true)
}

/** row 42 part 6: the ring's paint - the stroke-dashoffset fill and the
    colour: --accent below the compaction threshold, --warn from it, --bad
    near the budget (there is no --err variable; checked before launch).
    The ring geometry lives in index.html (r=6, so the circumference is
    2*PI*6); the offset counts the unfilled remainder. No window known: the
    ring keeps its empty track colour. */
const RING_C = 2 * Math.PI * 6
const RING_WARN_AT = COMPACT_THRESHOLD // 0.7: the loop's compaction threshold
const RING_BAD_AT = 0.95 // "near the budget" (assumption recorded in REPORT.md)

function paintCtxRing(ratio: number | null): void {
  const fill = document.querySelector<SVGCircleElement>('#composerCtxRingFill')
  if (!fill) return
  if (ratio === null) {
    fill.style.strokeDashoffset = String(RING_C.toFixed(2))
    fill.style.stroke = 'var(--surface-3)'
    return
  }
  fill.style.strokeDashoffset = String((RING_C * (1 - ratio)).toFixed(2))
  fill.style.stroke = ratio >= RING_BAD_AT ? 'var(--bad)' : ratio >= RING_WARN_AT ? 'var(--warn)' : 'var(--accent)'
}

/** row 14 + row 23: the composer context meter: since row 42 part 6 the
    circular ring next to the send button (paintCtxRing) instead of the
    `ctx <used>` text, the hover tip listing the parts (row 56 part 14: the
    thin bar under the composer is gone). Updated on draft
    input (debounced), session switch, file attach and model change (the
    renderAll / renderActiveFiles / renderEngine callers). Window unknown:
    no ratio, an empty ring (plan §6). */
export function updateComposerCtx(): void {
  const s = cur()
  const el = $<HTMLElement>('#composerCtx')
  if (!s || !el) return
  const summary = activeSummary(s)
  const covered = summary ? summary.coveredCount : 0
  // row 29 merged (row 23 addendum): a valid session summary is counted in
  // place of the first coveredCount messages, as its own named part
  // row 58 part 1: the same history the send builds (caps scaled with the
  // window, artifact bodies as references) plus the full-source block
  const contextWindow = historyWindow()
  const hc = buildHistoryContext(s.messages.map(toHistorySource), { contextWindow, coveredCount: covered })
  const artBlock = formatArtifactContextBlock(normalizeArtifactContext(hc.artifacts, { contextWindow }))
  const hist = [...hc.history.map((m) => m.content), ...(artBlock ? [artBlock] : [])]
  const summaryBlock = summary ? `${SUMMARY_HISTORY_PREFIX}\n${summary.text}` : ''
  const history = summary ? [summaryBlock, ...hist] : hist
  const draft = $<HTMLTextAreaElement>('#composerInput').value
  const parts = { system: systemPromptBase(), history, files: meterFilesText(s), draft }
  const inputTokens = estimateContext(parts, TOKEN_ESTIMATE_DIVISOR, contextWindow, 0).totalTokens
  const { windowTokens, reserveTokens, source: windowSource } = meterWindowAndReserve(s, inputTokens)
  const est = estimateContext(
    parts,
    TOKEN_ESTIMATE_DIVISOR,
    windowTokens,
    reserveTokens,
  )
  const srv = serverCtx
  const useServer =
    srv !== null && srv.sessionId === s.id && srv.contextKey === measuredContextKey(s, history) && !draft.trim() &&
    Number.isFinite(srv.tokens) && srv.tokens >= 0
  const used = useServer && srv !== null ? srv.tokens : est.totalTokens
  // row 42 part 6: the meter is a small circular ring next to the send
  // button now, not the `ctx 9.5k` text: the fill follows used/budget, the
  // colour --accent below the compaction threshold, --warn from it, --bad
  // near the budget; the exact numbers stay in the hover title and the
  // aria-label (below), existing variables only
  const ratio = windowTokens !== undefined && windowTokens > 0
    ? Math.max(0, Math.min(1, used / windowTokens))
    : null
  paintCtxRing(ratio)
  // the hover tip names every part, the summary included (row 23 addendum)
  const summaryTokens = summary ? countTokens(summaryBlock, TOKEN_ESTIMATE_DIVISOR) : 0
  const titleParts = [
    `system ${formatTokenCount(est.systemTokens)}`,
    `history ${formatTokenCount(est.historyTokens - summaryTokens)}`,
  ]
  if (summary) titleParts.push(`summary ${formatTokenCount(summaryTokens)}`)
  titleParts.push(`files ${formatTokenCount(est.filesTokens)}`, `draft ${formatTokenCount(est.draftTokens)}`, `reserve ${formatTokenCount(est.reserveTokens)}`)
  const source = useServer ? 'measured' : 'estimate'
  const totalPart = ratio !== null
    ? `used ${formatTokenCount(used)} / ${formatTokenCount(windowTokens as number)} (${Math.round(ratio * 100)}%)`
    : `used ${formatTokenCount(used)} (window unknown)`
  // row 56 part 7: the numbers show in the app tooltip (data-tip); a native
  // title never appears on Linux/Wayland
  el.removeAttribute('title')
  // row 56 part 15: the tip leads with 'used / window (pct%)'
  el.dataset.tip = ctxRingTip(totalPart, [...titleParts, source])
  lastCtx = { used, window: windowTokens, source: windowSource, ratio, measured: useServer }
  // row 42 part 6: the exact numbers (used / window, percent, estimate or
  // measured) in the aria-label too
  el.setAttribute('aria-label', ratio !== null
    ? `Context usage: ${formatTokenCount(used)} of ${formatTokenCount(windowTokens as number)} tokens (${Math.round(ratio * 100)}%, ${source})`
    : `Context usage: ${formatTokenCount(used)} tokens (window unknown, ${source})`)
  // row 56 part 14: the row 23 thin bar under the composer is gone (it
  // duplicated the ring); the ring and its tooltip are the one meter
}
/** Measurements shown by the ring describe the last request, not a future
 * request after changing model, files, prompt settings or the session summary. */
function measuredContextKey(s: Session, preparedHistory?: string[]): string {
  const contextWindow = historyWindow()
  const summary = activeSummary(s)
  let history = preparedHistory
  if (!history) {
    const hc = buildHistoryContext(s.messages.map(toHistorySource), { contextWindow, coveredCount: summary?.coveredCount ?? 0 })
    const block = formatArtifactContextBlock(normalizeArtifactContext(hc.artifacts, { contextWindow }))
    history = [
      ...(summary ? [`${SUMMARY_HISTORY_PREFIX}\n${summary.text}`] : []),
      ...hc.history.map((message) => message.content),
      ...(block ? [block] : []),
    ]
  }
  return JSON.stringify([engine.selectedProvider, engine.selected, selectedModel()?.contextLength,
    selectedModel()?.contextMax, s.reasoning, settings.modelConfigs, settings.systemPrompt,
    settings.endpoints.map(({ id, baseUrl }) => [id, baseUrl]), s.workFolder, s.files, meterFilesText(s), history])
}

/** `session` is the run's own session: a run that ends while another session
    is on screen still keeps its measured count for when the user comes back. */
export function setServerCtx(v: { sessionId: string; tokens: number } | null, session?: Session): void {
  const s = session ?? cur()
  serverCtx = v && s?.id === v.sessionId ? { ...v, contextKey: measuredContextKey(s) } : null
}
