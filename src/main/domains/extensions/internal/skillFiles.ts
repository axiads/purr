/* Refactor C2: a skill's files (list, containment, read), moved verbatim from skills.ts. */
import { promises as fs } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { SKILL_BODY_MAX_CHARS, SKILL_FILE_MAX_CHARS, SKILL_LIST_MAX_FILES, SKILL_READ_MAX_BYTES, parseSkillFrontmatter } from './skillFormat'

/* ---------------- skill files: list, containment, read ---------------- */

/** The files of a skill folder as relative paths (posix separators)
    with their sizes, recursively; symlinked files and folders are
    skipped (never followed), the list is capped. SKILL.md itself is
    included. Used by use_skill's file list (§3). */
export async function listSkillFiles(dir: string): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = []
  const walk = async (current: string, prefix: string): Promise<void> => {
    if (out.length >= SKILL_LIST_MAX_FILES) return
    let entries: Dirent[]
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (out.length >= SKILL_LIST_MAX_FILES) return
      const full = join(current, e.name)
      const rel = prefix + e.name
      if (e.isSymbolicLink()) continue // never listed, never followed
      if (e.isDirectory()) {
        await walk(full, rel + '/')
      } else if (e.isFile()) {
        try {
          const st = await fs.stat(full)
          out.push({ path: rel, size: st.size })
        } catch { /* raced away: skip */ }
      }
    }
  }
  await walk(dir, '')
  return out
}

/**
 * Resolves a model-supplied skill file path INSIDE the skill folder,
 * contained like resolveContainedPath (§3, X7): the path must be
 * relative (an absolute path is refused), without any `..` segment,
 * and every segment from the skill root down must exist and not be a
 * symlink, so neither a lexical escape nor a symlinked folder or
 * file reaches outside the folder. The final entry must be a regular
 * file. Throws with the rejected path named, like the other guards.
 */
export async function resolveSkillFilePath(skillDir: string, raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Invalid path argument: ${safePreview(raw)}`)
  }
  const trimmed = raw.trim()
  if (isAbsolute(trimmed)) {
    throw new Error(`Path rejected (an absolute path is not a skill file path): ${safePreview(trimmed)}`)
  }
  if (trimmed.includes('\\')) {
    throw new Error(`Path rejected (skill file paths use / separators): ${safePreview(trimmed)}`)
  }
  const segments = trimmed.split('/')
  if (segments.some((s) => s === '..' || s === '.' || s.length === 0)) {
    throw new Error(`Path rejected (no empty, . or .. segments): ${safePreview(trimmed)}`)
  }
  // walk from the skill root: every intermediate directory must exist
  // and NOT be a symlink; the final entry must be a regular file
  let current = skillDir
  for (let i = 0; i < segments.length; i++) {
    const full = join(current, segments[i])
    let st: Stats
    try {
      st = await fs.lstat(full)
    } catch {
      throw new Error(`Path rejected (not inside the skill folder): ${safePreview(trimmed)}`)
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Path rejected (symlinks are not followed inside a skill folder): ${safePreview(trimmed)}`)
    }
    const last = i === segments.length - 1
    if (last) {
      if (!st.isFile()) throw new Error(`Path rejected (not a regular file): ${safePreview(trimmed)}`)
    } else if (!st.isDirectory()) {
      throw new Error(`Path rejected (not a directory): ${safePreview(trimmed)}`)
    }
    current = full
  }
  // the lexical containment holds by construction (relative, no ..),
  // but the resolved path is asserted inside the skill dir anyway
  const root = resolve(skillDir)
  const abs = resolve(current)
  if (abs !== root && !abs.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(`Path rejected (outside the skill folder): ${safePreview(trimmed)}`)
  }
  return abs
}

/**
 * Reads one skill file as text: regular file only (the resolver
 * checked it), bounded size, strict UTF-8 (a binary file is refused:
 * read_skill_file reads text files only, §3), cut at
 * SKILL_FILE_MAX_CHARS with the shared truncation marker.
 */
export async function readSkillFileText(abs: string): Promise<string> {
  const st = await fs.stat(abs)
  if (st.size > SKILL_READ_MAX_BYTES) {
    throw new Error(`File too large for read_skill_file (max ${SKILL_FILE_MAX_CHARS} chars of text)`)
  }
  const buf = await fs.readFile(abs)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    throw new Error('read_skill_file reads text files only; the file is not valid UTF-8')
  }
  if (text.length > SKILL_FILE_MAX_CHARS) {
    return text.slice(0, SKILL_FILE_MAX_CHARS) + '\n[... truncated, text cut at SKILL_FILE_MAX_CHARS]'
  }
  return text
}

/** The body of a SKILL.md (everything after the frontmatter fence),
    read fresh; cut at SKILL_BODY_MAX_CHARS. Never throws on a
    missing file: the caller (use_skill) resolves the skill first. */
export async function readSkillBody(skillDir: string): Promise<string> {
  const text = await fs.readFile(join(skillDir, 'SKILL.md'), 'utf8')
  const parsed = parseSkillFrontmatter(text)
  const body = parsed === null ? text : parsed.body
  const trimmed = body.replace(/^\n+/, '')
  if (trimmed.length > SKILL_BODY_MAX_CHARS) {
    return trimmed.slice(0, SKILL_BODY_MAX_CHARS) + '\n[... truncated, body cut at SKILL_BODY_MAX_CHARS]'
  }
  return trimmed
}

export function safePreview(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)
  return s.length > 120 ? s.slice(0, 120) + '...' : s
}
