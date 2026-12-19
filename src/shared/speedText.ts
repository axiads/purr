/**
 * Row 73 (speed-estimates) item 3: the plain words of a speed estimate. Pure
 * helpers shared by main (the figure's own text) and the renderer (the card
 * and the 'Other options' rows), so the wording exists once.
 *
 * The 'words per second' line is the row's beginner explanation ('about N
 * words per second'): one token is about three quarters of an English word,
 * so the word figures are the tok/s figures times 0.75, rounded. This is a
 * language approximation for the sentence, not a benchmark figure.
 */
import type { SpeedEstimate } from './contracts/setup'

/** Rounded for display: whole numbers at 10 tok/s and above, one decimal below. */
export function roundTok(v: number): number {
  return v >= 10 ? Math.round(v) : Math.round(v * 10) / 10
}

function fmtTok(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** The one display form of a tok/s figure, everywhere a speed is shown
    (run card header, message stats line, telemetry panel, waiting line):
    rounded by roundTok, whole numbers without a trailing '.0'. */
export function formatTokSpeed(v: number): string {
  return fmtTok(roundTok(v))
}

/** 'about X-Y tok/s' (or 'about X tok/s' for a single figure). */
export function formatSpeed(est: { low: number; high: number }): string {
  const low = roundTok(est.low)
  const high = roundTok(est.high)
  const span = low === high ? fmtTok(low) : `${fmtTok(low)}-${fmtTok(high)}`
  return `about ${span} tok/s`
}

/** The same figure in words per second (1 token is about 0.75 of a word). */
export function wordsPerSecond(est: { low: number; high: number }): { low: number; high: number } {
  return { low: Math.max(1, Math.round(est.low * 0.75)), high: Math.max(1, Math.round(est.high * 0.75)) }
}

/**
 * The one plain line for beginners: 'about X-Y tok/s on your GPU (about N-M
 * words per second)', with equal figures collapsed to one number. 'where'
 * is 'on your GPU' or, for a machine without a discrete card, 'on this
 * machine'.
 */
export function formatSpeedLine(est: { low: number; high: number }, where: string): string {
  const w = wordsPerSecond(est)
  const span = w.low === w.high ? String(w.low) : `${w.low}-${w.high}`
  return `${formatSpeed(est)} ${where} (about ${span} words per second)`
}

/** The info tip: where the figure comes from, measured or estimated, how. */
export function speedSourceTip(est: SpeedEstimate): string {
  const basis = est.basis === 'measured' ? 'a published measurement' : 'an estimate derived from published measurements'
  const seen = est.date ? ` (read ${est.date})` : ''
  const parts = [`Source: ${est.source}${seen}.`, `This is ${basis}.`]
  if (est.note) parts.push(est.note + '.')
  return parts.join(' ')
}
/**
 * Row 73 item 4 (with row 70 part 3): after the start, the speed the warm-up
 * request measured on this machine, next to the table's estimate when there
 * is one: 'Measured on your PC: 61 tok/s (estimate: about 58-64 tok/s)'.
 * Without an estimate only the measured figure is shown.
 */
export function measuredSpeedLine(measuredTokS: number, est?: { low: number; high: number }): string {
  const measured = `Measured on your PC: ${fmtTok(roundTok(measuredTokS))} tok/s`
  return est ? `${measured} (estimate: ${formatSpeed(est)})` : measured
}
