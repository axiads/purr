/* ============================================================
    Row 40: the code-mode tree tools (list_files recursion,
    read_file, search_code). Pure module: node builtins only,
    no electron, so scripts/test-code-tools.mjs imports it
    directly. The tool wrappers (containment, checkpoints,
    confirmation) stay in tools.ts; this module holds the walk,
    the binary detection, the numbered-line read formatting and
    the regex search with its per-file worker budget.
    ============================================================ */
import { promises as fsp } from 'node:fs'
import { extname, join, sep } from 'node:path'
import { Worker } from 'node:worker_threads'

/** Folder names the recursive walk never lists and never descends into,
    plus every dot-folder (row 40: the skip list). `.purr` is here twice in
    spirit: the walk skips it like any other internal folder. */
export const CODE_SKIP_FOLDERS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.astro',
  'target', '__pycache__', '.venv', '.purr',
])

/** Known binary extensions: a file with one of these is never read, listed
    as a text entry or searched (row 40: the binary refusal of read_file,
    edit_file and write_file, and the code-mode listing). */
export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'tif',
  'pdf', 'docx', 'xlsx', 'zip', 'gz', 'tar', 'bz2', 'xz', '7z', 'rar',
  'exe', 'dll', 'so', 'dylib', 'bin', 'dat', 'class', 'jar', 'o', 'obj',
  'lib', 'a', 'mp3', 'mp4', 'wav', 'avi', 'mov', 'mkv', 'webm',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'iso', 'dmg', 'img',
])

/** list_files recursion depth: default 2, max 6 (row 40). */
export const LIST_DEPTH_DEFAULT = 2
export const LIST_DEPTH_MAX = 6
/** list_files shows at most this many entries, then a `[... N more]` line. */
export const LIST_MAX_ENTRIES = 400
/** Hard valve on the walk itself: beyond this many encountered entries the
    walk stops (the `[... N more]` count can then be an undercount). */
const LIST_WALK_HARD_MAX = 100_000
/** read_file output cap with its continuation hint (row 40). */
export const READ_FILE_MAX_CHARS = 6000
/** search_code: how many tree entries (files and folders) the search walk
    covers; beyond it the observation says the search was cut (review row 40:
    the search walk used the 400-entry list_files cap and silently missed
    every file past it). */
export const SEARCH_WALK_MAX_ENTRIES = 20_000
/** search_code: max bytes read per file, max hits (row 40). */
export const SEARCH_FILE_MAX_BYTES = 2 * 1024 * 1024
export const SEARCH_MAX_HITS = 80
/** The per-file regex budget: main terminates the worker over it (row 40,
    decis de Claude: node:worker_threads Worker from inline source). */
export const REGEX_BUDGET_MS = 200
/** The NUL sniff window for binary detection (row 40: first 8 KB). */
const NUL_SNIFF_BYTES = 8192

export function extLower(name: string): string {
  return extname(name).replace('.', '').toLowerCase()
}

/** True when the buffer looks binary: a NUL byte in the first 8 KB (row 40). */
export function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, NUL_SNIFF_BYTES)
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

/** True when the extension is a known binary one (row 40). */
export function isBinaryExt(name: string): boolean {
  return BINARY_EXTENSIONS.has(extLower(name))
}

export interface TreeEntry {
  /** path relative to the walk root, '/'-separated */
  rel: string
  kind: 'dir' | 'file' | 'symlink'
  size?: number
  /** row 42 part 1: on a FOLDER entry, the number of files directly inside it
      that the mode's filter dropped (never set when the folder lists kept
      files either): the formatter shows `rel/ (N files of other types)` so a
      folder of only filtered files never looks empty. */
  otherTypes?: number
}

