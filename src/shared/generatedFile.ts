/* Row 45 part 3: the "generated file" notice bar. Pure module so the
   detection is unit-testable (scripts/test-ux-batch2.mjs).

   A file is generated when its path lives under one of the build-output
   folders (dist/, out/, build/, .astro/, node_modules/ at any depth) or when
   the text is minified: a single line over ~2000 characters. The notice never
   blocks editing (row 45 part 3). */

const GENERATED_FOLDERS = ['dist', 'out', 'build', '.astro', 'node_modules']

/** The minimum length of the single line that marks a file as minified. */
export const MINIFIED_LINE_CHARS = 2000

/** True when any path segment of the (repo-relative) path is a build-output
    folder. 'src/app.ts' is false; 'dist/app.js', 'a/node_modules/x/y.js' and
    '.astro/content.js' are true. A leading './' or a bare folder name at the
    root counts. */
export function isGeneratedPath(rel: string): boolean {
  if (!rel) return false
  const clean = rel.replace(/\\/g, '/')
  // review 1 F7: only the FOLDER segments count - a file named 'build' or
  // 'out' (a script, a log) is not under a build-output folder
  const segments = clean.split('/').slice(0, -1)
  return segments.some((s) => GENERATED_FOLDERS.includes(s))
}

/** True when the text is one line (no newline in the trimmed text) longer
    than MINIFIED_LINE_CHARS characters. */
export function isMinifiedText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.includes('\n')) return false
  return trimmed.length > MINIFIED_LINE_CHARS
}

/** The notice text shown in the editor bar. The row 45 wording is kept
    verbatim so the runtime check can pin it. */
export const GENERATED_NOTICE_TEXT = 'Generated file - edit the source in src/ instead'

/** True when the editor should show the generated-file notice for this tab. */
export function shouldShowGeneratedNotice(rel: string, text: string): boolean {
  return isGeneratedPath(rel) || isMinifiedText(text)
}