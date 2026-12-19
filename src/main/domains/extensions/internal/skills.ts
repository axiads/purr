/* ============================================================
   Row 25 (extensions design §3): the Agent Skills module. A skill
   is a folder with SKILL.md (YAML frontmatter + markdown body),
   the open agentskills.io format quoted in plan §0.

   Pure module: only node builtins (fs, path), importable from
   scripts/test-extensions.mjs without electron. Zero runtime
   dependencies: the frontmatter reader is the minimal YAML
   subset of §3 ('---' fence, `key: value`, quoted values,
   `>` / `|` block scalars, a one-level `metadata:` map);
   anything else makes the skill invalid.

   Security (§5 + the checked-before-launch addendum):
   - names are validated with the agentskills.io rule and must
     equal the folder name;
   - skill files are read only inside the skill folder: lexical
     containment like resolveContainedPath, plus a per-segment
     lstat so a symlinked folder or file inside the skill cannot
     reach outside it;
   - imports copy regular files and directories only; a symlink
     anywhere in the source is skipped, never dereferenced.
   ============================================================ */
import { promises as fs } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { InvalidSkill, SkillMeta, SkillSource } from '../../../../shared/contracts/skills'
import { isValidDisabledSkillEntry, parseSkillFrontmatter, validateSkill } from './skillFormat'
import { safePreview } from './skillFiles'
export { DISABLED_SKILLS_MAX, SKILLS_PROMPT_MAX_CHARS, SKILLS_PROMPT_MAX_SKILLS, SKILL_BODY_MAX_CHARS, SKILL_FILE_MAX_CHARS, SKILL_NAME_MAX, isValidDisabledSkillEntry, isValidSkillName, parseSkillFrontmatter, validateSkill } from './skillFormat'
export type { SkillValidation } from './skillFormat'
export { listSkillFiles, readSkillBody, readSkillFileText, resolveSkillFilePath } from './skillFiles'

// the contracts live in shared (pure types); this module re-exports them

export type { InvalidSkill, SkillMeta, SkillSource }

/* ---------------- discovery (§3 + addendum) ---------------- */

/** One directory of skills: every <dir>/<name>/SKILL.md. Returns the
    valid skills and the invalid ones with their reason. Symlinked
    folders and symlinked SKILL.md files are skipped (a skill purr
    did not place there is not trusted by default; the import rule
    of the addendum 4). */
async function scanSkillsDir(dir: string, scope: 'global' | 'project', disabled: Set<string>, skills: SkillMeta[], invalid: InvalidSkill[]): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return // no such folder: nothing to scan (a session without one)
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    const full = join(dir, e.name)
    if (!e.isDirectory()) continue // files at this level are not skills
    const skillFile = join(full, 'SKILL.md')
    let mdStat: Stats
    try {
      mdStat = await fs.lstat(skillFile)
    } catch {
      invalid.push({ folder: e.name, dir: full, error: 'no SKILL.md in the folder' })
      continue
    }
    if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
      invalid.push({ folder: e.name, dir: full, error: 'SKILL.md is not a regular file' })
      continue
    }
    let text: string
    try {
      text = await fs.readFile(skillFile, 'utf8')
    } catch (err) {
      invalid.push({ folder: e.name, dir: full, error: `SKILL.md could not be read: ${err instanceof Error ? err.message : String(err)}` })
      continue
    }
    const parsed = parseSkillFrontmatter(text)
    if (parsed === null) {
      invalid.push({ folder: e.name, dir: full, error: 'SKILL.md has no valid frontmatter (the minimal YAML subset of the plan §3)' })
      continue
    }
    const validated = validateSkill(parsed.fields, e.name)
    if (!validated.ok) {
      invalid.push({ folder: e.name, dir: full, error: validated.error })
      continue
    }
    skills.push({
      ...validated.meta,
      scope,
      dir: full,
      enabled: !disabled.has(`${scope}:${validated.meta.name}`),
      // row 46 part 3 (QUESTIONS.md 4): the source marker, when the folder
      // carries one; a skill added before row 46 reads as 'folder'
      source: (await readSkillSource(full)) ?? 'folder',
    })
  }
}

/**
 * Discovers the skills of both locations (§3): the global
 * <globalDir> (the <userData>/skills folder the caller passes) and
 * the project <projectRoot>/.purr/skills. A project skill with the
 * same name overrides the global one. `disabledSkills` holds the
 * Settings entries `global:<name>` / `project:<name>` (addendum 3);
 * a matching skill is found but marked disabled. Invalid skills are
 * collected separately, never mixed into the list (§6).
 * The result is sorted by name for a deterministic prompt.
 */
export async function discoverSkillsDetailed(
  globalDir: string,
  projectRoot: string | null,
  disabledSkills?: string[],
): Promise<{ skills: SkillMeta[]; invalid: InvalidSkill[] }> {
  const disabled = new Set((disabledSkills ?? []).filter(isValidDisabledSkillEntry))
  const skills: SkillMeta[] = []
  const invalid: InvalidSkill[] = []
  await scanSkillsDir(globalDir, 'global', disabled, skills, invalid)
  let projectSkillsDir: string | null = null
  if (typeof projectRoot === 'string' && projectRoot.trim().length > 0 && isAbsolute(projectRoot)) {
    projectSkillsDir = join(projectRoot, '.purr', 'skills')
  }
  if (projectSkillsDir !== null) {
    const projectOnly: SkillMeta[] = []
    await scanSkillsDir(projectSkillsDir, 'project', disabled, projectOnly, invalid)
    // a project skill with the same name overrides the global one (§3);
    // the global list is emptied first so the loop never grows the array
    // it iterates. 2026-12-19: only an ENABLED project skill overrides -
    // a disabled one used to push the global skill out as 'overridden'
    // too, so disabling the project skill silently killed both skills
    // and the run saw neither
    const projectNames = new Set(projectOnly.filter((s) => s.enabled).map((s) => s.name))
    const globalSkills = skills.splice(0, skills.length)
    for (const s of globalSkills) {
      if (projectNames.has(s.name)) {
        invalid.push({ folder: s.name, dir: s.dir, error: 'overridden by the project skill of the same name' })
      } else {
        skills.push(s)
      }
    }
    for (const s of projectOnly) skills.push(s)
  }
  skills.sort((a, b) => a.name.localeCompare(b.name))
  invalid.sort((a, b) => (a.folder ?? '').localeCompare(b.folder ?? ''))
  return { skills, invalid }
}

