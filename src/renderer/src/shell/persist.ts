/* shell: the debounced writer of the persisted state (userData JSON). The
   snapshot comes from the workspace domain (setPersistBody at boot), so any
   domain can ask for a save without importing the workspace. */
import type { PersistedState } from '../../../shared/contracts/types'
import { api, toast } from './dom'

let persistTimer: ReturnType<typeof setTimeout> | null = null
let snapshot: () => PersistedState = () => { throw new Error('persist body not registered') }
export function setPersistBody(fn: () => PersistedState): void {
  snapshot = fn
}

/* Audit 55 zone 3 (F15): a debounced save that fails (disk full, userData
   not writable) is no longer silent: the user is told (at most once per
   SAVE_FAILURE_TOAST_MS) and the save is retried after SAVE_RETRY_MS unless
   a newer save was scheduled meanwhile. */
export const SAVE_RETRY_MS = 5000
const SAVE_FAILURE_TOAST_MS = 30000
let lastFailureToast = 0

function onSaveFailed(): void {
  const now = Date.now()
  if (now - lastFailureToast >= SAVE_FAILURE_TOAST_MS) {
    lastFailureToast = now
    try { toast('Could not save your sessions; retrying', '!') } catch { /* no DOM yet */ }
  }
  if (!persistTimer) persistTimer = setTimeout(runSave, SAVE_RETRY_MS)
}

function runSave(): void {
  persistTimer = null
  let body: PersistedState
  try {
    body = snapshot()
  } catch {
    return // nothing registered yet (boot did not finish): nothing to save
  }
  api.store.save(body).then(() => { lastFailureToast = 0 }, onSaveFailed)
}

export function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(runSave, 300)
}
/* row 03: writes the state out right now and cancels the pending debounce;
   the extract trigger flushes with it, so main reads the messages just
   written (decision (c)). */
export async function flushPersist(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  await api.store.save(snapshot())
}

/* row 55 (audit zone 4, F5): a pending debounce is written out when the
   window closes (header close, Alt+F4, reload); the renderer would otherwise
   be torn down before the 300 ms timer fires and the last change is lost.
   Registered at shell load, so it runs before the domains' own beforeunload
   handlers (the memory extract then reads the fresh state). The quit path in
   main waits for the queued store write (pendingStoreWrites). */
window.addEventListener('beforeunload', () => {
  if (persistTimer) void flushPersist().catch(() => undefined)
})
