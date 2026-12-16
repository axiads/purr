/* providers: the footer popovers (telemetry, model picker, reasoning menu)
   and their close rules */
import { $ } from '../../../shell'
import { renderModelList } from './picker'
import { refreshServerInfo } from './serverInfo'
import { portalFloat } from '../../../dropdown'
/* ---------------- telemetry popover ---------------- */

export const pop = $('#telemetryPop')
export const modelPop = $('#modelPop')
export const reasonMenu = $('#reasonMenu')
export function setPop(open: boolean): void {
  pop.classList.toggle('open', open)
  $('#btnTelemetry').setAttribute('aria-expanded', String(open))
}
/* Row 56 part 4: the model picker and the reasoning menu of the sidebar
   footer float in the row 44 portal layer while open (aside.left clips
   with overflow:hidden, so the reasoning menu used to open UNDER the chat
   pane): above every pane, opening upward, kept inside the window. The
   restore functions put them back in the footer on close. */
let unportalModel: (() => void) | null = null
let unportalReason: (() => void) | null = null

export function setModelPop(open: boolean): void {
  const wasOpen = modelPop.classList.contains('open')
  modelPop.classList.toggle('open', open)
  $('#modelPill').setAttribute('aria-expanded', String(open))
  if (open) {
    renderModelList()
    if (!wasOpen || !unportalModel) {
      unportalModel?.()
      // the picker keeps the width it had inside the sidebar (12px insets)
      const side = (modelPop.closest('aside') ?? $('#modelPill').parentElement ?? document.body).getBoundingClientRect()
      unportalModel = portalFloat(modelPop, $('#modelPill'), { width: Math.max(220, side.width - 24), left: side.left + 12 })
    }
  } else if (unportalModel) {
    unportalModel()
    unportalModel = null
  }
}
export function setReasonMenu(open: boolean): void {
  const wasOpen = reasonMenu.classList.contains('open')
  reasonMenu.classList.toggle('open', open)
  $('#btnReason').setAttribute('aria-expanded', String(open))
  if (open) {
    if (!wasOpen || !unportalReason) {
      unportalReason?.()
      unportalReason = portalFloat(reasonMenu, $('#btnReason'))
    }
  } else if (unportalReason) {
    unportalReason()
    unportalReason = null
  }
}
$('#modelPill').addEventListener('click', (ev) => {
  ev.stopPropagation()
  const open = !modelPop.classList.contains('open')
  setPop(false); setReasonMenu(false); setModelPop(open)
})
$('#btnTelemetry').addEventListener('click', (ev) => {
  ev.stopPropagation()
  const open = !pop.classList.contains('open')
  setPop(open); setModelPop(false); setReasonMenu(false)
  // row 49 part 7: a remote connection's server fields load with the pop
  if (open) void refreshServerInfo()
})
$('#btnPopClose').addEventListener('click', (ev) => { ev.stopPropagation(); setPop(false) })
$('#btnModelPopClose').addEventListener('click', (ev) => { ev.stopPropagation(); setModelPop(false) })
document.addEventListener('click', (ev) => {
  const target = ev.target as Node
  if (pop.classList.contains('open') && !pop.contains(target)) setPop(false)
  if (modelPop.classList.contains('open') && !modelPop.contains(target)) setModelPop(false)
  if (reasonMenu.classList.contains('open') && !reasonMenu.contains(target)) setReasonMenu(false)
})
