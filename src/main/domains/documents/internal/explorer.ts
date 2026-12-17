/* ============================================================
   Row 43 (explorer-editor): the file explorer and the internal
   editor's main-process half. Pure module: node builtins only
   (plus the row 40 containment rules and the row 10 checkpoint,
   REUSED, never copied), so scripts/test-explorer.mjs imports
   it directly without electron. The work folder always comes
   from the persisted session (explorerIpc.ts resolves it, the
   agentUndo pattern); the renderer only ever sends paths
   relative to the work folder.
   ============================================================ */
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { CODE_SKIP_FOLDERS, extLower, isBinaryBuffer, isBinaryExt } from './codeTools'
import { noSymlinkBelow, realPathWithin, resolveContainedPath } from '../../safety/index'
import { pruneUndo, RUN_ID_PATTERN, RunCheckpoint, undoDir } from '../../safety/index'
import { imageMime, readImageFile } from './parsers/images'
import { isPurrStateRel } from '../../../../shared/scm'
import { parsePdf } from './parsers/pdf'
import { parseDocx } from './parsers/docx'
import { parseXlsx } from './parsers/xlsx'
import { writeUserFileAtomic } from '../../../lib/atomicWrite'
import { gitAvailable } from '../../../lib/gitPresence'

/** Row 43 part 1: the folders the tree lists but shows DIMMED and never
    expands by default: row 40's skip list (CODE_SKIP_FOLDERS) plus
    `release`, per the row. `.purr` is in the skip list too, but the
    listing hides it entirely (part 1: ".purr/ hidden"), so it never
    reaches the tree at all. */
export const EXPLORER_DIM_FOLDERS: ReadonlySet<string> = new Set([...CODE_SKIP_FOLDERS, 'release'])

/** The one folder the tree never lists (part 1). */
export const EXPLORER_HIDDEN_FOLDER = '.purr'

/** Row 43 part 2: files over this size open as a short notice, never
    their bytes (the row's 2 MB limit; the same size the agent's
    read_file cap uses). Saves are capped at the same size. */
export const EDITOR_MAX_BYTES = 2 * 1024 * 1024

/** Row 77: a PDF opens in Chromium's viewer up to this size (it is served
    over purr-pdf:, never copied into the renderer); its 'Text' toggle is
    extracted only up to PDF_TEXT_MAX_BYTES (the docs:parse cap). A DOCX or
    XLSX shows its extracted text up to the same cap. */
export const PDF_VIEW_MAX_BYTES = 50 * 1024 * 1024
export const PDF_TEXT_MAX_BYTES = 10 * 1024 * 1024

export type ExplorerEntryKind = 'dir' | 'file' | 'symlink'

export interface ExplorerEntry {
  name: string
  /** '/'-separated, relative to the work folder ('' is the folder itself) */
  rel: string
  kind: ExplorerEntryKind
  /** true for the part 1 dimmed folders (the skip list) */
  dimmed?: boolean
}

export type ExplorerReadNoticeReason = 'binary' | 'too-large' | 'rejected'

export type ExplorerReadResult =
  | { kind: 'text'; text: string; lang: string }
  | { kind: 'image'; dataUrl: string }
  | { kind: 'pdf'; text: string; textNote?: string; viewUrl?: string | null }
  | { kind: 'document'; text: string; format: 'docx' | 'xlsx' }
  | { kind: 'notice'; reason: ExplorerReadNoticeReason; message: string }
  | { kind: 'error'; message: string }

export interface ExplorerSaveResult {
  ok: boolean
  /** the checkpoint run id of this save; the session's Undo covers it
      (part 3), via the existing agent:undo channel */
  runId?: string
  error?: string
  /** row 85 (F19): the file was saved but its undo checkpoint could not be
      recorded (no runId then); the editor shows it with the saved toast */
  warning?: string
}

/** Row 43 part 6: git change colouring. A deleted file is no longer on
    disk, so the tree merges these into its parent folder's listing
    (struck through) until the next refresh. */
