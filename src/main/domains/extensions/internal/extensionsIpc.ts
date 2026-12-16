/* Refactor C2: the skills:* and mcp:status channels, moved verbatim from
   src/main/index.ts. Channel names and payloads unchanged. */
import { app, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import type { McpServerStatus } from '../../../../shared/mcp'
import { getProjects, getSettings } from '../../memory/index'
import { discoverSkills, discoverSkillsDetailed, importSkillFolder, isValidSkillName, type InvalidSkill, type SkillMeta } from './skills'
import { createSkillLocal, fetchSkillPreview, installSkillPreview, removeSkillDir, type SkillPreview } from './skillsUrl'
import { getStatus } from './mcp/manager'
import { assertReadAllowed } from '../../documents/index'

/* ---------------- IPC: skills (row 25) ---------------- */

/** The global skills folder: <userData>/skills (plan §3). */
function globalSkillsDir(): string {
  return join(app.getPath('userData'), 'skills')
}

/** review-1 F3 (plan §5: unknown ids refused): a projectRoot from the
    renderer is accepted only as the rootFolder of a project main knows;
    absent/null means no project. */
function knownProjectRoot(root: unknown): string | null {
  if (root === undefined || root === null) return null
  if (typeof root !== 'string' || !getProjects().some((p) => p.rootFolder === root)) {
    throw new Error('Invalid projectRoot: not the folder of a known project')
  }
  return root
}

export function regSkills(): void {
  // same pattern as projects:*: validation lives in main (plan §5), the
  // renderer only sends intentions; an unknown skill name is refused
  ipcMain.handle('skills:list', (_ev, req: unknown): Promise<{ skills: SkillMeta[]; invalid: InvalidSkill[] }> => {
    let projectRoot: string | null = null
    if (req !== undefined && req !== null) {
      if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
      projectRoot = knownProjectRoot((req as { projectRoot?: unknown }).projectRoot)
    }
    return discoverSkillsDetailed(globalSkillsDir(), projectRoot, getSettings().disabledSkills)
  })
  // import copies the picked folder into the global skills folder; every
  // refusal (bad SKILL.md, existing name, symlink source) is an Error the
  // renderer shows as a toast (skills.ts owns the rule, addendum 4)
  ipcMain.handle('skills:import', (_ev, req: unknown): Promise<{ name: string; copied: number }> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const folder = (req as { folder?: unknown }).folder
    if (typeof folder !== 'string' || !folder) throw new Error('Invalid skills payload: the folder must be an absolute path')
    // row 57 part 5a: the folder is read (and copied) only when the read
    // gate admits it - the folder dialog's answer in this process
    return assertReadAllowed(folder).then(() => importSkillFolder(folder, globalSkillsDir()))
  })
  // Open folder: the desktop file manager on the skill's directory. The name
  // is validated here (plan §5) and resolved against the discovery, so an
  // unknown or malformed name never reaches shell.openPath
  ipcMain.handle('skills:open', async (_ev, req: unknown): Promise<boolean> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const { name, scope, projectRoot } = req as { name?: unknown; scope?: unknown; projectRoot?: unknown }
    if (!isValidSkillName(name)) throw new Error('Invalid skill name')
    if (scope !== undefined && scope !== 'global' && scope !== 'project') throw new Error('Invalid skill scope')
    // review-1 F2: a project skill is found in the session project's
    // .purr/skills (a known project's rootFolder only), not only globally
    const root = knownProjectRoot(projectRoot)
    const found = await discoverSkills(globalSkillsDir(), root, [])
    const skill = found.find((s) => s.name === name && (scope === undefined || s.scope === scope))
    if (!skill) throw new Error(`Unknown skill: ${String(name).slice(0, 64)}`)
    const err = await shell.openPath(skill.dir)
    if (err) throw new Error(`Could not open the skill folder: ${err}`)
    return true
  })
  // row 46 part 3: Add skill > From URL. fetchUrl fetches (https only in the
  // app; the test-only env allowances live in skillsUrl.ts) and validates,
  // returning the PREVIEW; nothing is written until installFromUrl confirms
  // the stored preview by its id. The pending map is bounded (10 previews,
  // 10 minutes) and dropped on install.
  ipcMain.handle('skills:fetchUrl', async (_ev, req: unknown): Promise<{ previewId: string; name: string; description: string; skillText: string; files: { path: string; size: number }[]; url: string }> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const url = (req as { url?: unknown }).url
    if (typeof url !== 'string' || !url) throw new Error('Invalid skills payload: the url must be a non-empty string')
    const preview = await fetchSkillPreview(url)
    pruneSkillPreviews()
    if (skillPreviews.size >= 10) {
      // the oldest goes first: the map keeps insertion order
      const oldest = skillPreviews.keys().next().value
      if (oldest !== undefined) skillPreviews.delete(oldest)
    }
    const previewId = `skillprev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    skillPreviews.set(previewId, { preview, expires: Date.now() + 10 * 60 * 1000 })
    return {
      previewId,
      name: preview.name,
      description: preview.description,
      skillText: preview.skillText,
      files: preview.files.map((f) => ({ path: f.path, size: f.size })),
      url: preview.url,
    }
  })
  ipcMain.handle('skills:installFromUrl', async (_ev, req: unknown): Promise<{ name: string; copied: number }> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const previewId = (req as { previewId?: unknown }).previewId
    if (typeof previewId !== 'string' || !previewId) throw new Error('Invalid skills payload: the previewId must be a string')
    const entry = skillPreviews.get(previewId)
    skillPreviews.delete(previewId)
    if (!entry || entry.expires < Date.now()) throw new Error('That skill preview expired; fetch the URL again')
    // the preview was written only after the user confirmed it (the renderer
    // shows it first); nothing in the files is executed, only written
    return installSkillPreview(entry.preview, globalSkillsDir())
  })
  // Create new: name + description + body -> a validated SKILL.md folder
  ipcMain.handle('skills:create', (_ev, req: unknown): Promise<{ name: string }> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const { name, description, body } = req as { name?: unknown; description?: unknown; body?: unknown }
    return createSkillLocal({ name, description, body }, globalSkillsDir())
  })
  // Remove: the global skill folder only (QUESTIONS.md 5: a project skill
  // lives in the user's repository and is never deleted from here)
  ipcMain.handle('skills:remove', async (_ev, req: unknown): Promise<boolean> => {
    if (!req || typeof req !== 'object') throw new Error('Invalid skills payload')
    const name = (req as { name?: unknown }).name
    if (!isValidSkillName(name)) throw new Error('Invalid skill name')
    const found = await discoverSkills(globalSkillsDir(), null, [])
    const skill = found.find((s) => s.name === name && s.scope === 'global')
    if (!skill) throw new Error(`Unknown global skill: ${String(name).slice(0, 64)}`)
    return removeSkillDir(String(name), globalSkillsDir())
  })
}

/** row 46 part 3: the pending URL previews (id -> payload), bounded. */
const skillPreviews = new Map<string, { preview: SkillPreview; expires: number }>()

function pruneSkillPreviews(): void {
  const now = Date.now()
  for (const [id, entry] of skillPreviews) {
    if (entry.expires < now) skillPreviews.delete(id)
  }
}

/* ---------------- IPC: MCP servers (row 26) ---------------- */

export function regMcp(): void {
  // row 26 (§4.4, §5): mcp:status carries NO payload - any payload is
  // refused; the enabled stdio servers start their sessions lazily here, so
  // the dot, the tool list and the capped log of the settings rows are real
  ipcMain.handle('mcp:status', (_ev, req: unknown): Promise<McpServerStatus[]> => {
    if (req !== undefined && req !== null) throw new Error('Invalid mcp payload')
    return getStatus(getSettings().mcpServers ?? [])
  })
}
