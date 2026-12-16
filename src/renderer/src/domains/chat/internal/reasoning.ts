/* chat: the reasoning controls (the footer brain menu, thinking support of
   the selected model) */
import { $, esc, $$, schedulePersist } from '../../../shell'
import { reasonMenu, setPop, setModelPop, setReasonMenu, selectedModel, engine } from '../../providers'
import type { ReasoningLevel } from '../../../../../shared/modelConfig'
import { cur } from '../../workspace'
import { isReasoningLevel } from '../../../../../shared/modelConfig'
import { ANTHROPIC_ALWAYS_THINKS_NOTE } from '../../../../../shared/providerPresets'
import { updateComposerCtx } from './meter'
$('#btnReason').addEventListener('click', (ev) => {
  ev.stopPropagation()
  const open = !reasonMenu.classList.contains('open')
  setPop(false); setModelPop(false); setReasonMenu(open)
})
/* ---------------- reasoning controls (row 14) ---------------- */

// plan §2: the dropdown sets the level directly. Row 45 part 8 removed the
// toggle button and moved the dropdown to the sidebar footer (one control:
// the brain icon + the level; Off = thinking off).
const REASON_ITEMS: { level: ReasoningLevel | null; label: string; desc: string }[] = [
  { level: null, label: 'Auto', desc: 'Server default' },
  { level: 'off', label: 'Off', desc: 'No reasoning output' },
  { level: 'low', label: 'Low', desc: 'Short reasoning' },
  { level: 'medium', label: 'Medium', desc: 'Balanced reasoning' },
  { level: 'high', label: 'High', desc: 'Deep reasoning' },
]

export function renderReasonMenu(): void {
  reasonMenu.innerHTML = ''
  REASON_ITEMS.forEach((it) => {
    const b = document.createElement('button')
    b.className = 'mm-item'
    b.dataset.reason = it.level ?? 'auto'
    b.setAttribute('role', 'menuitem')
    b.innerHTML = `<span><span class="mm-t">${esc(it.label)}</span><span class="mm-d">${esc(it.desc)}</span></span>`
    b.addEventListener('click', () => { setReasoning(it.level); setReasonMenu(false) })
    reasonMenu.appendChild(b)
  })
}

/** True for an Ollama model whose thinking.values is exactly [false] (row 13
 *  clarification (a): such a model gets no think field at any level, so the
 *  controls are disabled with the row's title). */
function thinkingUnsupported(): boolean {
  const values = selectedModel()?.thinking?.values
  return Array.isArray(values) && values.length === 1 && values[0] === false
}

/** Row 51 part 3: the selected model is an Anthropic preset model whose
 *  thinking can not be turned off (its types carry neither 'disabled' nor
 *  'between_tools'): the picker says 'this model always thinks'. */
function anthropicAlwaysThinks(): boolean {
  const m = selectedModel()
  if (!m) return false
  const prov = engine.providers.find((p) => p.id === m.providerId)
  if (prov?.preset !== 'anthropic') return false
  const values = m.thinking?.values
  if (!Array.isArray(values) || values.length === 0) return false
  // only an adaptive model thinks without a thinking field (review 1 R4)
  return values.includes('adaptive') && !values.includes('disabled') && !values.includes('between_tools')
}

export function syncThinkUI(): void {
  const s = cur()
  if (!s) return
  const level = isReasoningLevel(s.reasoning) ? s.reasoning : null
  const unsupported = thinkingUnsupported()
  // row 45 part 8: the toggle button is gone; the sidebar-footer dropdown
  // is the one control (brain icon + level)
  const rbtn = $<HTMLButtonElement>('#btnReason')
  if (!rbtn) return
  rbtn.disabled = unsupported
  // row 51 part 3: the always-thinks note of an Anthropic model
  rbtn.title = unsupported
    ? 'This model does not support thinking'
    : anthropicAlwaysThinks()
      ? ANTHROPIC_ALWAYS_THINKS_NOTE
      : 'Reasoning level'
  rbtn.setAttribute('data-always-thinks', String(!unsupported && anthropicAlwaysThinks()))
  if (unsupported) setReasonMenu(false)
  $('#reasonBtnLabel').textContent = level === null ? 'Auto' : level.charAt(0).toUpperCase() + level.slice(1)
  $$('#reasonMenu .mm-item').forEach((el) => el.classList.toggle('active', (el as HTMLElement).dataset.reason === (level ?? 'auto')))
  updateComposerCtx()
}

export function setReasoning(level: ReasoningLevel | null): void {
  const s = cur()
  if (!s) return
  s.reasoning = level
  syncThinkUI()
  schedulePersist()
}