export type GitChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed'

export interface GitChange {
  path: string
  status: GitChangeStatus
  /** Row 45 part 10 (owner addition, VS Code style): the porcelain
      refinement behind the collapsed status - a '?'+'?' record (untracked,
      the row shows U) and a conflict C record (the row shows C). */
  untracked?: boolean
  conflicted?: boolean
}

export interface GitStatusResult {
  available: boolean
  changes: GitChange[]
}

/** The work-folder containment of the agent write tools (row 40),
    applied to a renderer-sent relative path: inside the work folder,
    never .purr/, and no symlink segment below the folder. Throws with
    the guards' messages (they name the rejected path). */
/** Row 62 review: the protected folders (the IPC wiring registers the
    memory domain's protectedFolders; this module stays electron-free). */
let protectedProvider: () => string[] = () => []
export function setExplorerProtectedProvider(fn: () => string[]): void {
  protectedProvider = fn
}

function resolveExplorerPath(workFolder: string, rel: string): string {
  const trimmed = typeof rel === 'string' ? rel.trim() : ''
  // row 62 review: the protected folders below the root stay closed to the
  // Explorer too (a session rooted at or above home never opens ~/.ssh)
  const abs = resolveContainedPath(trimmed === '' ? '.' : trimmed, { workFolder, attachedFiles: [], protectedPaths: protectedProvider() })
  if (!noSymlinkBelow(resolve(workFolder), abs, { subtree: false })) {
    throw new Error(`Path rejected (symlink below the work folder): ${trimmed.slice(0, 120)}`)
  }
  return abs
}

/**
 * Part 1 + part 6: ONE LEVEL of the tree, lazily (the row: "children
 * listed lazily on expand"). `.purr` is never listed; symlinked
 * folders are listed as kind 'symlink' and never descended into (the
 * renderer never offers them an expand). Sort: folders first, then
 * everything else, case-insensitive by name (VS Code order).
 */
export async function listExplorerDir(workFolder: string, relDir: string): Promise<ExplorerEntry[]> {
  const base = typeof relDir === 'string' && relDir !== '.' ? relDir.replace(/\/+$/, '') : ''
  const abs = resolveExplorerPath(workFolder, base)
  let st: { isDirectory(): boolean }
  try {
    st = await fs.stat(abs)
  } catch {
    throw new Error('The folder no longer exists.')
  }
  if (!st.isDirectory()) throw new Error('That path is not a folder.')
  const dirents = await fs.readdir(abs, { withFileTypes: true })
  const entries: ExplorerEntry[] = []
  for (const d of dirents) {
    const name = d.name
    if (name === EXPLORER_HIDDEN_FOLDER) continue // part 1: hidden
    const childRel = base === '' ? name : `${base}/${name}`
    if (d.isSymbolicLink()) {
      // listed, never followed (part 1 / row 40 containment)
      entries.push({ name, rel: childRel, kind: 'symlink' })
    } else if (d.isDirectory()) {
      entries.push({ name, rel: childRel, kind: 'dir', dimmed: EXPLORER_DIM_FOLDERS.has(name) || undefined })
    } else {
      entries.push({ name, rel: childRel, kind: 'file' })
    }
  }
  entries.sort((a, b) => {
    const ka = a.kind === 'dir' ? 0 : 1
    const kb = b.kind === 'dir' ? 0 : 1
    if (ka !== kb) return ka - kb
    const la = a.name.toLowerCase()
    const lb = b.name.toLowerCase()
    return la < lb ? -1 : la > lb ? 1 : 0
  })
  return entries
}

/** highlight.ts language ids (src/renderer/src/highlight.ts): the
    editor colours with them. Astro/Vue/Svelte have no grammar of their
    own there, so they open as HTML (the row's runtime check expects
    Layout.astro to show highlighted code). */
