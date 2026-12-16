/* ============================================================
   The runs a renderer started, and what happens to them when that renderer
   goes away (moved from src/main/index.ts; review row 48 F6).

   A renderer that reloads (View > Reload, Ctrl+R) or dies loses every runId
   it started, so nothing can ever answer their pending confirms; main stops
   those runs as the Stop button does, so no orphan run keeps
   isSessionRunActive true or waits forever on a confirm.

   Audit 55 zone 3 (F5, row 54 'V48b part 4'): such a run is DETACHED from
   its renderer before it is stopped. On a reload the frame's current
   document is still the OUTGOING page until the navigation commits; the
   stop's 'done' ('Stopped by user.') used to reach that dying page, which
   applied it and flushed the state, so the new page read a run that looked
   stopped by the user instead of one interrupted by the restart (no Retry).
   A detached run's events are no longer delivered to any page: the reloaded
   page marks the run interrupted from the persisted state, as designed.

   Pure module (no electron import): the WebContents is reduced to the
   events used here, so scripts/test-audit-zone3.mjs drives it with a fake.
   ============================================================ */

export interface SenderLike {
  readonly id: number
  on(event: 'did-start-navigation', fn: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown
  on(event: 'render-process-gone', fn: () => void): unknown
  once(event: 'destroyed', fn: () => void): unknown
}

/** One run's delivery route; detached once its renderer is gone or reloading. */
export interface RunRoute {
  detached: boolean
}

export class SenderRuns {
  private readonly bySender = new Map<number, Map<string, RunRoute>>()
  private readonly stop: (runId: string) => void

  constructor(stop: (runId: string) => void) {
    this.stop = stop
  }

  /** Registers a run of `wc`; the returned route is checked before each event is sent. */
  track(wc: SenderLike, runId: string, route: RunRoute): void {
    let runs = this.bySender.get(wc.id)
    if (!runs) {
      runs = new Map()
      this.bySender.set(wc.id, runs)
      const wcId = wc.id
      const stopAll = (): void => this.stopAll(wcId)
      wc.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) stopAll()
      })
      wc.on('render-process-gone', stopAll)
      wc.once('destroyed', () => {
        stopAll()
        this.bySender.delete(wcId)
      })
    }
    runs.set(runId, route)
  }

  /** Audit 55 zone 4 (F3): a run that ended leaves the map (tracking it only
      served to stop it when its renderer goes away). Safe while stopAll
      iterates: a stop that ends the run synchronously deletes its own entry. */
  untrack(wcId: number, runId: string): void {
    this.bySender.get(wcId)?.delete(runId)
  }

  /** Runs still tracked for one renderer (tests and diagnostics). */
  trackedCount(wcId: number): number {
    return this.bySender.get(wcId)?.size ?? 0
  }

  /** Detaches, then stops, every run of one renderer. */
  stopAll(wcId: number): void {
    const runs = this.bySender.get(wcId)
    if (!runs) return
    for (const [id, route] of runs) {
      route.detached = true
      this.stop(id)
    }
    runs.clear()
  }
}