/** The plan §3 contract: the enabled-and-valid skills only. */
export async function discoverSkills(
  globalDir: string,
  projectRoot: string | null,
  disabledSkills?: string[],
): Promise<SkillMeta[]> {
  const found = await discoverSkillsDetailed(globalDir, projectRoot, disabledSkills)
  return found.skills
}

/* ---------------- the source marker (row 46 part 3, QUESTIONS.md 4) ---------------- */

/** <skillDir>/.purr-source.json: {"source":"folder"|"url"|"created"}. */
export const SKILL_SOURCE_MARKER = '.purr-source.json'

export async function writeSkillSourceMarker(skillDir: string, source: SkillSource, url?: string): Promise<void> {
  const payload: Record<string, string> = { source }
  if (source === 'url' && url) payload['url'] = url
  await fs.writeFile(join(skillDir, SKILL_SOURCE_MARKER), JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

/** Reads the source marker of a skill folder; null when absent or unreadable. */
export async function readSkillSource(skillDir: string): Promise<SkillSource | null> {
  try {
    const text = await fs.readFile(join(skillDir, SKILL_SOURCE_MARKER), 'utf8')
    const parsed = JSON.parse(text) as Record<string, unknown>
    const s = parsed['source']
    return s === 'folder' || s === 'url' || s === 'created' ? s : null
  } catch {
    return null
  }
}

/* ---------------- import (addendum 4) ---------------- */

/**
 * Copies a picked folder into the global skills folder:
 * - the source must be an absolute, existing directory that is NOT
 *   itself a symlink;
 * - its SKILL.md must parse and validate with folder name = name;
 * - an existing global skill of that name is refused (no overwrite);
 * - regular files and directories are copied; a symlink ANYWHERE in
 *   the source is skipped, never dereferenced, so a link to a file
 *   outside the folder cannot be copied in.
 * Throws on every refusal; the caller turns it into the IPC error.
 */
export async function importSkillFolder(srcDir: string, globalSkillsDir: string): Promise<{ name: string; copied: number }> {
  if (typeof srcDir !== 'string' || !isAbsolute(srcDir)) {
    throw new Error('The skill folder must be an absolute path chosen with the folder picker')
  }
  let rootStat: Stats
  try {
    rootStat = await fs.lstat(srcDir)
  } catch {
    throw new Error(`The skill folder does not exist: ${safePreview(srcDir)}`)
  }
  if (rootStat.isSymbolicLink()) throw new Error('The picked folder is a symlink; pick the real folder')
  if (!rootStat.isDirectory()) throw new Error('The picked path is not a directory')
  const folderName = srcDir.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? srcDir
  const skillFile = join(srcDir, 'SKILL.md')
  let text: string
  try {
    const st = await fs.lstat(skillFile)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('not a regular file')
    text = await fs.readFile(skillFile, 'utf8')
  } catch {
    throw new Error(`The picked folder has no readable SKILL.md: ${safePreview(srcDir)}`)
  }
  const parsed = parseSkillFrontmatter(text)
  if (parsed === null) {
    throw new Error('SKILL.md has no valid frontmatter (the minimal YAML subset of the plan §3)')
  }
  const validated = validateSkill(parsed.fields, folderName)
  if (!validated.ok) throw new Error(`The skill was refused: ${validated.error}`)
  const name = validated.meta.name
  // an existing global skill of that name is refused (no overwrite)
  let existing: string[] | null = null
  try {
    existing = await fs.readdir(globalSkillsDir)
  } catch {
    existing = null // the global skills folder does not exist yet
  }
  if (existing !== null && existing.includes(name)) {
    throw new Error(`A global skill named "${name}" already exists; nothing was copied`)
  }
  // copy: regular files and directories only, symlinks skipped whole
  let copied = 0
  const destRoot = join(globalSkillsDir, name)
  const walkCopy = async (from: string, to: string): Promise<void> => {
    const entries = await fs.readdir(from, { withFileTypes: true })
    await fs.mkdir(to, { recursive: true })
    for (const e of entries) {
      const full = join(from, e.name)
      let st: Stats
      try {
        st = await fs.lstat(full)
      } catch {
        continue // raced away: skip
      }
      if (st.isSymbolicLink()) continue // never dereferenced (addendum 4)
      if (st.isDirectory()) {
        await walkCopy(full, join(to, e.name))
      } else if (st.isFile()) {
        await fs.mkdir(join(to, '..'), { recursive: true })
        await fs.copyFile(full, join(to, e.name))
        copied++
      }
      // other types (fifo, socket, device) are not copied
    }
  }
  await walkCopy(srcDir, destRoot)
  // row 46 part 3: the imported folder records its source (QUESTIONS.md 4)
  await writeSkillSourceMarker(destRoot, 'folder')
  return { name, copied }
}