const LANG_BY_EXT: Record<string, string> = {
  js: 'js', mjs: 'js', cjs: 'js',
  ts: 'ts', jsx: 'jsx', tsx: 'tsx',
  json: 'json', py: 'py', php: 'php',
  sh: 'sh', bash: 'sh', zsh: 'sh',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
  astro: 'html', vue: 'html', svelte: 'html',
  css: 'css', scss: 'css', less: 'css',
  sql: 'sql', go: 'go', rs: 'rust', java: 'java',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
  yml: 'yaml', yaml: 'yaml', md: 'md', markdown: 'md',
}

/** Review 1 F9: the raster images the existing preview helper
    (docs/images.ts: png/jpeg only) does not map; never svg, which opens
    as code (the editor never renders file content as a document). */
const EXTRA_IMAGE_MIME: Record<string, string> = {
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
}

export function explorerLangFor(name: string): string {
  const ext = extLower(typeof name === 'string' ? name : '')
  return Object.prototype.hasOwnProperty.call(LANG_BY_EXT, ext) ? LANG_BY_EXT[ext] : ''
}

/**
 * Part 2 + part 3: the editor's read path. Containment identical to the
 * agent write tools (resolveExplorerPath above). Images (the existing
 * preview's png/jpg/jpeg set) come back as a data URL, PDFs as their
 * extracted text (read-only); binaries and files over 2 MB come back
 * as a short notice, never their bytes.
 */
export async function readExplorerFile(workFolder: string, rel: string): Promise<ExplorerReadResult> {
  let abs: string
  try {
    abs = resolveExplorerPath(workFolder, rel)
  } catch (e) {
    return { kind: 'notice', reason: 'rejected', message: e instanceof Error ? e.message : 'Path rejected.' }
  }
  let st: { isDirectory(): boolean; size: number }
  try {
    st = await fs.stat(abs)
  } catch {
    return { kind: 'error', message: 'The file no longer exists.' }
  }
  if (st.isDirectory()) return { kind: 'error', message: 'Folders do not open in the editor.' }
  const name = basename(abs)
  const ext = extLower(name)
  // row 77: a PDF opens in the viewer (served over purr-pdf:, bytes never
  // cross IPC); the extracted text is the 'Text' toggle. A PDF the text
  // parser cannot read (scanned, encrypted, broken) still opens in the
  // viewer, with a note in place of the text.
  if (ext === 'pdf') {
    if (st.size > PDF_VIEW_MAX_BYTES) {
      return { kind: 'notice', reason: 'too-large', message: `File too large to open (over ${PDF_VIEW_MAX_BYTES / (1024 * 1024)} MB).` }
    }
    if (st.size > PDF_TEXT_MAX_BYTES) return { kind: 'pdf', text: '', textNote: 'The PDF is too large for the text view.' }
    try {
      const buf = await fs.readFile(abs)
      const pdf = await parsePdf(buf, abs)
      return pdf.text.trim()
        ? { kind: 'pdf', text: pdf.text }
        : { kind: 'pdf', text: '', textNote: 'No text could be extracted from this PDF.' }
    } catch (e) {
      return { kind: 'pdf', text: '', textNote: e instanceof Error ? e.message : 'The PDF text could not be read.' }
    }
  }
  // row 77 part 3: DOCX/XLSX show their extracted text (the docs:parse
  // parsers), with 'Open in the default app' in the tab
  if (ext === 'docx' || ext === 'xlsx') {
    if (st.size > PDF_TEXT_MAX_BYTES) {
      return { kind: 'notice', reason: 'too-large', message: `File too large to open (over ${PDF_TEXT_MAX_BYTES / (1024 * 1024)} MB).` }
    }
    try {
      const buf = await fs.readFile(abs)
      const text = ext === 'docx' ? parseDocx(buf).text : parseXlsx(buf).text
      return { kind: 'document', text, format: ext }
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : 'The document could not be read.' }
    }
  }
  if (st.size > EDITOR_MAX_BYTES) {
    return { kind: 'notice', reason: 'too-large', message: `File too large to open (over ${EDITOR_MAX_BYTES / (1024 * 1024)} MB).` }
  }
  // review 1 F9: the other raster formats Chromium's <img> renders open in
  // the same read-only preview instead of the binary notice (the size is
  // already capped at 2 MB above)
  const otherMime = EXTRA_IMAGE_MIME[ext]
  if (otherMime) {
    try {
      const buf = await fs.readFile(abs)
      return { kind: 'image', dataUrl: `data:${otherMime};base64,${buf.toString('base64')}` }
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : 'The image could not be read.' }
    }
  }
  if (imageMime(ext)) {
    try {
      const img = await readImageFile(abs)
      return { kind: 'image', dataUrl: img.dataUrl }
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : 'The image could not be read.' }
    }
  }
  if (isBinaryExt(name)) {
    return { kind: 'notice', reason: 'binary', message: 'Binary file - no preview.' }
  }
  try {
    const buf = await fs.readFile(abs)
    // row 40's sniff: a NUL in the first 8 KB means binary, whatever
    // the extension says
    if (isBinaryBuffer(buf.subarray(0, 8192))) {
      return { kind: 'notice', reason: 'binary', message: 'Binary file - no preview.' }
    }
    return { kind: 'text', text: buf.toString('utf8'), lang: explorerLangFor(name) }
  } catch (e) {
    return { kind: 'error', message: e instanceof Error ? e.message : 'The file could not be read.' }
  }
}

