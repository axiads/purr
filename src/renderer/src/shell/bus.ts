/* shell: the small typed UI event bus. Domains publish what happened here
   and the domains (or the composition root) that react subscribe; no domain
   imports another domain's internals to tell it something changed. Delivery
   is synchronous, in subscription order, so the original call order holds. */

export interface UiEvents {
  /** the theme toggled (the data-theme attribute is already updated) */
  'theme:changed': { light: boolean }
  /** the window resized: before the shell re-measures the editor/chat split */
  'layout:resize-start': undefined
  /** the window resized: after the split re-measure, before the drag handle moves */
  'layout:resized': undefined
  /** the probe flipped the engine's online state */
  'engine:online-changed': { online: boolean }
  /** the footer (engine pill, picker, telemetry) re-rendered */
  'engine:rendered': undefined
  /** the shown session is about to change: a switch to another session, or
      the project view replacing the chat */
  'session:leaving': { reason: 'switch' | 'project-view' }
  /** a session was removed from the list */
  'session:deleted': { id: string }
  /** row 58 part 2: the settings changed outside the settings view (the
      composer's permission pill); the open view follows */
  'settings:changed': { settings: import('../../../shared/settings').Settings }
}

type Handler<K extends keyof UiEvents> = (payload: UiEvents[K]) => void
const handlers: { [K in keyof UiEvents]?: Handler<K>[] } = {}

export function on<K extends keyof UiEvents>(event: K, fn: Handler<K>): () => void {
  const list = (handlers[event] ??= []) as Handler<K>[]
  list.push(fn)
  return () => {
    const i = list.indexOf(fn)
    if (i >= 0) list.splice(i, 1)
  }
}

export function emit<K extends keyof UiEvents>(event: K, payload: UiEvents[K]): void {
  for (const fn of [...((handlers[event] ?? []) as Handler<K>[])]) fn(payload)
}
