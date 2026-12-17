/* ============================================================
   The quit sequence (rows 19, 26, 48, 55; row 79 O13 adds Windows
   session end). Pure: the app pieces come in as QuitDeps, so the unit
   tests drive it with fakes; index.ts wires it to app/BrowserWindow.

   One sequence, two bounded holds, each taken once:

   1. before-quit (cap shutdownCapMs, 8 s). The background processes die
      with purr (row 48 part 6, whole process group / tree). The engines
      purr started are stopped unless "Keep engines running after purr
      quits" is on (row 19, decision 1.5): SIGTERM, a grace, SIGKILL of
      the survivors (audit 55 zone 4, F6). The MCP servers get the spec
      shutdown when any is live (row 26 / review 26 F3). The store and
      memory writes already queued are awaited too (audit 55 zone 3 F12,
      zone 4 F5).
   2. will-quit (cap writesCapMs, 2 s). The windows are closed by now, so
      the renderer's beforeunload flush of a pending debounced save
      (shell/persist.ts) has been sent; the quit waits until the queued
      purr-data.json and memory.json writes land, and then the writes
      queued while it waited (settledWrites), before app.exit() ends the
      process. With nothing queued it lasts one turn.

   Row 79 (O13): Windows shutdown, restart and log off. Electron 45
   (docs/api/app.md) says of before-quit and will-quit: "On Windows, this
   event will not be emitted if the app is closed due to a
   shutdown/restart of the system or a user logout." The window's
   'session-end' event (docs/api/base-window.md, Windows) is "Emitted
   when a session is about to end due to a shutdown, machine restart, or
   user log-off. Once this event fires, there is no way to prevent the
   session from ending." Microsoft (WM_ENDSESSION): "the session can end
   any time after all applications have returned from processing this
   message." So onSessionEnd does, synchronously and first, what can be
   done at once (the background process trees and the engines are
   signalled, with a short engine grace), starts the MCP shutdown and the
   queued writes, and then closes the windows, which quits the way the
   header's close button does: before-quit holds until that started work
   is done (not started twice), the will-quit write hold follows.
   ============================================================ */

export interface QuitDeps {
  /** ends the process at once (app.exit(0)) once every hold is done; optional, quit() is used without it */
  exit?(): void
  /** ends every background process tree purr started (sync signals) */
  stopProcesses(): void
  stopUpdates(): void
  /** stops the engines purr started; undefined when they are kept running */
  stopEngines(graceMs?: number): Promise<unknown> | undefined
  /** the queued store + memory writes (never rejects) */
  queuedWrites(): Promise<unknown>
  hasLiveServers(): boolean
  shutdownServers(): Promise<unknown>
  /** app.quit() */
  quit(): void
  /** row 79: closes every window; window-all-closed then quits (Windows,
      Linux). The session-end path quits this way. */
  closeWindows(): void
  /** test seam for the caps (setTimeout) */
  setTimer?(fn: () => void, ms: number): void
}

export interface QuitCaps {
  shutdownCapMs: number
  writesCapMs: number
  /** row 79: the engine grace at a Windows session end (short: the session
      may end once the handler returns) */
  sessionEndEngineGraceMs: number
}

export const DEFAULT_QUIT_CAPS: QuitCaps = { shutdownCapMs: 8000, writesCapMs: 2000, sessionEndEngineGraceMs: 1000 }

export interface QuitEvent {
  preventDefault(): void
}

export interface QuitSequence {
  onBeforeQuit(ev: QuitEvent): void
  onWillQuit(ev: QuitEvent): void
  /** Windows: the window's 'session-end' event */
  onSessionEnd(): void
}

export function createQuitSequence(deps: QuitDeps, caps: QuitCaps = DEFAULT_QUIT_CAPS): QuitSequence {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => { setTimeout(fn, ms) })
  let shutdownHeld = false
  let writesDrained = false
  let sessionEnding = false
  /** row 79: the engine stop and MCP shutdown session-end already started */
  let started: { engines: Promise<unknown> | undefined; servers: Promise<unknown> } | null = null

  /** 0.1.4: the writes queued so far, then (one turn later) the writes
      queued while those ran: a save that reached main while the hold was
      already waiting (the closing window's beforeunload flush of a slow
      renderer, a memory write a closing handler started) is on the queue
      by then. The will-quit hold ends in app.exit(), which ends the process
      at once, so a write the first wait missed would be lost. */
  async function settledWrites(): Promise<void> {
    await deps.queuedWrites()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await deps.queuedWrites()
  }

  function holdQuit(work: Promise<unknown>[], capMs: number, end: () => void = () => deps.quit()): void {
    const cap = new Promise<void>((resolve) => setTimer(resolve, capMs))
    void Promise.race([Promise.all(work.map((w) => w.catch(() => undefined))), cap]).finally(end)
  }

  return {
    onBeforeQuit(ev) {
      deps.stopProcesses()
      deps.stopUpdates()
      // row 79: after a session end the engines and the MCP servers are
      // already stopping (started, not started again)
      const engines = started ? started.engines : deps.stopEngines()
      if (shutdownHeld) {
        if (!started) void deps.shutdownServers()
        return
      }
      ev.preventDefault()
      shutdownHeld = true
      const holds: Promise<unknown>[] = [deps.queuedWrites(), engines ?? Promise.resolve()]
      if (started) holds.push(started.servers)
      else if (deps.hasLiveServers()) holds.push(deps.shutdownServers())
      else void deps.shutdownServers()
      holdQuit(holds, caps.shutdownCapMs)
    },
    onWillQuit(ev) {
      if (writesDrained) return
      writesDrained = true
      ev.preventDefault()
      // 0.1.3: after the last hold everything is saved and stopped, so the
      // process ends with app.exit() when it is wired. A second app.quit()
      // here was seen not to end the app on macOS (owner, update 'Restart'
      // left purr open; row 79 measured the same after a will-quit hold).
      // 0.1.4: exit comes only after the write queues settled (settledWrites:
      // a write queued during the hold is awaited too), still within the cap
      holdQuit([settledWrites()], caps.writesCapMs, () => (deps.exit ? deps.exit() : deps.quit()))
    },
    onSessionEnd() {
      if (sessionEnding) return
      sessionEnding = true
      // what can be done before the handler returns: signal the trees and
      // the engines now (a short grace, the session will not wait)
      deps.stopProcesses()
      deps.stopUpdates()
      started = { engines: deps.stopEngines(caps.sessionEndEngineGraceMs), servers: deps.shutdownServers() }
      void deps.queuedWrites()
      // then the quit the header's close button makes: the windows close
      // (the renderer flushes its pending save), window-all-closed quits,
      // before-quit holds until the work just started is done (normally
      // milliseconds; the 8 s cap bounds it), will-quit holds for the last
      // writes. Measured with Electron 45.7.0 (runtime check row79-5): an
      // app.quit() called while the window was still open, with will-quit
      // held, never quit after the hold; closing the window first does.
      deps.closeWindows()
    },
  }
}