/**
 * Part 3: the save path. The same containment as the agent write tools
 * (inside the work folder, never .purr/, no symlink escape), and one
 * RunCheckpoint per save with its own run id (RUN_ID_PATTERN), so the
 * session's existing Undo (agent:undo -> undoRun) covers the save like
 * any run's changes. Never throws: every refusal is { ok: false }.
 */
export async function saveExplorerFile(workFolder: string, rel: string, content: unknown): Promise<ExplorerSaveResult> {
  if (typeof content !== 'string') return { ok: false, error: 'Invalid content.' }
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > EDITOR_MAX_BYTES) {
    return { ok: false, error: `File too large to save (over ${EDITOR_MAX_BYTES / (1024 * 1024)} MB).` }
  }
  let abs: string
  try {
    abs = resolveExplorerPath(workFolder, rel)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Path rejected.' }
  }
  try {
    const st = await fs.stat(abs)
    if (st.isDirectory()) return { ok: false, error: 'That path is a folder.' }
  } catch {
    // the file does not exist yet: the checkpoint notes a 'create' entry
  }
  // crypto.randomUUID() is 8-4-4-4-12 lowercase hex, so `run-<uuid>`
  // always matches RUN_ID_PATTERN (checkpoints.ts)
  const runId = `run-${randomUUID()}`
  const checkpoint = new RunCheckpoint(workFolder, runId)
  try {
    await checkpoint.beforeWrite(abs)
    // audit 55 zone 3 (F14a): the editor save is crash-safe too
    await writeUserFileAtomic(abs, content)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'The save failed.' }
  }
  // row 85 (F19): the file is on disk now; a checkpoint failure after the
  // write must not report the save as failed
  try {
    await checkpoint.afterWrite(abs)
    await checkpoint.commit()
  } catch (e) {
    return { ok: true, warning: `Undo is not available for this save: ${e instanceof Error ? e.message : 'the checkpoint could not be written'}` }
  }
  // review 1 F8: the same retention as an agent run (loop.ts prunes after
  // every run), so a long editing session does not grow .purr/undo without
  // bound; pruning keeps the newest UNDO_KEEP_RUNS, this save included
  await pruneUndo(workFolder).catch(() => undefined)
  return { ok: true, runId }
}

/* ---------------- git status (part 6) ---------------- */

const GIT_STATUS_TIMEOUT_MS = 3000