export interface TreeWalkOptions {
  /** recursion depth below the root; undefined = unlimited (search_code) */
  depth?: number
  /** 'code': every non-binary file is a candidate (known binary extension
      skipped, NUL sniff of the first 8 KB when sniffFiles); 'extensions':
      the list_files filter outside code mode stays (only allowedExtensions) */
  fileFilter: 'code' | 'extensions'
  /** the extensions allowed in 'extensions' mode (ALLOWED_EXTENSIONS) */
  allowedExtensions?: readonly string[]
  /** sniff file heads for NUL bytes during the walk (list_files in code
      mode); search_code leaves it off - its readers refuse binaries */
  sniffFiles?: boolean
  /** Search readers check file sizes themselves; omit duplicate stat calls.
      Defaults to true for listings that display sizes. */
  includeSizes?: boolean
  /** review row 48 (F1): in 'code' mode, extensions listed even though they
      are binary - the document and image types read_document / extract_table
      / the files tools open (ALLOWED_EXTENSIONS). list_files passes them since
      every run lists in code mode; search_code never does. */
  alsoKeep?: readonly string[]
  /** owner 2026-12-18: keep known-binary extensions too (the Explorer's file
      search: a name search must find favicon.ico like VS Code's quick open) */
  includeBinaries?: boolean
  /** how many entries the walk returns (default LIST_MAX_ENTRIES, the
      list_files cap); search_code passes SEARCH_WALK_MAX_ENTRIES so the
      search is not limited to the 400 entries list_files shows */
  maxEntries?: number
  /** row 85 (F17): the walk's hard stop (default LIST_WALK_HARD_MAX); the
      unit gate lowers it */
  hardMax?: number
  /** row 62 review: a folder or file for which this is true is neither
      listed nor descended into nor read (the protected folders of the run) */
  skipPath?: (full: string) => boolean
}

export interface TreeWalkResult {
  entries: TreeEntry[]
  /** entries encountered beyond the LIST_MAX_ENTRIES shown */
  more: number
  /** row 42 part 1: files the 'extensions' filter dropped (code mode leaves
      this at 0: there the filter only skips binaries, which are not
      "files of another mode"); the not-listed line counts them. */
  filtered: number
  /** row 42 part 1: extension tallies of the filtered files (without the
      dot), for the "(e.g. ...)" examples of the not-listed line */
  filteredExts: Map<string, number>
}

/** row 42 part 1: the marker the loop (and the renderer's Switch to Code
     mode button) key on inside a list_files observation. */
export const NOT_LISTED_MARKER = 'other files not listed in this mode'

/** row 42 part 1: the one line list_files appends when the mode's filter
     dropped files: `[N other files not listed in this mode (e.g. .astro);
     switch to Code mode to work with them]`, the examples the three most
     frequent extensions of the filtered files (name order breaks ties). */
export function formatNotListedLine(filtered: number, filteredExts: Map<string, number>): string {
  if (filtered <= 0) return ''
  const top = [...filteredExts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([ext]) => `.${ext}`)
    .filter((s) => s.length > 1)
  const ex = top.length > 0 ? ` (e.g. ${top.join(', ')})` : ''
  return `[${filtered} ${NOT_LISTED_MARKER}${ex}; switch to Code mode to work with them]`
}

/** True when a folder is skipped by the walk: on the skip list or a dot-folder
    (row 40: node_modules, .git, dist, ... and dot-folders). */
export function isSkippedFolder(name: string): boolean {
  return CODE_SKIP_FOLDERS.has(name) || name.startsWith('.')
}

/* owner 2026-12-18: the Explorer header's file search. The walk reuses
   walkTree (row 40 skip list, dot-folders, binaries out, hard cap); the
   ranking is pure so the tests read it straight. */
export const SEARCH_MAX_RESULTS = 200

/** null when the query misses; 0 the basename starts with it, 1 the
    basename contains it, 2 the path contains it (lower rank wins, then
    the shorter rel). */
export function searchRank(rel: string, query: string): number | null {
  const q = query.toLowerCase()
  if (q === '') return null
  const r = rel.toLowerCase()
  const name = r.slice(r.lastIndexOf('/') + 1)
  if (name.startsWith(q)) return 0
  if (name.includes(q)) return 1
  if (r.includes(q)) return 2
  return null
}

export async function explorerSearchFiles(workFolder: string, query: string, skipPath?: (full: string) => boolean): Promise<string[]> {
  const q = query.trim()
  if (q === '') return []
  // names only: no sizes (one stat less per file); the protected folders
  // below the root stay out, as in the agent's search and the tree itself
  const walk = await walkTree(workFolder, { fileFilter: 'code', sniffFiles: false, includeBinaries: true, includeSizes: false, maxEntries: SEARCH_WALK_MAX_ENTRIES, ...(skipPath ? { skipPath } : {}) })
  const hits: Array<{ rel: string; rank: number }> = []
  for (const e of walk.entries) {
    if (e.kind !== 'file') continue
    const rank = searchRank(e.rel, q)
    if (rank !== null) hits.push({ rel: e.rel, rank })
  }
  hits.sort((a, b) => a.rank - b.rank || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel))
  return hits.slice(0, SEARCH_MAX_RESULTS).map((h) => h.rel)
}

