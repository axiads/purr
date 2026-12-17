/* Refactor C2: the store:*, app:version and settings:* channels, moved verbatim
   from src/main/index.ts. Channel names and payloads unchanged. */
import { app, ipcMain } from 'electron'
import type { PersistedState } from '../../../../shared/contracts/types'
import { redactSettings, type Settings } from '../../../../shared/settings'
import { getSettings, loadState, saveState, setSettings } from './store'

/* ---------------- IPC: persistență ---------------- */

export function regStore(): void {
  // row 57 part 5b: the state the renderer reads carries no API key (its
  // settings are redacted: hasKey instead of apiKey)
  // row 59 part 2: nor main's approval record (main-owned, never sent)
  ipcMain.handle('store:get', async (): Promise<PersistedState | null> => {
    const st = await loadState()
    if (!st) return st
    const { approvals: _approvals, ...rest } = st
    return rest.settings ? { ...rest, settings: redactSettings(rest.settings) } : rest
  })
  // row 42 part 9: the sidebar's version label is filled from here at boot
  ipcMain.handle('app:version', (): string => app.getVersion())
  // row 85 (F14): the one channel that took any payload; a state without a
  // sessions array would be written as-is and the next read would take the
  // file for corrupt (every session lost)
  ipcMain.handle('store:save', async (_ev, state: unknown) => {
    if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray((state as PersistedState).sessions)) {
      throw new Error('Invalid store:save payload: expected a state object with a sessions array')
    }
    return saveState(state as PersistedState)
  })
}

/* ---------------- IPC: setari (M5) ---------------- */

export function regSettings(): void {
  // validation and persistence live in store.ts: an IPC payload with wrong
  // values falls back to the defaults instead of poisoning the file
  // row 57 part 5b: API keys live only in main. Both answers are redacted
  // (hasKey instead of apiKey); settings:set merges a new key sent once,
  // keeps the stored ones and removes one on clearKey (store.ts)
  ipcMain.handle('settings:get', (): Settings => redactSettings(getSettings()))
  ipcMain.handle('settings:set', async (_ev, s: Settings): Promise<Settings> => redactSettings(await setSettings(s)))
}