function stripTrailingSlash(p: string): string {
  // git reports untracked folders with a trailing slash ("?? dir/"); the
  // tree's rel paths never carry one
  let out = p
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/**
 * The PURE parser of `git status --porcelain=v1 -z` output (part 6,
 * unit-tested): NUL-separated records "XY <path>"; rename/copy records
 * carry a second NUL-separated destination path, consumed here and
 * never parsed as a record of its own. Ignored entries ('!!') are
 * skipped. A renamed file is reported at its destination (the tree
 * colours it like a modification). Review 1 F2: in the -z format git
 * REVERSES the rename fields - the record is "R  <to>\0<from>\0" (git-status
 * docs, "the field order is reversed") - so the destination is the
 * record's own path and the next field is the old path, consumed.
 */
export function parseGitPorcelainZ(out: string): GitChange[] {
  const changes: GitChange[] = []
  if (typeof out !== 'string' || out === '') return changes
  const fields = out.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]
    // every record starts with the two status chars and a space ("XY path");
    // anything else (a rename destination, a stray field) is not a record
    if (rec.length < 4 || rec[2] !== ' ') continue
    const x = rec[0]
    const y = rec[1]
    const path = rec.slice(3)
    if (path === '') continue
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1 // consume the source (old path) field
      // a copy ('C') reads like a rename: it is NOT a conflict (review 1 F2)
      changes.push({ path: stripTrailingSlash(path), status: 'renamed' })
      continue
    }
    const status = mapPorcelainStatus(x, y)
    if (status !== null) {
      const rec: GitChange = { path: stripTrailingSlash(path), status }
      // row 45 part 10 (owner addition): '?'+'?' is the untracked U letter
      if (x === '?' && y === '?') rec.untracked = true
      // review 1 F2: the conflict C letter belongs to the UNMERGED records
      // of porcelain v1 (DD, AU, UD, UA, DU, AA, UU - git-status "Short
      // Format"), not to 'C', which is a copy
      if (isUnmergedPair(x, y)) rec.conflicted = true
      changes.push(rec)
    }
  }
  return changes
}

/** The unmerged (conflict) XY pairs of `git status --porcelain=v1`. */
function isUnmergedPair(x: string, y: string): boolean {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
}

function mapPorcelainStatus(x: string, y: string): GitChangeStatus | null {
  if (x === '!' && y === '!') return null // ignored: never coloured
  if (x === '?' && y === '?') return 'added' // untracked (part 6: --ok)
  if (x === 'D' || y === 'D') return 'deleted'
  if (x === 'A' || y === 'A') return 'added'
  if (x === 'M' || y === 'M' || x === 'T' || y === 'T' || x === 'U') return 'modified'
  return null
}

/** One git command in the work folder, spawned WITHOUT a shell, with the
    3 s timeout; resolves its stdout, or null when git is missing, the
    command failed (not a repository) or timed out. */
async function runGit(workFolder: string, args: string[]): Promise<string | null> {
  // row 79 (O7): git is asked for only once it is known to be there
  if (!(await gitAvailable())) return null
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', args, {
        cwd: workFolder,
        shell: false,
        timeout: GIT_STATUS_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      resolvePromise(null)
      return
    }
    let out = ''
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    // ENOENT (git is not installed) or any spawn failure: skip the colouring
    child.on('error', () => { finish(null) })
    // a non-zero exit means "not a repository" (or the timeout killed it)
    child.on('close', (code: number | null) => { finish(code === 0 ? out : null) })
  })
}

/**
 * Part 6: `git status --porcelain=v1 -z` in the work folder, spawned
 * WITHOUT a shell, read-only, 3 s timeout per command. null means "skip
 * the colouring": git missing (ENOENT), the folder is not a repository,
 * or a command timed out (the row: "skipped when git is missing").
 * Review 1 F1: porcelain paths are relative to the REPOSITORY ROOT, not to
 * the work folder, so a work folder inside a repository (a monorepo
 * package) got paths prefixed with its own subpath and nothing matched the
 * tree. The status is limited to the work folder (pathspec `.`) and the
 * prefix git reports (`rev-parse --show-prefix`) is stripped.
 */
