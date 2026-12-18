/* chat: the composer textarea, Send / Stop and the send button state */
import { $, api, toast } from '../../../shell'
import { hasManualCompaction, stopManualCompaction } from './summary'
import { engine } from '../../providers'
import { activeAgentRun, hasPendingAgentStart, stopPendingAgentStart } from './agentRuns'
import { scheduleComposerMeter } from './meter'
import { slashIdx, updateSlashMenu, slashMenuOpen, slashItems, pickSlash, closeSlashMenu, setSlashIdx } from './slash'
import { send } from './send'
import { composerHint, setEngineStateHooks, syncEngineStates } from './engineStates'
import { renderMessages } from './messages'
/* ---------------- sending a message ---------------- */

export function updateSendState(): void {
  const input = $<HTMLTextAreaElement>('#composerInput')
  const btn = $<HTMLButtonElement>('#btnSend')
  // row 48 part 10: while an agent run is active the send button becomes
  // 'Steer' (the placeholder too) and Enter delivers the text as a note;
  // with no run it sends normally. The stop button shows while a run runs.
  const steer = activeAgentRun() !== null
  btn.disabled = !input.value.trim() || (engine.running && !steer)
  btn.title = steer ? 'Steer' : 'Send message'
  btn.setAttribute('aria-label', steer ? 'Steer the running task' : 'Send message')
  // row 83: the hint follows the engine (sent when ready / start it / ready)
  input.placeholder = steer ? 'Add a note for the running task...' : composerHint()
  const stopBtn = $('#btnStopRun')
  if (stopBtn) stopBtn.style.display = steer || hasPendingAgentStart() || hasManualCompaction() ? 'inline-flex' : 'none'
  // row 80: the steer hint and the calm accent frame while a run is active
  const hint = $('#steerHint')
  if (hint) hint.style.display = steer ? '' : 'none'
  const frame = input.closest('.composer') as HTMLElement | null
  if (frame) {
    if (steer) frame.dataset.steer = '1'
    else delete frame.dataset.steer
  }
}

/** Row 80: stops the current session's active run (the composer's Stop
    button and Esc); main aborts the model stream and the running tool. */
export function stopActiveRun(): boolean {
  if (stopPendingAgentStart() || stopManualCompaction()) { toast('Stopping the run...'); return true }
  const steerTo = activeAgentRun()
  if (!steerTo) return false
  if (steerTo.msg.agentRunId) void api.agent.stop(steerTo.msg.agentRunId)
  toast('Stopping the run...')
  return true
}
// row 45 part 8: the Compact button is gone from the composer; /compact
// (part 9) runs the same compactConversation()
// row 83: the chat states (engineStates.ts) re-render through these
setEngineStateHooks({ renderMessages, updateSendState })
queueMicrotask(() => syncEngineStates())
export const composerInput = $<HTMLTextAreaElement>('#composerInput')
composerInput.addEventListener('input', () => {
  updateSendState()
  composerInput.style.height = 'auto'
  composerInput.style.height = Math.min(composerInput.scrollHeight, 160) + 'px'
  // row 23: the meter follows the draft, debounced 300 ms
  scheduleComposerMeter()
  // row 45 part 9: the slash suggestion menu follows the draft
  setSlashIdx(0)
  updateSlashMenu()
})
composerInput.addEventListener('keydown', (ev) => {
  // row 45 part 9: while the slash menu is open it owns the navigation
  // keys; Enter or Tab picks, Esc closes
  if (slashMenuOpen) {
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setSlashIdx((slashIdx + 1) % Math.max(1, slashItems.length)); updateSlashMenu(); return }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); setSlashIdx((slashIdx - 1 + slashItems.length) % Math.max(1, slashItems.length)); updateSlashMenu(); return }
    if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); pickSlash(slashIdx); return }
    if (ev.key === 'Escape') { ev.preventDefault(); closeSlashMenu(); return }
  }
  // row 78: the Enter that confirms an input-method composition (Japanese,
  // Chinese on macOS) is not a send
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); void send() }
})
$('#btnSend').addEventListener('click', () => { void send() })
// row 48 part 10: the second button stops the active run instead of steering
$('#btnStopRun')?.addEventListener('click', () => { stopActiveRun() })
// row 80: Esc stops the active run - unless something else owns Esc (the
// slash menu, an open popover, menu or modal, an IME composition). Capture
// phase: it runs before the handlers that close those, so it sees them open.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || ev.defaultPrevented || ev.isComposing || slashMenuOpen) return
  if (document.querySelector('[role="dialog"].open, [role="menu"].open, .modal.open, .modal-back.open, .pop.open, .open[aria-modal="true"], dialog[open]')) return
  if (stopActiveRun()) ev.preventDefault()
}, true)