/**
 * The recursive walk of row 40. Uses readdir withFileTypes (Dirent carries
 * the lstat information: a symlinked folder is NEVER descended into and a
 * symlinked file is never read; it is listed as `name@` by the formatter).
 * Folders on the skip list and dot-folders are skipped whole. In 'code'
 * mode every non-binary file is an entry; in 'extensions' mode the existing
 * filter stays. At most LIST_MAX_ENTRIES entries are returned, with `more`
 * counting the rest.
 */
export async function walkTree(root: string, opts: TreeWalkOptions): Promise<TreeWalkResult> {
  const depthLimit = opts.depth
  const maxEntries = opts.maxEntries ?? LIST_MAX_ENTRIES
  const hardMax = opts.hardMax ?? LIST_WALK_HARD_MAX
  const entries: TreeEntry[] = []
  let encountered = 0
  let stopped = false
  // row 42 part 1: files the 'extensions' filter drops are counted (code mode
  // never counts: its filter only skips binaries) and their extensions are
  // tallied for the not-listed line's examples
  let filteredCount = 0
  const filteredExts = new Map<string, number>()
  const countFiltered = (name: string): void => {
    filteredCount++
    const ext = extLower(name)
    if (ext) filteredExts.set(ext, (filteredExts.get(ext) ?? 0) + 1)
  }

  const keepFile = async (name: string, full: string): Promise<boolean> => {
    // owner 2026-12-18: the file search keeps binaries too (a name search
    // must find favicon.ico like VS Code's quick open does)
    if (opts.includeBinaries) return true
    if (opts.fileFilter === 'extensions') {
      return !!opts.allowedExtensions && opts.allowedExtensions.includes(extLower(name))
    }
    // code mode: every non-binary file, plus the document/image types the
    // caller still wants listed (review row 48 F1)
    // (only the BINARY ones short-circuit: a .txt keeps its NUL sniff)
    if (opts.alsoKeep && isBinaryExt(name) && opts.alsoKeep.includes(extLower(name))) return true
    if (isBinaryExt(name)) return false
    // review row 40: past the cap only the count matters - no open per file
    if (opts.sniffFiles && entries.length < maxEntries) {
      let head: Buffer
      try {
        const handle = await fsp.open(full, 'r')
        try {
          const stat = await handle.stat()
          const size = Math.min(stat.size, NUL_SNIFF_BYTES)
          head = Buffer.alloc(size)
          if (size > 0) await handle.read(head, 0, size, 0)
        } finally {
          await handle.close()
        }
      } catch {
        return false // unreadable between readdir and open: skip
      }
      return !isBinaryBuffer(head)
    }
    return true
  }

  const walk = async (dir: string, depthLeft: number | undefined, dirEntry?: TreeEntry): Promise<void> => {
    if (stopped) return
    let dirents
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return // unreadable folder: skip it, the walk goes on
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    // row 42 part 1: per-folder tallies of this folder's DIRECT files, so a
    // folder whose only files were filtered can be annotated
    let keptHere = 0
    let filteredHere = 0
    for (const e of dirents) {
      // row 85 (F17): every counted kind (folder, symlink, file) trips the
      // hard stop; before, only files did, so a folder-heavy tree never stopped
      if (stopped || encountered >= hardMax) {
        stopped = true
        return
      }
      const full = join(dir, e.name)
      const rel = relUnder(root, full)
      if (opts.skipPath && opts.skipPath(full)) continue
      if (e.isSymbolicLink()) {
        // row 40: a symlink is listed (`name@` by the formatter), never
        // descended into and never read
        encountered++
        if (entries.length < maxEntries) entries.push({ rel, kind: 'symlink' })
        continue
      }
      if (e.isDirectory()) {
        if (isSkippedFolder(e.name)) continue
        encountered++
        const sub: TreeEntry = { rel, kind: 'dir' }
        const pushed = entries.length < maxEntries
        if (pushed) entries.push(sub)
        if (depthLeft === undefined || depthLeft > 0) {
          await walk(full, depthLeft === undefined ? undefined : depthLeft - 1, pushed ? sub : undefined)
        }
        continue
      }
      if (!e.isFile()) continue
      if (!(await keepFile(e.name, full))) {
        // row 42 part 1: only the 'extensions' filter's drops are "files of
        // other types"; a binary skip in code mode is not
        if (opts.fileFilter === 'extensions') {
          countFiltered(e.name)
          filteredHere++
        }
        continue
      }
      keptHere++
      encountered++
      if (entries.length >= maxEntries) continue // counted in `more`, never stat-ed
      let size: number | undefined
      if (opts.includeSizes !== false) {
        try {
          const st = await fsp.stat(full)
          size = st.size
        } catch {
          // deleted between readdir and stat: keep the entry without a size
        }
      }
      entries.push({ rel, kind: 'file', size })
    }
    // row 42 part 1: a scanned folder whose only DIRECT files were filtered
    // gets the `(N files of other types)` annotation on its entry
    if (dirEntry && keptHere === 0 && filteredHere > 0) dirEntry.otherTypes = filteredHere
  }

  await walk(root, depthLimit)
  return { entries, more: Math.max(0, encountered - entries.length), filtered: filteredCount, filteredExts }
}