export async function gitStatus(workFolder: string): Promise<GitStatusResult | null> {
  const prefixOut = await runGit(workFolder, ['rev-parse', '--show-prefix'])
  if (prefixOut === null) return null
  const prefix = prefixOut.replace(/\r?\n$/, '')
  const out = await runGit(workFolder, ['status', '--porcelain=v1', '-z', '--', '.'])
  if (out === null) return null
  const changes: GitChange[] = []
  for (const c of parseGitPorcelainZ(out)) {
    let rel = c.path
    if (prefix !== '') {
      if (!c.path.startsWith(prefix)) continue // outside the work folder
      rel = c.path.slice(prefix.length)
    }
    if (rel === '') continue
    // row 47 part 3: purr's own folder never gets a letter (defensive: a
    // .purr/ without its .gitignore yet still reads as untracked to git)
    // row 57 part 1: instructions.md and skills/ are committable and listed
    if (isPurrStateRel(rel)) continue
    // the untracked/conflicted refinements ride along (row 45 part 10)
    changes.push({ ...c, path: rel })
  }
  return { available: true, changes }
}

/**
 * Row 47 part 3 (b): the checkpoint-based marks of the Explorer. In a git
 * repository git is the ONLY source of the letters (a file the agent edited
 * and then reverted has no letter), so this returns nothing there; outside
 * git the files the session's agent runs changed are marked from their
 * checkpoints (agentChangedFiles, row 45 part 10). Never throws.
 */
export async function explorerRunChanges(workFolder: string, runIds: unknown): Promise<GitChange[]> {
  if ((await gitStatus(workFolder)) !== null) return []
  return agentChangedFiles(workFolder, runIds)
}

/**
 * Part 6 (the "even outside git" half): the files the session's agent
 * runs changed, read from their checkpoints under .purr/undo/<runId>.
 * An 'edit' entry colours like a git modification, a 'create' like an
 * addition, a move like a deletion of the old path and a modification
 * of the new one. Never throws: a missing or malformed manifest
 * contributes nothing.
 */
export async function agentChangedFiles(workFolder: string, runIds: unknown): Promise<GitChange[]> {
  const seen = new Map<string, GitChangeStatus>()
  if (!Array.isArray(runIds)) return []
  for (const runId of runIds) {
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) continue
    let raw: { entries?: unknown }
    try {
      raw = JSON.parse(await fs.readFile(join(undoDir(workFolder, runId), 'manifest.json'), 'utf8')) as { entries?: unknown }
    } catch {
      continue
    }
    if (!raw || !Array.isArray(raw.entries)) continue
    for (const e of raw.entries) {
      if (!e || typeof e !== 'object') continue
      const entry = e as Record<string, unknown>
      if (entry.op === 'edit' && typeof entry.path === 'string' && entry.path !== '') {
        seen.set(entry.path, 'modified')
      } else if (entry.op === 'create' && typeof entry.path === 'string' && entry.path !== '') {
        seen.set(entry.path, 'added')
      } else if (entry.op === 'move') {
        if (typeof entry.from === 'string' && entry.from !== '') seen.set(entry.from, 'deleted')
        if (typeof entry.to === 'string' && entry.to !== '') seen.set(entry.to, 'modified')
      }
    }
  }
  return [...seen.entries()].map(([path, status]) => ({ path, status }))
}
/** Row 77: the file the purr-pdf: protocol may serve for `rel` of a work
    folder, or a thrown refusal. The Explorer's containment (inside the
    folder, never .purr, never a protected folder, no symlink segment below
    the folder) plus the real path still inside the folder's real path, a
    regular .pdf file within PDF_VIEW_MAX_BYTES, starting with '%PDF-'.
    Returns the bytes; nothing is ever written. */
