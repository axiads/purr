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
    this.latest = this.latest ? mergeProgress(this.latest, p) : p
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

/**
 * Row 69: a progress event is a partial update, so a snapshot that has not
 * left yet is merged with the next one instead of being replaced. Before,
 * the last byte figure of a download was lost when a phase change followed
 * within 250 ms (the photo's 'Install Strata' done at 1.3 KiB / 12.0 KiB),
 * and log lines printed less than 250 ms apart dropped out of the Log. The
 * newer fields win; log lines are joined; a stage without a figure
 * (indeterminate) drops the older figures and a figure drops the older
 * indeterminate flag.
 */
export function mergeProgress(prev: SetupProgress, next: SetupProgress): SetupProgress {
  const out: SetupProgress = { ...prev, ...next }
  if (prev.logLine && next.logLine) out.logLine = `${prev.logLine}\n${next.logLine}`
  else out.logLine = next.logLine ?? prev.logLine
  if (!out.logLine) delete out.logLine
  const nextHasFigure = next.bytesDone !== undefined || next.bytesTotal !== undefined || next.percent !== undefined
  if (next.indeterminate && !nextHasFigure) {
    delete out.bytesDone
    delete out.bytesTotal
    delete out.bytesSi
    delete out.percent
  } else if (nextHasFigure) {
    delete out.indeterminate
    // a percent-only figure replaces an older byte figure and the reverse
    if (next.percent !== undefined && next.bytesDone === undefined) {
      delete out.bytesDone
      delete out.bytesTotal
      delete out.bytesSi
    } else if (next.bytesDone !== undefined && next.percent === undefined) {
      delete out.percent
    }
  }
  return out
}

/* ================= task-urile ================= */
