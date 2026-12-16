/**
 * Row 69 (parts 1 and 3): an engine CLI's own output lines -> the step's
 * progress. purr launches `strata launch ... --yes --no-tui` (and the other
 * engines) and gets their output only as text; this turns one line into a
 * figure for the bar (bytes or percent), the plain-words stage it belongs to,
 * or nothing (an unknown line keeps whatever the step showed).
 *
 * Formats verified in the Strata source (Niko1221/Strata at 4f07a6b, read
 * 2026-12-16):
 * - terminal/strata_cli/launch/cmd.py `_printer`: without a terminal every
 *   event prints as one line, `    <text>` (or `[!] ` / `[X] ` for a warning
 *   or an error); on a terminal `\r  <text>  NN%`.
 * - terminal/strata_cli/launch/runner.py `download_text`:
 *   `<label>: 5.8 of 11.1 GB` (one decimal, decimal GB) or
 *   `Downloading 5.8 of 11.1 GB`; the drafter `<step> 0.12 of 0.34 GB`.
 * - runner.py (engine fetch): `Downloading the engine for <name>… 65%`.
 * - terminal/strata_control/progress_words.py: setup.py's own lines
 *   `<name>: 1.20 / 5.04 GB (24%)` and the stage sentences
 *   ("Getting your model ready", "Checking the engine for this PC", ...).
 * The parser is tolerant on purpose: decimal comma or point, B/KB/MB/GB/TB,
 * KiB/MiB/GiB/TiB, the single-letter k/M/G/T of progress bars, `X of Y`,
 * `X / Y` and `X unit / Y unit`, and lines with only a percent.
 * Pure: no I/O, unit-tested in scripts/test-setup-progress.mjs.
 */

export type EngineLineProgress =
  /** a byte figure; si = decimal units (GB = 1e9), else binary (GiB = 2^30) */
  | { kind: 'bytes'; done: number; total: number; si: boolean; stage?: string }
  /** a percent without sizes (0..100) */
  | { kind: 'percent'; percent: number; stage?: string }
  /** a known stage sentence without a figure: the bar goes indeterminate */
  | { kind: 'stage'; stage: string }

const NUM = String.raw`(\d+(?:[.,]\d+)?)`
const UNIT = String.raw`(TiB|GiB|MiB|KiB|kiB|TB|GB|MB|KB|kB|B|T|G|M|k|K)\b`
// "5.8 of 11.1 GB", "1.20 / 5.04 GB (24%)", "5.8 GB / 11.1 GB", "2.24G/4.97G"
const BYTES_RE = new RegExp(String.raw`${NUM}\s*(?:${UNIT})?\s*(?:of|/)\s*${NUM}\s*${UNIT}`, 'i')
const PERCENT_RE = /(\d+(?:[.,]\d+)?)\s?%/g

const UNIT_FACTOR: Record<string, { f: number; si: boolean }> = {
  b: { f: 1, si: true },
  kb: { f: 1e3, si: true },
  mb: { f: 1e6, si: true },
  gb: { f: 1e9, si: true },
  tb: { f: 1e12, si: true },
  kib: { f: 1024, si: false },
  mib: { f: 1024 ** 2, si: false },
  gib: { f: 1024 ** 3, si: false },
  tib: { f: 1024 ** 4, si: false },
  // a bare letter (progress bars): read as binary, the ratio is what matters
  k: { f: 1024, si: false },
  m: { f: 1024 ** 2, si: false },
  g: { f: 1024 ** 3, si: false },
  t: { f: 1024 ** 4, si: false },
}

/** Sentences Strata prints for a stage that has no figure (progress_words.py,
    runner.py, shape_engine.py). Only these become a stage: an engine's other
    output (a server log) never moves the bar. */
