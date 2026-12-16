/**
 * Row 69 (relaunch, parts 1-4): what purr does at launch, after the boot
 * provider probe answered. Before, the first-run wizard opened whenever no
 * provider was online and Skip had not been pressed, so a setup finished
 * with Strata came back as the wizard after a restart (the engine purr
 * started is stopped when purr quits). Now:
 * - a purr-managed engine (started by the setup) that is not answering is
 *   started again, with the same visible feedback, and never the wizard;
 * - a provider online: nothing to do;
 * - a saved connection that is offline: the probe is retried a few times,
 *   then "Can't reach <name>" with Retry, never the wizard;
 * - the wizard opens only with no saved connection, no managed engine, no
 *   finished setup and Skip never pressed.
 * Pure, unit-tested in scripts/test-setup-progress.mjs; the renderer acts on
 * the result (src/renderer/src/domains/providers/internal/engineControl.ts).
 */
import type { EngineId } from './contracts/setup'

export interface ManagedEngine {
  engine: EngineId
  modelId: string | null
}

export interface BootInput {
  /** any provider answered the boot probe */
  probeOnline: boolean
  /** the provider ids that answered */
  onlineProviderIds: string[]
  /** the saved connections (Settings.endpoints) */
  endpoints: Array<{ id: string; label: string }>
  managedEngine: ManagedEngine | null
  setupCompleted: boolean
  setupDismissed: boolean
}

export type BootDecision =
  | { kind: 'none' }
  | { kind: 'wizard' }
  | { kind: 'autostart'; engine: EngineId; modelId: string | null }
  | { kind: 'remote-offline'; name: string }

export function bootDecision(i: BootInput): BootDecision {
  const m = i.managedEngine
  if (m) {
    const id = `purr:${m.engine}`
    const saved = i.endpoints.some((e) => e.id === id)
    if (saved && !i.onlineProviderIds.includes(id)) return { kind: 'autostart', engine: m.engine, modelId: m.modelId }
  }
  if (i.probeOnline) return { kind: 'none' }
  if (i.endpoints.length > 0) return { kind: 'remote-offline', name: i.endpoints[0].label || i.endpoints[0].id }
  if (m || i.setupCompleted || i.setupDismissed) return { kind: 'none' }
  return { kind: 'wizard' }
}

/** the probe is retried after these pauses before a saved connection counts as offline */
export const REMOTE_RETRY_DELAYS_MS = [1000, 2000, 4000]

export type EngineCtlStatus = 'running' | 'starting' | 'loading' | 'stopped' | 'failed' | 'unreachable'

/** The pill's plain words for a managed engine's state. */
export function statusWords(s: EngineCtlStatus): string {
  switch (s) {
    case 'running': return 'Running'
    case 'starting': return 'Starting…'
    case 'loading': return 'Loading model…'
    case 'stopped': return 'Stopped'
    case 'failed': return 'Failed'
    case 'unreachable': return 'Offline'
  }
}

/** A start task's stage (setup:progress `stage`) -> the state it means. */
export function statusFromStage(stage: string | undefined, current: EngineCtlStatus): EngineCtlStatus {
  if (!stage) return current
  if (/^Loading the model/i.test(stage)) return 'loading'
  if (/^Connecting purr/i.test(stage)) return 'loading'
  return current === 'loading' ? 'loading' : 'starting'
}
