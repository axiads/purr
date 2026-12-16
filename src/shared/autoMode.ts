/* ============================================================
   Row 42 part 4: the automatic mode. Pure module: no electron, no
   I/O, no timers; importable from the unit scripts through the
   registerHooks pattern. The loop collects the facts below (the
   root-marker check and a bounded file count of the work folder)
   and asks pickAutoMode for the one deterministic decision; the
   same facts always give the same mode, with no extra model call.
   files and media stay manual choices: Auto resolves ONLY to
   code, docs or chat (checked before launch: decis de Claude, de
   confirmat).
   ============================================================ */

/** The modes Auto can pick (row 42 part 4: never files, never media). */
export type ResolvedAutoMode = 'code' | 'docs' | 'chat'

/** Row 42 part 4: the source-tree markers at the work folder root. */
export const AUTO_SOURCE_MARKERS: readonly string[] = [
  'package.json', 'composer.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', '.git',
]

/** Source file extensions (no dot, lowercase), for the folder count and
 *  the request scan. */
export const AUTO_SOURCE_EXTS: readonly string[] = [
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'astro', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'php',
  'swift', 'kt', 'sh', 'bash', 'sql', 'html', 'css', 'scss', 'less',
]

/** The document extensions of the row: pdf, docx, xlsx, csv, md. */
export const AUTO_DOC_EXTS: readonly string[] = ['pdf', 'docx', 'xlsx', 'csv', 'md']

/** Well-known source file NAMES the request may name (row 42 part 4:
 *  "the request names a source file/extension"). */
const SOURCE_FILE_NAMES: readonly string[] = [
  'package.json', 'composer.json', 'pyproject.toml', 'Cargo.toml', 'go.mod',
  'Dockerfile', 'Makefile',
]

export interface AutoModeFacts {
  /** true when one of AUTO_SOURCE_MARKERS sits at the work folder root */
  sourceMarker: boolean
  /** source / document file counts in the work folder (bounded walk) */
  sourceFiles: number
  docFiles: number
  /** extensions (no dot, lowercase) of the explicitly attached files */
  attachedExts: string[]
  /** the user's request text */
  prompt: string
}

/** True when the request names a source file or a source extension
 *  (row 42 part 4). The extension scan reads `\.<ext>` tokens of the
 *  text; the file names match literally. */
export function promptNamesSource(prompt: string): boolean {
  const text = typeof prompt === 'string' ? prompt : ''
  if (!text.trim()) return false
  for (const name of SOURCE_FILE_NAMES) {
    if (text.includes(name)) return true
  }
  const extRe = /\.([A-Za-z][A-Za-z0-9]*)\b/g
  let m: RegExpExecArray | null
  while ((m = extRe.exec(text)) !== null) {
    const ext = m[1]
    if (ext !== undefined && AUTO_SOURCE_EXTS.includes(ext.toLowerCase())) return true
  }
  return false
}

/**
 * The one deterministic decision of row 42 part 4, in order:
 *  1. the request names a source file/extension -> code;
 *  2. a source-tree marker at the work folder root -> code;
 *  3. most files of the work folder (by count) are source -> code;
 *  4. only documents (pdf, docx, xlsx, csv, md) are attached -> docs;
 *  5. the work folder holds mostly documents -> docs;
 *  6. chat.
 */
export function pickAutoMode(facts: AutoModeFacts): ResolvedAutoMode {
  if (promptNamesSource(facts.prompt)) return 'code'
  if (facts.sourceMarker) return 'code'
  const sourceFiles = Number.isFinite(facts.sourceFiles) ? facts.sourceFiles : 0
  const docFiles = Number.isFinite(facts.docFiles) ? facts.docFiles : 0
  const total = sourceFiles + docFiles
  if (total > 0 && sourceFiles > docFiles) return 'code'
  const exts = Array.isArray(facts.attachedExts) ? facts.attachedExts : []
  if (exts.length > 0 && exts.every((e) => AUTO_DOC_EXTS.includes(String(e).toLowerCase()))) return 'docs'
  if (total > 0 && docFiles > sourceFiles) return 'docs'
  return 'chat'
}