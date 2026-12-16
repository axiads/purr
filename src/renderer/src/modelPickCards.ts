/* Row 75: the recommended pick cards of a cloud connection, shared by the
   footer model picker and the connection wizard's last step. The cards come
   first (name, badge, one line, context window and price where known), then
   'All models' (the live list, with a search box above MODEL_SEARCH_MIN
   entries). Existing classes only (.m-item/.m-top/.m-name/.m-check/.m-meta/
   .m-badge/.m-vram, .empty-hint, .set-input), so both themes follow the
   frozen variables. A card is built only for a pick the live list of the key
   contains (livePicks): pre-listed ids never count. */
import { CHECK_SVG, esc } from './shell'
import {
  MODEL_SEARCH_MIN,
  livePicks,
  pickDetail,
  type ProviderPreset,
} from '../../shared/providerPresets'

export interface PickableModel {
  name: string
  contextLength?: number
  preListed?: boolean
  displayName?: string
  pricing?: { prompt: number; completion: number }
}

/** The ids the provider itself listed for the key (the pre-listed table's
    extra entries left out). */
export function liveIdsOf(models: readonly PickableModel[]): string[] {
  return models.filter((m) => m.preListed !== true).map((m) => m.name)
}

/** The pick cards of one connection; empty when the live list has none. */
export function buildPickCards(opts: {
  preset: ProviderPreset | undefined
  models: readonly PickableModel[]
  selected: string | null
  onPick: (name: string) => void
}): HTMLElement[] {
  const picks = livePicks(opts.preset, liveIdsOf(opts.models))
  return picks.map((pick) => {
    const live = opts.models.find((m) => m.name === pick.id && m.preListed !== true)
    const card = document.createElement('button')
    card.className = 'm-item' + (pick.id === opts.selected ? ' active' : '')
    card.setAttribute('data-role', 'pick-card')
    card.setAttribute('data-model', pick.id)
    card.setAttribute('data-badge', pick.badge)
    card.setAttribute('aria-pressed', pick.id === opts.selected ? 'true' : 'false')
    const detail = pickDetail(pick, live)
    card.innerHTML = `
      <span class="m-top"><span class="m-name">${esc(pick.id)}</span>
        <span class="m-check">${CHECK_SVG}</span></span>
      <span class="m-meta"><span class="m-badge" data-role="pick-badge">${esc(pick.badge)}</span></span>
      <span class="empty-hint" data-role="pick-line">${esc(pick.oneLine)}</span>
      ${detail ? `<span class="m-vram" data-role="pick-detail">${esc(detail)}</span>` : ''}`
    card.addEventListener('click', () => opts.onPick(pick.id))
    return card
  })
}

/** The 'All models' heading under the cards. */
export function buildAllModelsHead(): HTMLElement {
  const head = document.createElement('div')
  head.className = 'empty-hint'
  head.setAttribute('data-role', 'all-models-head')
  head.style.padding = '8px 9px 2px'
  head.textContent = 'All models'
  return head
}

/** The search box of 'All models', only above MODEL_SEARCH_MIN entries
    (null otherwise). `scope` names the list it filters (the connection id)
    so a re-render can give the focus back to the same box. */
export function buildModelSearch(opts: {
  count: number
  value: string
  scope: string
  onInput: (value: string) => void
}): HTMLInputElement | null {
  if (opts.count <= MODEL_SEARCH_MIN) return null
  const input = document.createElement('input')
  input.className = 'set-input'
  input.setAttribute('data-role', 'model-search')
  input.setAttribute('data-scope', opts.scope)
  input.setAttribute('aria-label', 'Search models')
  input.placeholder = 'Search models'
  input.value = opts.value
  input.style.cssText = 'margin:2px 0 4px 0;width:100%;'
  input.addEventListener('input', () => opts.onInput(input.value))
  return input
}

/** Gives the focus back to the search box of `scope` after a re-render,
    with the caret at the end. */
export function refocusModelSearch(root: ParentNode, scope: string | null): void {
  if (scope === null) return
  const box = [...root.querySelectorAll<HTMLInputElement>('[data-role="model-search"]')].find(
    (el) => el.getAttribute('data-scope') === scope,
  )
  if (!box) return
  box.focus()
  const end = box.value.length
  box.setSelectionRange(end, end)
}
