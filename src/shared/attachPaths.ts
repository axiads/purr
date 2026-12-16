/* Row 79 (O10): one file is attached to the context once, whatever way it
   came in. The Explorer's 'Add to context' joined the work folder and the
   tree's '/'-separated rel with '/', so on Windows it attached
   'C:\proj/src/a.ts' while the paperclip's dialog gave 'C:\proj\src\a.ts'
   for the same file: two entries. Pure (renderer and tests).

   Windows facts (Microsoft, "Naming Files, Paths, and Namespaces"): the
   backslash separates path components, and names are not case sensitive
   ("consider the names OSCAR, Oscar, and oscar to be the same"; "D:\" and
   "d:\" refer to the same volume). */

/** True for a Windows path: a drive letter (C:\ or C:/) or a UNC prefix. */
export function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p)
}

/** The work folder joined with a '/'-separated rel, in the folder's own
    style: backslashes for a Windows folder, '/' otherwise. A drive root
    (D:\) or '/' as the folder adds no doubled separator. */
export function joinWorkRel(workFolder: string, rel: string): string {
  const win = isWindowsStylePath(workFolder)
  const sep = win ? '\\' : '/'
  const cleanRel = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.').join(sep)
  const base = workFolder.replace(/[\\/]+$/, '')
  return `${base}${sep}${cleanRel}`
}

/** The comparison key of an attached path: Windows paths with one
    separator style, no doubled separators and case folded; other paths
    as given (Linux file names are case sensitive). */
export function attachKey(p: string): string {
  if (!isWindowsStylePath(p)) return p
  const unc = p.startsWith('\\\\') || p.startsWith('//')
  const body = p.replace(/[\\/]+/g, '\\')
  return ((unc ? '\\' : '') + body).toLowerCase()
}