/** The list_files observation lines of row 40: folders as `rel/`, symlinks
    as `rel@`, files as `rel\text\tsize bytes`, then `[... N more]` when the
    walk met more entries than the 400 cap. */
export function formatTreeLines(entries: TreeEntry[], more: number): string[] {
  const lines = entries.map((e) => {
    // row 42 part 1: a folder of only filtered files is annotated, never bare
    if (e.kind === 'dir') return e.otherTypes !== undefined ? `${e.rel}/ (${e.otherTypes} files of other types)` : `${e.rel}/`
    if (e.kind === 'symlink') return `${e.rel}@`
    const ext = extLower(e.rel)
    return `${e.rel}\t${ext || '?'}\t${e.size ?? 0} bytes`
  })
  if (more > 0) lines.push(`[... ${more} more]`)
  return lines
}

/**
 * The read_file formatting of row 40: numbered lines from startLine to
 * endLine (1-based, inclusive), the whole joined text capped at
 * READ_FILE_MAX_CHARS with a continuation hint naming the lines not shown.
 * Throws on an out-of-range range; never throws on a long file (the cap
 * cuts at a line boundary).
 */
export function formatNumberedRead(
  lines: string[],
  startLine: number,
  endLine: number,
): { text: string; shownUpTo: number } {
  if (!Number.isInteger(startLine) || startLine < 1) throw new Error(`startLine must be a positive integer, got ${startLine}`)
  if (!Number.isInteger(endLine) || endLine < 1) throw new Error(`endLine must be a positive integer, got ${endLine}`)
  if (startLine > lines.length) throw new Error(`startLine ${startLine} is past the end of the file (${lines.length} lines)`)
  if (endLine < startLine) throw new Error(`endLine ${endLine} is before startLine ${startLine}`)
  const end = Math.min(endLine, lines.length)
  const numbered: string[] = []
  for (let i = startLine; i <= end; i++) numbered.push(`${i}: ${lines[i - 1]}`)
  let body = numbered.join('\n')
  let shownUpTo = end
  if (body.length > READ_FILE_MAX_CHARS) {
    // cut at the last line boundary that fits under the cap
    const parts: string[] = []
    let len = 0
    for (const s of numbered) {
      if (len + s.length + 1 > READ_FILE_MAX_CHARS) break
      parts.push(s)
      len += s.length + 1
    }
    if (parts.length === 0) {
      // even the first line does not fit: hard cut with the marker
      body = numbered[0].slice(0, READ_FILE_MAX_CHARS)
      shownUpTo = startLine
      return { text: body + '\n[... line cut]', shownUpTo }
    }
    body = parts.join('\n')
    shownUpTo = startLine + parts.length - 1
  }
  return { text: body, shownUpTo }
}

/** Row 78: the '/'-separated path of `full` below `root` (TreeEntry.rel).
    On Windows the walk joins with '\\', and a root at a drive (D:\\) already
    ends with the separator; the old `slice(root.length + 1)` kept the
    backslashes (search_code's 'src/*.ts' glob never matched) and cut the
    first letter of every name below a drive root. Pure. */
export function relUnder(root: string, full: string, pathSep: string = sep): string {
  const prefix = root.endsWith(pathSep) ? root : root + pathSep
  const rel = full.startsWith(prefix) ? full.slice(prefix.length) : full.slice(root.length + 1)
  return pathSep === '/' ? rel : rel.split(pathSep).join('/')
}

/** Glob filter of search_code: `*` matches any run inside one path segment,
    `?` one character; the rest of the pattern is literal. Matched against
    the file name, and against the whole relative path when the glob carries
    a '/'. */
export function matchesGlob(name: string, rel: string, glob: string): boolean {
  const re = globToRegExp(glob)
  if (re.test(name)) return true
  return glob.includes('/') && re.test(rel)
}

