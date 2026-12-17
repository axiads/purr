/* Owner 2026-12-17: runs have no step limit any more (a coding run spent its
   100 steps on 65 searches and 33 reads, many the same). What stops a run that
   goes in circles is this guard, purr's own:

   - every call that only looks (read, search, list, fetch...) has a TARGET:
     the file and range it reads, the query and folder it searches;
   - the guard counts, per target, the calls in the last WINDOW looking calls
     since the last change (a successful mutating call clears everything);
   - at the 3rd, 6th and 9th call on one target the model gets a short note
     first in the observation;
   - at REFUSE_AT calls in the window the target is refused (not run) until
     the next change; the run goes on.

   A read of a file part not read before is a different target (paging a big
   file is never punished). */

export const TARGET_WINDOW = 30
export const TARGET_NOTE_AT: readonly number[] = [3, 6, 9]
export const TARGET_REFUSE_AT = 15

export interface TargetVerdict {
  /** the call must not run: this is its observation */
  refused: string | null
  /** a note put first in the call's observation ('' = none) */
  note: string
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** The target of a call that only looks; null for calls the guard ignores
    (mutating calls, the plan, calls without a usable argument). Keys are
    case-insensitive and ignore surrounding spaces. */
export function targetOf(name: string, args: Record<string, unknown>): { key: string; label: string } | null {
  switch (name) {
    case 'read_file': {
      const path = str(args['path'])
      if (!path) return null
      const range = args['startLine'] !== undefined || args['endLine'] !== undefined
        ? ` lines ${String(args['startLine'] ?? '')}-${String(args['endLine'] ?? '')}`
        : ''
      return { key: `read\u0000${path.toLowerCase()}\u0000${range}`, label: `${path}${range}` }
    }
    case 'search_code': {
      const q = str(args['query'])
      if (!q) return null
      const where = [str(args['path']), str(args['glob'])].filter(Boolean).join(' ')
      return { key: `search\u0000${q.toLowerCase()}\u0000${where.toLowerCase()}`, label: `the search "${q}"${where ? ` in ${where}` : ''}` }
    }
    case 'list_files': {
      const where = str(args['dir']) || str(args['path']) || '.'
      return { key: `list\u0000${where.toLowerCase()}`, label: `the listing of ${where}` }
    }
    case 'fetch_url': {
      const url = str(args['url'])
      return url ? { key: `fetch\u0000${url}`, label: url } : null
    }
    case 'web_search': {
      const q = str(args['query'])
      return q ? { key: `web\u0000${q.toLowerCase()}`, label: `the web search "${q}"` } : null
    }
    default:
      return null
  }
}

function ordinal(n: number): string {
  return n === 3 ? '3rd' : `${n}th`
}

export class TargetGuard {
  /** the targets of the looking calls since the last change, oldest first */
  private recent: string[] = []
  /** targets refused until the next change */
  private refusedKeys = new Set<string>()

  /** Called BEFORE a call runs. */
  check(name: string, args: Record<string, unknown>): TargetVerdict {
    const t = targetOf(name, args)
    if (t === null) return { refused: null, note: '' }
    if (this.refusedKeys.has(t.key)) {
      return { refused: refusedText(t.label), note: '' }
    }
    this.recent.push(t.key)
    if (this.recent.length > TARGET_WINDOW) this.recent.shift()
    const count = this.recent.filter((k) => k === t.key).length
    if (count >= TARGET_REFUSE_AT) {
      this.refusedKeys.add(t.key)
      return { refused: refusedText(t.label), note: '' }
    }
    if (TARGET_NOTE_AT.includes(count)) {
      return {
        refused: null,
        note: `Note: this is the ${ordinal(count)} time you ask for ${t.label} since your last change. The earlier result is above; use it instead of asking again.`,
      }
    }
    return { refused: null, note: '' }
  }

  /** A successful mutating call: everything may read differently now. */
  changed(): void {
    this.recent = []
    this.refusedKeys.clear()
  }
}

function refusedText(label: string): string {
  return `Refused: you asked for ${label} ${TARGET_REFUSE_AT} times in your last ${TARGET_WINDOW} calls without changing anything. It stays refused until you change something. Use what you already have: make the change, or answer.`
}
