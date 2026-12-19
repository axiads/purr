/* ============================================================
   Row 56 (ux-batch-4), track A: the pure rules behind parts 2, 6
   and 7. No DOM, no Electron: scripts/test-ux-batch4-a.mjs loads
   this module directly (Node type stripping).
   ============================================================ */
import { formatTokSpeed } from './speedText'

/** One figure of the run card header ('12 tok/s', '340 tok', '5.2 GB'). */
export interface RunMetaStat {
  role: 'speed' | 'tokens' | 'vram'
  value: string
  unit: string
}

/** Part 2: the run card header figures. tok/s and tokens always; the
    memory figure only for a local engine on this machine (a loopback
    connection, the row 49 telemetry rule): a remote connection (Basalt,
    a cloud provider) never shows a local VRAM number such as '0.0 GB'. */
export function runMetaStats(i: { speed: number; tokens: number; vramGb: number | null }): RunMetaStat[] {
  const out: RunMetaStat[] = [
    { role: 'speed', value: formatTokSpeed(Number.isFinite(i.speed) ? i.speed : 0), unit: 'tok/s' },
    { role: 'tokens', value: String(Number.isFinite(i.tokens) ? i.tokens : 0), unit: 'tok' },
  ]
  if (i.vramGb !== null && Number.isFinite(i.vramGb)) out.push({ role: 'vram', value: i.vramGb.toFixed(1), unit: 'GB' })
  return out
}

/** Part 6: side by side the chat is the LEFT column (sidebar | chat |
    editor | Explorer); the flex order of the three children of <main>.
    Stacked (narrow window) and chat-only keep the document order. */
export function splitOrder(sideBySide: boolean): { chat: string; divider: string; editor: string } {
  return sideBySide ? { chat: '1', divider: '2', editor: '3' } : { chat: '', divider: '', editor: '' }
}

/** Part 6: the chat dock width a divider drag asks for, with the chat on
    the left: the distance from main's left edge to the pointer, minus half
    the divider so the divider stays under the pointer. */
export function dockWidthFromPointer(clientX: number, mainLeft: number, dividerPx: number): number {
  return Math.round(clientX - mainLeft - dividerPx / 2)
}

/** Part 7: the tooltip's timing - after a short hover, at once on focus. */
export const TIP_HOVER_DELAY_MS = 250
/** Part 7: the gap between the target and the tooltip, and the margin kept
    from the window edges. */
export const TIP_GAP_PX = 6
export const TIP_EDGE_PX = 6

/** Part 7: where the tooltip goes - above the target, centred on it,
    shifted so it stays inside the window; below the target when there is no
    room above. All values in CSS pixels of the viewport. */
export function placeTip(
  target: { left: number; top: number; width: number; height: number },
  tip: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number; above: boolean } {
  const maxLeft = Math.max(TIP_EDGE_PX, view.width - tip.width - TIP_EDGE_PX)
  const left = Math.min(maxLeft, Math.max(TIP_EDGE_PX, target.left + target.width / 2 - tip.width / 2))
  const aboveTop = target.top - TIP_GAP_PX - tip.height
  const above = aboveTop >= TIP_EDGE_PX
  let top = above ? aboveTop : target.top + target.height + TIP_GAP_PX
  top = Math.min(Math.max(TIP_EDGE_PX, top), Math.max(TIP_EDGE_PX, view.height - tip.height - TIP_EDGE_PX))
  return { left: Math.round(left), top: Math.round(top), above }
}

/** Part 15: where the composer ring's context window comes from - a value
    set for the model (Settings), the one the server reported, or none (the
    loop then uses its fallback budget). */
export type CtxWindowSource = 'set' | 'server' | 'fallback'
export function ctxWindowSource(configured: number | undefined, reported: number | undefined): CtxWindowSource {
  if (typeof configured === 'number' && configured > 0) return 'set'
  if (typeof reported === 'number' && reported > 0) return 'server'
  return 'fallback'
}

/** Part 15: the ring's tooltip text - 'used X / Y (p%)' first, then the
    parts and the estimate/measured source. */
export function ctxRingTip(totalPart: string, rest: string[]): string {
  return [totalPart, ...rest].join(' \u00b7 ')
}