function globToRegExp(glob: string): RegExp {
  let out = ''
  for (const ch of glob) {
    if (ch === '*') out += '[^/]*'
    else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

/* ---------------- the regex worker (row 40, decis de Claude) ---------------- */

/** The inline worker source: one file per message, read by the worker
    itself, NUL-sniffed, matched line by line. Catastrophic patterns hang
    INSIDE re.test, which only main can stop - by terminating the worker
    over the 200 ms per-file budget. Eval source: no bundler entry, works
    from the packaged app too. Review row 40: the worker serves file after
    file (a fresh worker per file cost ~20 ms of startup each, ~8 s on a
    400-file tree); main starts a fresh one only after it terminated a slow
    one. */
const REGEX_WORKER_SOURCE = `
'use strict';
const wt = require('node:worker_threads');
const fs = require('node:fs');
const data = wt.workerData;
let re = null;
let reError = null;
try { re = new RegExp(data.pattern, 'gm'); } catch (e) { reError = String((e && e.message) || e); }
wt.parentPort.on('message', (msg) => {
  if (reError !== null) { wt.parentPort.postMessage({ kind: 'error', message: reError }); return; }
  try {
    const st = fs.statSync(msg.path);
    if (!st.isFile() || st.size > data.maxBytes) {
      wt.parentPort.postMessage({ kind: 'skip', reason: st.isFile() ? 'too large' : 'not a file' });
      return;
    }
    const buf = fs.readFileSync(msg.path);
    const head = buf.subarray(0, Math.min(buf.length, 8192));
    if (head.includes(0)) {
      wt.parentPort.postMessage({ kind: 'skip', reason: 'binary' });
      return;
    }
    const lines = buf.toString('utf8').split('\\n');
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      if (re.test(lines[i])) {
        hits.push({ line: i + 1, text: lines[i].trim() });
        if (hits.length >= 100) break;
      }
    }
    wt.parentPort.postMessage({ kind: 'hits', hits });
  } catch (e) {
    // an unreadable file (gone, no permission) is skipped, not fatal
    wt.parentPort.postMessage({ kind: 'skip', reason: String((e && e.message) || e) });
  }
});
`

export interface RegexFileResult {
  kind: 'hits' | 'skip' | 'error' | 'slow'
  hits?: { line: number; text: string }[]
  reason?: string
  message?: string
}

/**
 * Runs one regex over file after file in a worker, with a per-file budget:
 * main terminates the worker when a file does not answer within budgetMs
 * (the catastrophic-regex guard of row 40) and the next file gets a fresh
 * worker. An invalid regex surfaces as { kind: 'error' } (the search fails
 * as a whole), a file over the byte cap, binary or unreadable as
 * { kind: 'skip' }. close() must run when the search ends: a live worker
 * keeps the event loop alive.
 */
export class RegexFileSearcher {
  private worker: Worker | null = null
  private readonly pattern: string
  private readonly budgetMs: number
  private readonly maxBytes: number

  constructor(pattern: string, budgetMs: number = REGEX_BUDGET_MS, maxBytes: number = SEARCH_FILE_MAX_BYTES) {
    this.pattern = pattern
    this.budgetMs = budgetMs
    this.maxBytes = maxBytes
  }

  search(path: string): Promise<RegexFileResult> {
    let worker: Worker
    const fresh = this.worker === null
    try {
      worker = this.worker ?? new Worker(REGEX_WORKER_SOURCE, {
        eval: true,
        workerData: { pattern: this.pattern, maxBytes: this.maxBytes },
      })
    } catch (e) {
      return Promise.resolve({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
    }
    this.worker = worker
    // a fresh worker is waited for before the budget starts: its startup
    // (~20 ms, more on a loaded machine) is not the regex's time
    const ready = fresh
      ? new Promise<void>((r) => worker.once('online', () => r()))
      : Promise.resolve()
    return new Promise<RegexFileResult>((resolveOuter) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (res: RegexFileResult, kill: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        worker.off('message', onMessage)
        worker.off('error', onError)
        if (kill) this.kill(worker)
        resolveOuter(res)
      }
      const onMessage = (msg: RegexFileResult): void => finish(msg, false)
      const onError = (err: Error): void => finish({ kind: 'error', message: err.message }, true)
      worker.on('message', onMessage)
      worker.on('error', onError)
      void ready.then(() => {
        if (settled) return
        // the budget starts when the file is handed over
        timer = setTimeout(() => finish({ kind: 'slow' }, true), this.budgetMs)
        worker.postMessage({ path })
      })
    })
  }

  close(): void {
    if (this.worker) this.kill(this.worker)
  }

  private kill(worker: Worker): void {
    if (this.worker === worker) this.worker = null
    void worker.terminate().catch(() => undefined)
  }
}