const STAGE_PREFIXES = [
  'Getting your model ready',
  'Checking your computer',
  'Checking the engine',
  'Checking that the model files',
  'Test-starting the engine',
  'Getting the helper packages',
  'Getting the model files',
  'Downloading the model files',
  'Downloading the engine',
  'Downloading the picture reader',
  'Downloading the draft layer',
  'Downloading the small tools',
  'Downloading the DFlash2 drafter',
  'Preparing',
  'Packing',
  'Indexing the packed experts',
  'Saving the model',
  'The model files are',
  'Loading the model',
  'Starting',
]
const GETTING_READY_RE = /^Getting (.+?) ready\b/

function num(s: string): number {
  return Number(s.replace(',', '.'))
}

/** One output line without its print marker, carriage-return history and the
    trailing ellipsis (Strata prints a single U+2026, older ones three dots). */
export function cleanEngineLine(raw: string): string {
  const lastCr = raw.lastIndexOf('\r')
  let s = lastCr >= 0 ? raw.slice(lastCr + 1) : raw
  // ANSI colour codes of a progress bar
  s = s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  s = s.replace(/^\s*\[(?:!|X|ok)\]\s*/i, '')
  return s.trim()
}

/** The words before the figure: "Downloading the model files: 5.8 of 11.1 GB"
    -> "Downloading the model files". */
function stageBefore(s: string, index: number): string | undefined {
  let head = s.slice(0, index)
  head = head.replace(/\([^)]*\)?\s*$/, '')
  head = head.replace(/[\s:.,…|-]+$/, '').trim()
  if (!head || !/[A-Za-z]/.test(head)) return undefined
  return head.length > 90 ? `${head.slice(0, 89)}…` : head
}

function stageSentence(s: string): string | null {
  const ready = GETTING_READY_RE.exec(s)
  if (ready) return `Getting ${ready[1]} ready`
  for (const p of STAGE_PREFIXES) {
    if (s.startsWith(p)) {
      let t = s.replace(/\s*\([^)]*\)\s*/g, ' ')
      t = t.replace(/[\s.…]+$/, '').trim()
      return t.length > 90 ? `${t.slice(0, 89)}…` : t
    }
  }
  return null
}

export function parseEngineLine(raw: string): EngineLineProgress | null {
  const s = cleanEngineLine(raw)
  if (!s) return null
  const b = BYTES_RE.exec(s)
  if (b) {
    const unitTotal = UNIT_FACTOR[b[4].toLowerCase()]
    const unitDone = b[2] ? UNIT_FACTOR[b[2].toLowerCase()] ?? unitTotal : unitTotal
    if (unitTotal && unitDone) {
      const total = num(b[3]) * unitTotal.f
      const done = Math.min(total, num(b[1]) * unitDone.f)
      if (Number.isFinite(total) && total > 0 && Number.isFinite(done) && done >= 0) {
        const stage = stageBefore(s, b.index)
        return { kind: 'bytes', done: Math.round(done), total: Math.round(total), si: unitTotal.si, ...(stage ? { stage } : {}) }
      }
    }
  }
  let last: RegExpExecArray | null = null
  for (const m of s.matchAll(PERCENT_RE)) last = m as RegExpExecArray
  if (last) {
    const percent = num(last[1])
    if (Number.isFinite(percent) && percent >= 0 && percent <= 100) {
      const stage = stageBefore(s, last.index ?? 0)
      return { kind: 'percent', percent, ...(stage ? { stage } : {}) }
    }
  }
  const stage = stageSentence(s)
  return stage ? { kind: 'stage', stage } : null
}

/** The SetupProgress fields one line carries (empty for an unknown line). */
export function engineLineFields(raw: string): {
  bytesDone?: number
  bytesTotal?: number
  bytesSi?: boolean
  percent?: number
  stage?: string
  indeterminate?: boolean
} {
  const p = parseEngineLine(raw)
  if (!p) return {}
  if (p.kind === 'bytes') {
    return { bytesDone: p.done, bytesTotal: p.total, bytesSi: p.si, ...(p.stage ? { stage: p.stage } : {}) }
  }
  if (p.kind === 'percent') return { percent: p.percent, ...(p.stage ? { stage: p.stage } : {}) }
  return { stage: p.stage, indeterminate: true }
}
