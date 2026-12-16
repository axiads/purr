/* ============================================================
   Purr - row 69 (setup-progress): what one step of the setup
   dialog shows, as pure functions (no DOM), so the unit gate
   (scripts/test-setup-progress.mjs) checks the same rules the
   dialog uses:
   - a figure (bytes or percent) -> a determinate bar and its
     label ('5.8 GB / 11.1 GB', '52%');
   - no figure while running -> an indeterminate bar (null);
   - a finished step -> a full bar and the final size, or no
     byte label when the total was never known (part 2);
   - live feedback: the stage in plain words, elapsed time, a
     speed and the time left once the rate is stable (part 4);
   - stall levels: a calm notice after 45 s without output or
     progress, Retry / Cancel / Show log after 5 min (part 5).
   ============================================================ */
import type { SetupProgress } from '../../shared/contracts/types'

export const STALL_NOTICE_MS = 45_000
export const STALL_ACTION_MS = 5 * 60_000
/** the speed is measured over this window (Strata prints a new figure only
    every 10 percent without a terminal, so the window is wide) */
export const SPEED_WINDOW_MS = 120_000
/** the rate counts as stable after this span and three figures */
export const STABLE_SPAN_MS = 5_000

export interface StepState {
  phase: SetupProgress['phase']
  message: string
  stage: string
  bytesDone?: number
  bytesTotal?: number
  /** decimal units (GB) for an engine CLI's own figures; binary otherwise */
  si: boolean
  percent?: number
  /** the last byte total the step reached (kept when a later stage has no
      figure), for the final size of a finished step */
  lastTotal?: number
  lastSi: boolean
  /** the step waits for the user (no stall notice meanwhile) */
  waitingForUser: boolean
  startedAt: number
  lastActivityAt: number
  /** (time, bytesDone) of the current download, for the speed */
  samples: Array<[number, number]>
}

export interface StepDisplay {
  /** the bar width in percent; null = indeterminate (working, no figure) */
  barPct: number | null
  warn: boolean
  stats: string
  /** 0 = fine, 1 = the calm notice, 2 = offer Retry / Cancel / Show log */
  stall: 0 | 1 | 2
  stallText: string
}

export function isTerminalPhase(phase: SetupProgress['phase']): boolean {
  return phase === 'done' || phase === 'error' || phase === 'cancelled'
}

export function newStepState(now: number): StepState {
  return { phase: 'queued', message: '', stage: '', si: false, lastSi: false, waitingForUser: false, startedAt: now, lastActivityAt: now, samples: [] }
}

export function fmtSize(n: number, si: boolean): string {
  if (!Number.isFinite(n) || n <= 0) return si ? '0 GB' : '0 B'
  if (si) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let v = n
    let i = 0
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++ }
    return `${i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

/** 'm:ss', or 'h:mm:ss' from an hour */
export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function fmtQuiet(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`
}

/** One setup:progress event folded into the step's state (mutates st). */
export function applyProgress(st: StepState, p: SetupProgress, now: number): void {
  let active = p.phase !== st.phase || !!p.logLine
  st.phase = p.phase
  if (p.message) st.message = p.message
  if (typeof p.waitingForUser === 'boolean') st.waitingForUser = p.waitingForUser
  if (p.stage && p.stage !== st.stage) {
    st.stage = p.stage
    active = true
  }
  const hasBytes = typeof p.bytesDone === 'number'
  const hasPercent = typeof p.percent === 'number'
  if (p.indeterminate && !hasBytes && !hasPercent && typeof p.bytesTotal !== 'number') {
    if (st.bytesDone !== undefined || st.percent !== undefined) active = true
    st.bytesDone = undefined
    st.bytesTotal = undefined
    st.percent = undefined
    st.samples = []
  }
  if (typeof p.bytesTotal === 'number' && p.bytesTotal > 0) {
    if (st.bytesTotal !== undefined && st.bytesTotal !== p.bytesTotal) st.samples = [] // another file
    st.bytesTotal = p.bytesTotal
  }
  if (hasBytes) {
    const done = p.bytesDone as number
    if (st.bytesDone === undefined || done !== st.bytesDone) active = true
    if (st.bytesDone !== undefined && done < st.bytesDone) st.samples = [] // a new download started over
    st.bytesDone = done
    st.si = p.bytesSi === true
    if (st.bytesTotal !== undefined) {
      st.lastTotal = st.bytesTotal
      st.lastSi = st.si
    }
    st.percent = undefined
    st.samples.push([now, done])
    st.samples = st.samples.filter(([t]) => now - t <= SPEED_WINDOW_MS)
  } else if (hasPercent) {
    if (st.percent !== p.percent) active = true
    st.percent = Math.max(0, Math.min(100, p.percent as number))
    st.bytesDone = undefined
    st.bytesTotal = undefined
    st.samples = []
  }
  if (active) st.lastActivityAt = now
}

