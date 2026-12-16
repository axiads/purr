/* Row 55 (audit zone 4, F2 + F3): the run lifecycle rules shared by main
   and the renderer. Pure: no electron, no DOM. */

/** True for the event that ends an agent run: `done`, or an `error` with
    `fatal: true` (a non-fatal error is an observation, the run goes on). */
export function isTerminalAgentEvent(ev: { kind: string; fatal?: unknown } | null | undefined): boolean {
  if (!ev) return false
  return ev.kind === 'done' || (ev.kind === 'error' && ev.fatal === true)
}

/** The run ids of `runs` that belong to `sessionId` (the runs a session
    deletion must stop). */
export function runIdsOfSession(runs: Iterable<[string, { sessionId: string }]>, sessionId: string): string[] {
  const out: string[] = []
  for (const [runId, run] of runs) if (run.sessionId === sessionId) out.push(runId)
  return out
}
