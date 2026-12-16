/* Row 78 (cross-platform audit): a file name purr builds from a title must
   be valid on Windows too (Microsoft, "Naming Files, Paths, and
   Namespaces"): none of < > : " / \ | ? * or control characters, no
   trailing space or period, and not a reserved device name (CON, PRN, AUX,
   NUL, COM1-9, LPT1-9, also with an extension: NUL.txt is NUL). Pure. */

/** CON, PRN, AUX, NUL, COM0-9, LPT0-9 and the superscript-digit forms,
    case-insensitive, matched on the part before the first dot. */
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i

/** True when `name` (one path segment) is a Windows reserved device name. */
export function isWindowsReservedName(name: string): boolean {
  const stem = name.split('.')[0]?.trim() ?? ''
  return RESERVED_DEVICE.test(stem)
}

/** A file name (one segment) valid on Linux, Windows and macOS: invalid
    characters become '-', runs of white space one space, leading and
    trailing dots and spaces are dropped, a reserved device stem gets a '_'
    suffix (con.csv -> con_.csv). Empty input gives `fallback`. */
export function portableFileName(name: string, fallback = 'file'): string {
  let out = String(name ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (out === '') out = fallback
  if (isWindowsReservedName(out)) {
    const dot = out.indexOf('.')
    out = dot < 0 ? `${out}_` : `${out.slice(0, dot)}_${out.slice(dot)}`
  }
  return out
}

/* Row 79 (O3): a name the model or a downloaded skill chose is not cleaned
   up silently (the user would look for a file that has another name): on
   Windows it is refused with a plain message, before anything is written.
   On Linux and macOS these names are valid and nothing changes. */

/** Why `name` (one path segment) cannot be a file or folder name on
    Windows, or null when it can. The Microsoft rules (Naming Files, Paths,
    and Namespaces): no < > : " / \ | ? * or characters 0-31, not a
    reserved device name (CON, NUL.txt ...), no trailing space or period. */
export function windowsNameProblem(name: string): string | null {
  if (name === '.' || name === '..') return null
  if (isWindowsReservedName(name)) return 'it is a reserved device name on Windows'
  const bad = /[<>:"/\\|?*\x00-\x1f]/.exec(name)
  if (bad) {
    const ch = bad[0]
    return `the character ${/[\x00-\x1f]/.test(ch) ? 'with code ' + ch.charCodeAt(0) : `'${ch}'`} is not allowed in a Windows file name`
  }
  if (/[ .]$/.test(name)) return 'a Windows file name cannot end with a space or a period'
  return null
}

/** The plain error message for a new path below a root (the part below the
    root is checked, segment by segment; '/' and '\' both separate), or null
    when every segment is valid. Only on Windows: other platforms get null.
    `what` names the thing in the message ("File name", "Skill name"). */
export function newNameError(relBelowRoot: string, platform: string, what = 'File name'): string | null {
  if (platform !== 'win32') return null
  for (const seg of String(relBelowRoot).split(/[\\/]/)) {
    if (seg === '') continue
    const why = windowsNameProblem(seg)
    if (why !== null) return `${what} "${seg.slice(0, 80)}" cannot be used: ${why}. Choose another name.`
  }
  return null
}
