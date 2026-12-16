/* chat: the composer slash commands menu */
import type { SlashCommand } from '../../../../../shared/slashCommands'
import { slashPrefix, filterSlash } from '../../../../../shared/slashCommands'
import { esc, toast, schedulePersist } from '../../../shell'
import { cur, state, newSession, switchSession } from '../../workspace'
import { reusableEmptySession } from '../../../../../shared/uxFixes'
import { engine, renderEngine, renderModelList } from '../../providers'
import type { ReasoningLevel } from '../../../../../shared/modelConfig'
import { composerInput, updateSendState } from './composer'
import { compactConversation } from './summary'
import { setReasoning } from './reasoning'
/* ---------------- row 45 part 9: the composer slash commands ---------------- */

// '/' at the start of the composer opens the suggestion menu (the dropdown
// component's .dd-menu look, appended to the body and positioned fixed like
// the explorer's context menu, so the composer's backdrop-filter cannot
// become its containing block - the row 44 lesson): keyboard navigable,
// filtered as typed. Enter or Tab picks; Esc closes; an unknown /word is
// sent as normal text (resolveSlash returns null, send() sends verbatim).

export let slashMenuOpen = false
export let slashItems: SlashCommand[] = []
export let slashIdx = 0
let slashEl: HTMLDivElement | null = null

function ensureSlashMenu(): HTMLDivElement {
  if (slashEl) return slashEl
  const el = document.createElement('div')
  el.className = 'dd-menu'
  el.id = 'slashMenu'
  el.setAttribute('role', 'listbox')
  el.style.cssText = 'position:fixed;bottom:auto;left:0;top:0;min-width:300px;z-index:60;max-height:240px;overflow-y:auto;'
  document.body.appendChild(el)
  slashEl = el
  return el
}

export function closeSlashMenu(): void {
  slashMenuOpen = false
  slashEl?.classList.remove('open')
}

export function updateSlashMenu(): void {
  const p = slashPrefix(composerInput.value)
  if (!p.active) { closeSlashMenu(); return }
  slashItems = filterSlash(p.token)
  if (slashItems.length === 0) { closeSlashMenu(); return }
  if (slashIdx >= slashItems.length) slashIdx = 0
  const el = ensureSlashMenu()
  el.innerHTML = ''
  slashItems.forEach((c, i) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `mm-item${i === slashIdx ? ' active' : ''}`
    b.setAttribute('role', 'option')
    b.dataset.slash = c.name
    b.innerHTML = `<span><span class="mm-t">${esc(c.hint)}</span><span class="mm-d">${esc(c.desc)}</span></span>`
    // mousedown so the pick lands before any blur; preventDefault keeps the
    // composer focused
    b.addEventListener('mousedown', (ev) => { ev.preventDefault(); pickSlash(i) })
    el.appendChild(b)
  })
  const r = composerInput.getBoundingClientRect()
  el.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - 320))}px`
  el.style.top = 'auto'
  el.style.bottom = `${Math.max(4, window.innerHeight - r.top + 6)}px`
  el.classList.add('open')
  slashMenuOpen = true
}

export function pickSlash(i: number): void {
  const c = slashItems[i]
  if (!c) return
  if (c.args) {
    // complete the command; the argument is typed next and the following
    // Enter resolves it through send()'s interception
    composerInput.value = `${c.name} `
    closeSlashMenu()
    updateSendState()
    composerInput.focus()
    return
  }
  closeSlashMenu()
  composerInput.value = ''
  composerInput.style.height = 'auto'
  updateSendState()
  runSlashCommand(c.name.slice(1), '')
}

/** Runs a resolved slash command. None of them sends a message: /compact
    is the removed button's action, /clear starts a new empty session in
    the same project, /mode /model /think set the session's controls. */
export function runSlashCommand(command: string, arg: string): void {
  const s = cur()
  if (!s) return
  switch (command) {
    case 'compact':
      void compactConversation()
      return
    case 'clear': {
      // a new EMPTY session in the same project (row 45 part 9): the mode,
      // the project and the work folder carry over, the messages do not
      // row 50 (owner addition 3): an empty session of the project is reused
      const pid = typeof s.projectId === 'string' && s.projectId ? s.projectId : null
      const ns = reusableEmptySession(state.sessions, pid, null) ?? newSession({ title: 'New session', projectId: s.projectId, workFolder: s.workFolder })
      switchSession(ns.id)
      toast('New empty session')
      return
    }
    case 'model': {
      const name = arg.toLowerCase()
      const m = engine.models.find((x) => x.name.toLowerCase() === name)
      if (!name || !m) { toast(arg ? `Unknown model: ${arg}` : 'Usage: /model <name>', '!'); return }
      engine.selected = m.name
      engine.selectedProvider = m.providerId
      engine.ttftMs = 0
      renderEngine()
      renderModelList()
      toast(`Model switched: ${m.name}`)
      schedulePersist()
      return
    }
    case 'think': {
      const a = arg.toLowerCase()
      if (a === 'off') setReasoning('off')
      else if (a === 'low' || a === 'medium' || a === 'high') setReasoning(a as ReasoningLevel)
      else if (a === 'auto') setReasoning(null)
      else { toast(arg ? `Unknown reasoning level: ${arg}` : 'Usage: /think <off|low|medium|high|auto>', '!'); return }
      toast(`Reasoning: ${a}`)
      return
    }
    default:
      break
  }
}

// a click anywhere else closes the menu (the composer itself does not)
document.addEventListener('click', (ev) => {
  if (!slashMenuOpen || !slashEl) return
  if (slashEl.contains(ev.target as HTMLElement)) return
  if (ev.target === composerInput) return
  closeSlashMenu()
})
export function setSlashIdx(v: number): void { slashIdx = v }
