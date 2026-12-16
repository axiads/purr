/* providers: the engine state, the request health per provider and the
   handles of the settings and setup views */
import type { ProviderInfo, ModelMeta } from '../../../../../shared/contracts/providers'
import { REQUEST_OK_STICKY_MS } from '../../../../../shared/uxFixes'
import type { SetupView } from '../../onboarding'
export const engine = {
  online: false,
  providers: [] as ProviderInfo[],
  models: [] as ModelMeta[],
  selected: null as string | null,
  selectedProvider: null as string | null,
  vramTotalGb: 32 as number | null,
  speed: 0,
  speedHistory: new Array(40).fill(0) as number[],
  running: false,
  ttftMs: 0,
  reconnecting: false,
  /** row 50 (owner addition 7): the last probe missed the selected provider
      while a request was streaming or had just succeeded on it; the state
      kept from before stands (a busy server misses the short probe) */
  probeMissed: false,
}

/** Row 50 (owner addition 7): the result of the last REAL request per
    provider (a finished stream or agent run = ok, a failed one = not ok);
    the footer pill and the probe read it. */
export const requestHealth = new Map<string, { ok: boolean; at: number }>()
/** the providers any probe has seen (label + address for the pill when the
    selected one stops answering) */
export const knownProviders = new Map<string, ProviderInfo>()

export function markRequestResult(providerId: string | null, ok: boolean): void {
  if (!providerId) return
  requestHealth.set(providerId, { ok, at: Date.now() })
}

export function recentRequestOk(providerId: string | null): boolean {
  if (!providerId) return false
  const h = requestHealth.get(providerId)
  return !!h && h.ok && Date.now() - h.at < REQUEST_OK_STICKY_MS
}

/* row 49 parts 1/2: the two handles the picker's empty state and the
   failed-send message reach for (assigned in boot): the settings view's
   handle opens Settings > Connections with the wizard open, the setup view
   opens the engine wizard. */
export let settingsViewHandle: { openConnectionsAdd: () => void; onEngineUpdate: () => void } | null = null
export function setSettingsViewHandle(v: typeof settingsViewHandle): void { settingsViewHandle = v }

export let setupViewRef: SetupView | null = null
export function setSetupViewRef(v: SetupView | null): void { setupViewRef = v }
