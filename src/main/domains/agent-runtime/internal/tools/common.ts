/* Refactor C2: shared pieces of the agent tools (result shape, caps, argument helpers), moved verbatim from tools.ts. */
import { resolve, sep, posix, win32 } from 'node:path'
import { newNameError } from '../../../../../shared/fileNames'
import { isProtectedPath, noSymlinkBelow, protectedBelowRoot, type ContainmentContext } from '../../../safety/index'

export interface ToolResult {
  ok: boolean
  executed?: boolean
  exitCode?: number | null
  /** what the model sees as the next user message */
  observation: string
  error?: string
  table?: { title: string; columns: string[]; rows: string[][] }
  artifact?: { path: string; kind: 'csv' | 'md' | 'pdf' }
  /** M4: real metrics extracted by the tool; the loop emits them as kpi events */
  kpis?: { key: string; label: string; value: string; sub?: string }[]
  /** row 40 (doc follow-ups): set when read_document/extract_table succeeded
      with text; the loop collects them (max 3, deduped by path) and returns
      them on the run's done event as docsRead */
  docRead?: { path: string; digest: string }
}

const MAX_OBSERVATION_CHARS = 6000
export const MAX_READ_CHARS = 4000
export const MAX_SEARCH_HITS = 40
export const MAX_REPORT_BYTES = 200 * 1024
/** The supported text extensions: one set for search_in_documents and
    edit_file (row 05: only .md/.csv/.txt/.json are editable). */
export const TEXT_FILE_EXT = new Set(['txt', 'md', 'csv', 'json'])

/* row 05 constants (plan 2.2 / README row 05). */
export const RUN_SHELL_MAX_OUTPUT_BYTES = 8192
export const EDIT_FILE_MAX_BYTES = 1024 * 1024
/* row 40 constants: read_file input cap (the 6000-char output cap lives in
   codeTools.ts) and the write_file content cap. */
export const READ_FILE_MAX_BYTES = 10 * 1024 * 1024
export const WRITE_FILE_MAX_BYTES = 512 * 1024
/** The spawn timeout that kills the child process (plan 2.2); the loop's
    CALL_TIMEOUT_MS race stays as the second safety net. */
export const RUN_SHELL_TIMEOUT_MS = 30_000

/* row 06 constants (plan 2.2 / README row 06). */
export const FETCH_URL_TIMEOUT_MS = 15_000
export const FETCH_URL_MAX_BYTES = 32 * 1024
/** Decis de Claude (row 06): at most three redirect hops are followed by
    hand (redirect: 'manual'); a fourth redirect is an error observation. */
export const FETCH_URL_MAX_REDIRECTS = 3

export function fail(err: unknown): ToolResult {
  const msg = err instanceof Error ? err.message : String(err)
  return { ok: false, observation: `TOOL ERROR: ${msg}`, error: msg }
}

export function argString(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || v.trim().length === 0) throw new Error(`Missing or invalid argument "${key}"`)
  return v.trim()
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + `\n[... truncated, ${s.length - max} more chars]` : s
}

/** Row 40 (containment): in code mode, refuse a path any existing segment of
    which below the work folder is a symlink - the noSymlinkBelow rule of
    guards.ts, REUSED, not copied. Paths outside the work folder (attached
    files) are not covered by the rule; outside code mode nothing changes. */
export function assertNoSymlinkBelowInCode(ctx: ContainmentContext, abs: string, raw: unknown, tool: string): void {
  if (ctx.mode !== 'code' || ctx.workFolder === null) return
  const workRoot = resolve(ctx.workFolder)
  if (abs === workRoot || !abs.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) return
  // the segments only: the code-mode walk never descends into a symlink
  if (!noSymlinkBelow(workRoot, abs, { subtree: false })) {
    throw new Error(`${tool} refused (the path crosses a symlink): ${String(raw).slice(0, 120)}`)
  }
}

/** Row 62 review: the walk filter of the protected folders below the run's
    root (list_files, search_code, search_in_documents never list, descend
    into or read them); undefined when the run has none. */
export function protectedSkip(ctx: ContainmentContext): ((full: string) => boolean) | undefined {
  const list = ctx.workFolder !== null ? protectedBelowRoot(ctx.workFolder, ctx.protectedPaths ?? []) : (ctx.protectedPaths ?? [])
  if (list.length === 0) return undefined
  return (full: string) => isProtectedPath(full, list)
}

/** Row 79 (O3): a new name the model chose (write_file, write_report,
    move_file's destination, rename_file's newName) must be a valid file
    name on this OS; on Windows CON, NUL.txt, 'a:b' or 'notes.' are refused
    with a plain message before anything is written (src/shared/fileNames.ts).
    `abs` lies inside `workRoot` (the caller checked containment first). */
export function assertPortableNewName(workRoot: string, abs: string, platform: string = process.platform): void {
  const p = platform === 'win32' ? win32 : posix
  const err = newNameError(p.relative(p.resolve(workRoot), abs), platform)
  if (err !== null) throw new Error(err)
}