/** bytes per second over the window, or null while there is too little to say */
export function speedOf(st: StepState): { bps: number; stable: boolean } | null {
  const s = st.samples
  if (s.length < 2) return null
  const [t0, b0] = s[0]
  const [t1, b1] = s[s.length - 1]
  const span = t1 - t0
  if (span < 2000 || b1 <= b0) return null
  return { bps: ((b1 - b0) * 1000) / span, stable: span >= STABLE_SPAN_MS && s.length >= 3 }
}

export function stallLevel(st: StepState, now: number): 0 | 1 | 2 {
  if (isTerminalPhase(st.phase) || st.waitingForUser) return 0
  const quiet = now - st.lastActivityAt
  if (quiet >= STALL_ACTION_MS) return 2
  if (quiet >= STALL_NOTICE_MS) return 1
  return 0
}

export function stepDisplay(st: StepState, now: number): StepDisplay {
  const parts: string[] = []
  const measuredPct =
    st.bytesTotal && st.bytesTotal > 0 && st.bytesDone !== undefined
      ? Math.max(0, Math.min(100, (st.bytesDone / st.bytesTotal) * 100))
      : st.percent !== undefined
        ? st.percent
        : null
  if (st.phase === 'done') {
    // part 2: a finished step is a full bar and its final size (or no byte
    // label when the total was never known), never a stale partial figure
    if (st.bytesTotal && st.bytesTotal > 0) parts.push(fmtSize(st.bytesTotal, st.si))
    else if (st.lastTotal && st.lastTotal > 0) parts.push(fmtSize(st.lastTotal, st.lastSi))
    if (st.message) parts.push(st.message)
    return { barPct: 100, warn: false, stats: parts.join(' · '), stall: 0, stallText: '' }
  }
  if (st.phase === 'error' || st.phase === 'cancelled') {
    if (st.message) parts.push(st.message)
    if (st.bytesDone !== undefined) parts.push(fmtSize(st.bytesDone, st.si) + (st.bytesTotal ? ` / ${fmtSize(st.bytesTotal, st.si)}` : ''))
    return { barPct: measuredPct ?? 0, warn: false, stats: parts.join(' · '), stall: 0, stallText: '' }
  }
  const words = st.stage || st.message
  if (words) parts.push(words)
  if (st.bytesDone !== undefined) {
    parts.push(fmtSize(st.bytesDone, st.si) + (st.bytesTotal ? ` / ${fmtSize(st.bytesTotal, st.si)}` : ''))
  }
  if (measuredPct !== null) parts.push(`${Math.floor(measuredPct)}%`)
  const speed = st.bytesDone !== undefined ? speedOf(st) : null
  if (speed) {
    parts.push(`${fmtSize(speed.bps, st.si)}/s`)
    if (speed.stable && st.bytesTotal && st.bytesTotal > (st.bytesDone ?? 0)) {
      parts.push(`${fmtClock(((st.bytesTotal - (st.bytesDone ?? 0)) / speed.bps) * 1000)} left`)
    }
  }
  if (st.phase !== 'queued') parts.push(`${fmtClock(now - st.startedAt)} elapsed`)
  const stall = stallLevel(st, now)
  const quiet = fmtQuiet(now - st.lastActivityAt)
  const stallText =
    stall === 2
      ? `No output or progress for ${quiet}. The step may be stuck: retry it, cancel it, or look at the log.`
      : stall === 1
        ? `Still working: no output for ${quiet}. Large models can take a few minutes to load.`
        : ''
  return { barPct: measuredPct, warn: measuredPct !== null && measuredPct > 90, stats: parts.join(' · '), stall, stallText }
}

/** 'Inkling-2-Mini SQ-10 (Strata pack)' -> 'Inkling-2-Mini SQ-10' for the
    Ready line ('Ready: Inkling-2-Mini SQ-10 on Strata'). */
export function readyModelName(label: string): string {
  return label.replace(/\s*\([^)]*\)\s*$/, '').trim() || label
}
