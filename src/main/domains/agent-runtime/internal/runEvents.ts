/* Local, network-free counters of a run's reliability events. The loop
   records them on the run's ChatStats so the terminal done event carries
   them; nothing leaves the machine. Pure: only the shared contract type. */
import type { RunEvents } from '../../../../shared/contracts/providers'

export type RunEventKind = keyof RunEvents

export function createRunEvents(): RunEvents {
  return { repairRetries: 0, cutRetries: 0, cuts: 0, verificationNudges: 0, compactions: 0, guardRefusals: 0 }
}

export function recordRunEvent(events: RunEvents, kind: RunEventKind, amount = 1): void {
  events[kind] += amount
}

export function ensureRunEvents(stats: { runEvents?: RunEvents }): RunEvents {
  if (!stats.runEvents) stats.runEvents = createRunEvents()
  return stats.runEvents
}
