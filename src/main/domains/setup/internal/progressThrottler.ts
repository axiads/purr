/* Refactor C2: the throttled setup progress (section 2.2), moved verbatim from manager.ts. */
import type { SetupProgress } from '../../../../shared/contracts/setup'

/* ================= progres throttled (§2.2) ================= */

export const PROGRESS_MIN_INTERVAL_MS = 250 // 4 pe secunda per task

/**
 * §2.2: "throttled to 4 per second per task, plus every phase change".
 * O schimbare de faza (si orice fase terminala) pleaca imediat; restul cel
 * mult o data la 250ms, cu o trimitere finala (trailing) care poarta ultimul
 * snapshot. Testabil cu un inject-now.
 */
export class ProgressThrottler {
  private lastSentAt = 0
  private lastPhase: string | null = null
  private latest: SetupProgress | null = null
  private timer: NodeJS.Timeout | null = null
  private readonly minIntervalMs: number
  private readonly now: () => number
  private readonly send: (p: SetupProgress) => void

  constructor(send: (p: SetupProgress) => void, opts: { minIntervalMs?: number; now?: () => number } = {}) {
    this.send = send
    this.minIntervalMs = opts.minIntervalMs ?? PROGRESS_MIN_INTERVAL_MS
    this.now = opts.now ?? (() => Date.now())
  }

  emit(p: SetupProgress): void {
    this.latest = p
    const phaseChanged = p.phase !== this.lastPhase
    const terminal = p.phase === 'done' || p.phase === 'error' || p.phase === 'cancelled'
    const due = this.now() - this.lastSentAt >= this.minIntervalMs
    if (phaseChanged || terminal || due) {
      this.flush()
      return
    }
    if (this.timer) return // deja programata o trimitere trailing
    const wait = this.minIntervalMs - (this.now() - this.lastSentAt)
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, wait)
    // un timer de throttling nu trebuie sa tina procesul viu
    this.timer.unref?.()
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.latest) return
    this.lastSentAt = this.now()
    this.lastPhase = this.latest.phase
    const p = this.latest
    this.latest = null
    this.send(p)
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.latest = null
  }
}

/* ================= task-urile ================= */
