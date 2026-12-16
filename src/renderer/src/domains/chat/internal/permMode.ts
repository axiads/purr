/* chat: the composer's permission mode dropdown (Ask / Auto-accept edits /
   Bypass) */
import type { PermMode } from '../../../../../shared/contracts/agent'
import { PERM_MODE_LABELS, permModeToast } from '../../../../../shared/settings'
import { settings, setSettings, api, emit, toast, $ } from '../../../shell'
import { createDropdown } from '../../../dropdown'
/* row 48 part 1: the mode selector is GONE entirely (mode dropdown, Auto
   detector, mode-specific prompts, mode-hints, the 'Switch to Code mode'
   button): every run gets the union of all tools, the model chooses, and
   the permission mode (the dropdown below) is the only gate. Old sessions
   persisted with a mode field load fine - the field is ignored. */

/* ---------------- permission mode (row 42 part 3, row 58 part 2) ---------------- */

// The composer dropdown is the row 34 component (createDropdown): Ask /
// Auto-accept edits / Bypass. Row 58 part 2 (owner 2026-12-16, replaces row
// 42's per-session mode and its 'Bypass is never a default' rule): the mode
// is GLOBAL and remembered - settings.permMode, saved in main through the
// settings:set IPC, applies to every session, existing and new, until it is
// changed here or in Settings > Agent. Bypass stays in --warn with the word
// Bypass so it is never on by mistake.
const PERM_OPTIONS: { value: PermMode; label: string }[] = [
  { value: 'ask', label: PERM_MODE_LABELS.ask },
  { value: 'auto-accept', label: PERM_MODE_LABELS['auto-accept'] },
  { value: 'bypass', label: PERM_MODE_LABELS.bypass },
]

/** The effective permission mode: the global setting (a session's old
    permMode field is never read). */
function globalPermMode(): PermMode {
  const v = settings.permMode
  return v === 'ask' || v === 'auto-accept' || v === 'bypass' ? v : 'ask'
}

let permSaving: Promise<void> = Promise.resolve()

const permDD = createDropdown({
  id: 'permMode',
  ariaLabel: 'Permission mode',
  options: PERM_OPTIONS.map((o) => ({ value: o.value, label: o.label })),
  value: 'ask',
  onChange: (v) => {
    if (v !== 'ask' && v !== 'auto-accept' && v !== 'bypass') return
    if (v === globalPermMode()) return
    // the pill follows at once; main is the source of truth and its answer
    // replaces the renderer copy (writes queue, the last choice wins)
    setSettings({ ...settings, permMode: v, confirmDestructive: v === 'ask' })
    syncPermUI()
    permSaving = permSaving.then(async () => {
      try {
        const saved = await api.settings.set({ ...settings, permMode: v, confirmDestructive: v === 'ask' })
        setSettings(saved)
        emit('settings:changed', { settings: saved })
        toast(permModeToast(v))
      } catch (e) {
        toast(`Could not save the permission mode: ${e instanceof Error ? e.message : String(e)}`, '!')
      }
      syncPermUI()
    })
  },
})

/** Follows the global setting: the dropdown value AND the data-perm
    attribute the --warn Bypass colour keys on (index.html). Called on every
    session switch too, so it is the same everywhere. */
export function syncPermUI(): void {
  const mode = globalPermMode()
  if (permDD.value !== mode) permDD.value = mode
  permDD.dataset.perm = mode
}

// row 56 part 3: a small shield before the mode name (the fine composer
// control style of index.html); the .dd-ico span stays visible when the
// narrow composer hides the label
const permBtn = permDD.querySelector('.dd-btn')
if (permBtn) {
  const ico = document.createElement('span')
  ico.className = 'dd-ico'
  ico.setAttribute('aria-hidden', 'true')
  ico.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l7 3v5.5c0 4.3-2.9 8.1-7 9.5-4.1-1.4-7-5.2-7-9.5V6z"/></svg>'
  permBtn.prepend(ico)
}

$('#permDDSlot')?.appendChild(permDD)