export async function readPdfForView(workFolder: string, rel: string): Promise<Buffer> {
  if (typeof rel !== 'string' || rel.trim() === '') throw new Error('Path rejected: empty')
  const abs = resolveExplorerPath(workFolder, rel)
  if (extLower(basename(abs)) !== 'pdf') throw new Error('Path rejected: not a PDF')
  if (!(await realPathWithin(resolve(workFolder), abs))) throw new Error('Path rejected: outside the work folder')
  const st = await fs.lstat(abs)
  if (!st.isFile()) throw new Error('Path rejected: not a regular file')
  if (st.size > PDF_VIEW_MAX_BYTES) throw new Error('File too large')
  const buf = await fs.readFile(abs)
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('Not a PDF file')
  return buf
}

/** Row 77 part 3: the only extensions 'Open in the default app' hands to
    the system (shell.openPath runs whatever the OS associates with a file,
    so an executable, a script or a .desktop file must never get there).
    Row 87 item 6 added html/htm: the editor's html preview offers 'Open in
    browser' through the same channel (the OS opens the page in its browser). */
export const OPEN_DEFAULT_EXTENSIONS: ReadonlySet<string> = new Set(['docx', 'xlsx', 'html', 'htm'])

/** Row 77 part 3: the absolute path 'Open in the default app' may open for
    an absolute `abs` the read gate already accepted (or one resolved inside
    a work folder): a regular DOCX/XLSX/HTML file. Throws otherwise. */
export async function checkOpenDefaultPath(abs: string): Promise<string> {
  if (!OPEN_DEFAULT_EXTENSIONS.has(extLower(basename(abs)))) throw new Error('Only DOCX, XLSX and HTML files open in the default app.')
  const st = await fs.lstat(abs)
  if (!st.isFile()) throw new Error('Path rejected: not a regular file')
  return abs
}

/** Row 77 part 3: `rel` of a work folder for 'Open in the default app'
    (the Explorer containment, then checkOpenDefaultPath). */
export async function resolveOpenDefault(workFolder: string, rel: string): Promise<string> {
  if (typeof rel !== 'string' || rel.trim() === '') throw new Error('Path rejected: empty')
  const abs = resolveExplorerPath(workFolder, rel)
  if (!(await realPathWithin(resolve(workFolder), abs))) throw new Error('Path rejected: outside the work folder')
  return checkOpenDefaultPath(abs)
}

/** Row 87 item 7: 'Delete' in the tree's context menu - a file or folder of
    the work folder moved to the system Trash. The containment is the one
    every explorer path already passes (resolveExplorerPath: inside the
    folder, never .purr, never a protected folder, no symlink segment below
    the folder) plus the real path still inside the folder's real path
    (resolveOpenDefault's rule) and two rules of its own: an absolute path
    is refused (the renderer only ever sends relative paths) and the work
    folder itself is never a delete target. The trash itself is injected
    (explorerIpc passes shell.trashItem, this module stays electron-free);
    hidden test mode trashes nothing and answers the path it would trash
    (the explorer:reveal pattern). Every refusal is a result object. */
export async function trashExplorerPath(
  workFolder: string,
  rel: string,
  deps: { hidden?: boolean; trash: (abs: string) => Promise<void> },
): Promise<{ ok: boolean; error: string | null; path: string | null }> {
  const trimmed = typeof rel === 'string' ? rel.trim() : ''
  if (trimmed === '' || trimmed === '.') {
    return { ok: false, error: 'The work folder itself cannot be deleted.', path: null }
  }
  if (isAbsolute(trimmed)) {
    return { ok: false, error: 'Choose a file or folder inside the work folder.', path: null }
  }
  let abs: string
  try {
    abs = resolveExplorerPath(workFolder, trimmed)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Path rejected.', path: null }
  }
  if (!(await realPathWithin(resolve(workFolder), abs))) {
    return { ok: false, error: 'Path rejected: outside the work folder', path: null }
  }
  if (resolve(abs) === resolve(workFolder)) {
    return { ok: false, error: 'The work folder itself cannot be deleted.', path: null }
  }
  if (deps.hidden === true) return { ok: true, error: null, path: abs }
  try {
    await deps.trash(abs)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'The item could not be moved to the Trash.', path: abs }
  }
  return { ok: true, error: null, path: abs }
}
