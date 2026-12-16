/* ============================================================
   Row 46 part 3 (owner, 2026-12-15): the Add skill > From URL
   module. A skill arrives from an https URL the user typed -
   a raw SKILL.md, a GitHub folder/repo (read through the
   GitHub contents API, the files' download_url), or a .zip -
   and lands in <userData>/skills/<name> after a preview step
   the user confirmed.

   Pure module: only node builtins, importable from
   scripts/test-extensions.mjs without electron. Zero runtime
   dependencies: the .zip is read with the shared reader
   src/main/domains/documents/internal/parsers/zip.ts (node:zlib), never a library.

   Security (the standing rule of the owner + the row):
   - user-initiated only: nothing in this module runs on its own;
   - https only for the user's URL. The tests' plain-http
     loopback fakes and the GitHub API base / raw download host
     are reachable ONLY through a test-only env (PURR_TEST_SKILL_HTTP
     + PURR_TEST_GITHUB_API) honoured ONLY with PURR_TEST_HIDDEN=1,
     like row 39's PURR_TEST_PROBE_PORTS; in the app the GitHub
     folder is read from api.github.com and its files from the
     `download_url` the API returns (GitHub contents API:
     docs.github.com/en/rest/repos/contents - entries carry
     type/size/download_url; a directory lists one object per
     item, download_url null on non-files);
   - every fetch carries a timeout (AbortSignal.timeout);
   - caps: at most 50 files / 2 MB per skill, enforced from the
     central directory sizes (zip) or the API's size fields
     (GitHub) BEFORE anything is inflated or downloaded, plus
     inflateRawSync maxOutputLength inside the reader;
   - zip-slip entries (.. segments, absolute paths) and symlink
     entries are refused whole;
   - the same SKILL.md validation as the folder import: name =
     folder name (agentskills.io rule), description <= 1024;
   - nothing is executed on install: files are written, never run.
   ============================================================ */
import { promises as fs } from 'node:fs'
import { RM_RETRY } from '../../../lib/fsRetry'
import { join, resolve, sep } from 'node:path'
import { readZipEntries } from '../../documents/pure'
import { newNameError } from '../../../../shared/fileNames'
import { isValidSkillName, parseSkillFrontmatter, validateSkill, writeSkillSourceMarker, SKILL_BODY_MAX_CHARS } from './skills'

export const SKILL_URL_TIMEOUT_MS = 15000
/** the row's caps: at most 50 files / 2 MB per skill */
export const SKILL_URL_MAX_FILES = 50
export const SKILL_URL_MAX_BYTES = 2 * 1024 * 1024
/** bound on the compressed .zip response body before parsing (QUESTIONS.md 7) */
export const SKILL_ZIP_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024

/** The GitHub contents API base (docs.github.com/en/rest/repos/contents). */
export const GITHUB_API_BASE = 'https://api.github.com'

/** One file of a fetched skill, as the preview carries it. */
export interface SkillPreviewFile {
  /** posix separators, relative to the skill folder root */
  path: string
  size: number
  contentBase64: string
}

/** The preview step's payload: what the user confirms before anything is written. */
export interface SkillPreview {
  name: string
  description: string
  /** the SKILL.md text, shown in the preview */
  skillText: string
  files: SkillPreviewFile[]
  /** the URL the user typed (shown back, never re-fetched from here) */
  url: string
  source: 'url'
}

/** The test-only allowances, resolved once per call from an env snapshot. */
export interface SkillUrlTestEnv {
  /** PURR_TEST_HIDDEN=1 + PURR_TEST_SKILL_HTTP=1: http allowed for loopback hosts */
  allowHttpLoopback: boolean
  /** PURR_TEST_GITHUB_API (test-only): the contents API base override */
  githubApiBase: string
}

export function skillUrlTestEnv(env: NodeJS.ProcessEnv = process.env): SkillUrlTestEnv {
  const hidden = env['PURR_TEST_HIDDEN'] === '1'
  return {
    allowHttpLoopback: hidden && env['PURR_TEST_SKILL_HTTP'] === '1',
    githubApiBase: hidden && typeof env['PURR_TEST_GITHUB_API'] === 'string' && env['PURR_TEST_GITHUB_API'] !== ''
      ? env['PURR_TEST_GITHUB_API']
      : GITHUB_API_BASE,
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/** A parsed, allowed skill URL. Throws with the user-visible reason. */
export interface ParsedSkillUrl {
  kind: 'raw' | 'github' | 'zip'
  url: URL
  /** github: owner/repo (+ the folder path inside it, '' = the repo root) */
  owner?: string
  repo?: string
  ref?: string
  folderPath?: string
  /** the folder name a raw URL implies (parent segment); null when the path is only /SKILL.md */
  rawFolderName?: string | null
}

export function parseSkillUrl(raw: unknown, testEnv: SkillUrlTestEnv = skillUrlTestEnv()): ParsedSkillUrl {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Type an https URL to a SKILL.md, a GitHub folder or a .zip')
  }
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('That is not a valid URL')
  }
  // https only for the user's URL; the test-only env may allow http LOOPBACK
  if (url.protocol !== 'https:') {
    if (!(url.protocol === 'http:' && testEnv.allowHttpLoopback && isLoopbackHost(url.hostname))) {
      throw new Error('A skill URL must be https (a local http test URL is allowed only in hidden test mode)')
    }
  }
  const host = url.hostname.toLowerCase()
  if (host === 'github.com' || host === 'www.github.com') {
    // /{owner}/{repo} or /{owner}/{repo}/tree/{ref}/{path...}
    const parts = url.pathname.split('/').filter((s) => s.length > 0)
    if (parts.length < 2 || !/^[A-Za-z0-9._-]+$/.test(parts[0]) || !/^[A-Za-z0-9._-]+$/.test(parts[1])) {
      throw new Error('That GitHub URL is not a repo or folder: use github.com/<owner>/<repo> or /tree/<ref>/<folder>')
    }
    const owner = parts[0]
    const repo = parts[1].replace(/\.git$/, '')
    if (parts.length === 2) return { kind: 'github', url, owner, repo, folderPath: '' }
    if (parts[2] === 'tree' && parts.length >= 4) {
      const ref = parts[3]
      let folderPath: string
      try {
        folderPath = parts.slice(4).map(decodeURIComponent).join('/')
      } catch {
        throw new Error('That GitHub URL carries an invalid path encoding')
      }
      return { kind: 'github', url, owner, repo, ref, folderPath }
    }
    throw new Error('That GitHub URL is not a folder: only github.com/<owner>/<repo> and /tree/<ref>/<folder> are skill URLs')
  }
  if (url.pathname.toLowerCase().endsWith('.zip')) {
    return { kind: 'zip', url }
  }
  // raw file (a SKILL.md): the folder name is the parent directory segment;
  // a path of only /SKILL.md carries none (QUESTIONS.md 2: the frontmatter
  // name becomes the folder name then)
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  let rawFolderName: string | null = null
  if (segments.length >= 2) {
    try {
      rawFolderName = decodeURIComponent(segments[segments.length - 2])
    } catch {
      throw new Error('That URL carries an invalid path encoding')
    }
  }
  return { kind: 'raw', url, rawFolderName }
}

/** the redirect hops a skill fetch follows, each one re-checked */
const SKILL_URL_MAX_REDIRECTS = 5

/**
 * fetch with the row's timeout; a non-2xx or a body over maxBytes throws.
 * Redirects are followed by hand so that EVERY hop passes the same https-only
 * rule as the URL the user typed (an https URL redirecting to plain http is
 * refused), and the body is read chunk by chunk so the cap holds while
 * downloading, not after the whole response sits in memory (review-1 F5).
 */
async function fetchBuffer(url: URL | string, maxBytes: number, testEnv: SkillUrlTestEnv, what: string): Promise<Buffer> {
  let href = typeof url === 'string' ? url : url.toString()
  const signal = AbortSignal.timeout(SKILL_URL_TIMEOUT_MS)
  let res: Response
  for (let hop = 0; ; hop++) {
    assertFetchableHref(href, testEnv, what)
    try {
      res = await fetch(href, { signal, redirect: 'manual' })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(/timeout|abort/i.test(msg) ? `${what}: the request timed out` : `${what}: unreachable (${msg})`)
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop >= SKILL_URL_MAX_REDIRECTS) throw new Error(`${what}: too many redirects`)
      href = new URL(res.headers.get('location') as string, href).toString()
      await res.body?.cancel().catch(() => undefined)
      continue
    }
    break
  }
  if (!res.ok) throw new Error(`${what}: the server answered HTTP ${res.status}`)
  const tooBig = (): Error => new Error(`${what}: the response is over ${maxBytes} bytes`)
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    throw tooBig()
  }
  if (!res.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooBig()
      }
      chunks.push(Buffer.from(value))
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(what)) throw e
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(/timeout|abort/i.test(msg) ? `${what}: the request timed out` : `${what}: unreachable (${msg})`)
  }
  return Buffer.concat(chunks, total)
}

/** A download_url / raw URL must be https, or loopback http in test mode only. */
function assertFetchableHref(href: string, testEnv: SkillUrlTestEnv, what: string): void {
  let u: URL
  try {
    u = new URL(href)
  } catch {
    throw new Error(`${what}: the URL is not valid`)
  }
  if (u.protocol === 'https:') return
  if (u.protocol === 'http:' && testEnv.allowHttpLoopback && isLoopbackHost(u.hostname)) return
  throw new Error(`${what}: only https URLs are fetched (a local http test URL is allowed only in hidden test mode)`)
}

/* ---------------- the three sources ---------------- */

interface FetchedFile { path: string; data: Buffer }

/** A raw SKILL.md URL: one file; the folder name rule of QUESTIONS.md 2. */
async function fetchRawSkill(parsed: ParsedSkillUrl, testEnv: SkillUrlTestEnv): Promise<{ files: FetchedFile[]; folderName: string | null }> {
  assertFetchableHref(parsed.url.toString(), testEnv, 'The skill file')
  const data = await fetchBuffer(parsed.url, SKILL_URL_MAX_BYTES, testEnv, 'The skill file')
  // the file must be named like a SKILL.md or sit at a SKILL.md path? The row
  // says "an https URL to a SKILL.md (raw)": the CONTENT is what is validated
  // (frontmatter + name rule), the URL name is not trusted as the folder name.
  return { files: [{ path: 'SKILL.md', data }], folderName: parsed.rawFolderName ?? null }
}

/**
 * A GitHub folder/repo: the contents API lists the folder's entries (one
 * object per item; docs.github.com/en/rest/repos/contents), files only, of
 * THAT folder (no recursion), max 50 files / 2 MB from the API's size fields
 * BEFORE any download; each file is then fetched from its download_url.
 */
async function fetchGithubSkill(parsed: ParsedSkillUrl, testEnv: SkillUrlTestEnv): Promise<{ files: FetchedFile[]; folderName: string }> {
  const owner = parsed.owner as string
  const repo = parsed.repo as string
  const folderPath = parsed.folderPath ?? ''
  const apiBase = testEnv.githubApiBase
  assertFetchableHref(`${apiBase}/`, testEnv, 'The GitHub API')
  const pathSegs = folderPath === '' ? [] : folderPath.split('/').map((s) => encodeURIComponent(s))
  const apiUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${pathSegs.length ? '/' + pathSegs.join('/') : ''}`
    + (parsed.ref ? `?ref=${encodeURIComponent(parsed.ref)}` : '')
  const body = await fetchBuffer(apiUrl, SKILL_URL_MAX_BYTES, testEnv, 'The GitHub contents API')
  let listing: unknown
  try {
    listing = JSON.parse(body.toString('utf8'))
  } catch {
    throw new Error('The GitHub contents API did not answer with JSON')
  }
  if (!Array.isArray(listing)) {
    throw new Error('That GitHub URL is not a folder: the contents API answered with an object, not a directory listing')
  }
  const files: { name: string; size: number; downloadUrl: string }[] = []
  for (const item of listing) {
    const entry = item as Record<string, unknown>
    const type = typeof entry['type'] === 'string' ? entry['type'] : ''
    const name = typeof entry['name'] === 'string' ? entry['name'] : ''
    if (type === 'symlink') throw new Error(`The GitHub folder contains a symlink entry ("${name}"); it is refused`)
    if (type !== 'file' || !name) continue // directories and other types: not files of this folder
    const size = typeof entry['size'] === 'number' && Number.isFinite(entry['size']) ? entry['size'] : 0
    const downloadUrl = typeof entry['download_url'] === 'string' ? entry['download_url'] : ''
    if (!downloadUrl) throw new Error(`The GitHub folder entry "${name}" has no download_url; it is refused`)
    files.push({ name, size, downloadUrl })
  }
  if (files.length > SKILL_URL_MAX_FILES) {
    throw new Error(`The GitHub folder has ${files.length} files; the limit is ${SKILL_URL_MAX_FILES}`)
  }
  let sum = 0
  for (const f of files) sum += f.size
  if (sum > SKILL_URL_MAX_BYTES) {
    throw new Error(`The GitHub folder holds ${sum} bytes; the limit is ${SKILL_URL_MAX_BYTES} (2 MB)`)
  }
  const out: FetchedFile[] = []
  let received = 0
  for (const f of files) {
    assertFetchableHref(f.downloadUrl, testEnv, `The file "${f.name}"`)
    const data = await fetchBuffer(f.downloadUrl, SKILL_URL_MAX_BYTES - received, testEnv, `The file "${f.name}"`)
    received += data.length
    if (received > SKILL_URL_MAX_BYTES) {
      throw new Error(`The GitHub folder downloaded ${received} bytes; the limit is ${SKILL_URL_MAX_BYTES} (2 MB)`)
    }
    out.push({ path: f.name, data })
  }
  const folderName = folderPath === ''
    ? repo
    : (folderPath.split('/').filter((s) => s.length > 0).pop() ?? repo)
  return { files: out, folderName }
}

/**
 * A .zip URL: the whole archive (capped compressed), read with the shared
 * node:zlib reader under the 50-file / 2 MB caps; zip-slip and symlink
 * entries are refused. The skill folder is the single top folder inside the
 * zip, or the zip root (then the frontmatter name is the folder name).
 */
async function fetchZipSkill(parsed: ParsedSkillUrl, testEnv: SkillUrlTestEnv): Promise<{ files: FetchedFile[]; folderName: string | null }> {
  assertFetchableHref(parsed.url.toString(), testEnv, 'The .zip file')
  const buf = await fetchBuffer(parsed.url, SKILL_ZIP_DOWNLOAD_MAX_BYTES, testEnv, 'The .zip file')
  const entries = readZipEntries(buf, { maxFiles: SKILL_URL_MAX_FILES, maxTotalBytes: SKILL_URL_MAX_BYTES })
  const out: FetchedFile[] = []
  let prefix: string | null = null
  let rootFile: string | null = null
  for (const e of entries) {
    if (e.isDirectory) continue
    // zip-slip: a .. segment, an absolute path or a drive letter is refused
    const normalised = e.name.replace(/\\/g, '/')
    const segs = normalised.split('/')
    if (normalised.startsWith('/') || /^[A-Za-z]:\//.test(normalised) || segs.some((s) => s === '..' || s === '')) {
      throw new Error(`The .zip contains an unsafe path ("${e.name}"); zip-slip entries are refused`)
    }
    if (e.isSymlink) throw new Error(`The .zip contains a symlink entry ("${e.name}"); it is refused`)
    const top = segs[0]
    if (segs.length > 1) {
      if (prefix === null) prefix = top
      else if (prefix !== top) throw new Error('The .zip mixes several top folders; a skill zip carries one folder')
    } else {
      rootFile = rootFile ?? normalised
    }
    // a root file next to a top folder (in either order): mixed layout, refused
    if (prefix !== null && rootFile !== null) {
      throw new Error(`The .zip mixes "${rootFile}" with the top folder "${prefix}"; a skill zip carries one folder`)
    }
    out.push({ path: normalised, data: e.data })
  }
  // the single top folder is stripped once the layout is known
  if (prefix !== null) {
    const cut = prefix.length + 1
    for (const f of out) f.path = f.path.slice(cut)
  }
  const skillEntry = out.find((f) => f.path === 'SKILL.md' || f.path.endsWith('/SKILL.md'))
  if (!skillEntry) throw new Error('The .zip has no SKILL.md')
  const folderName = prefix
  return { files: out, folderName }
}

/* ---------------- fetch + validate: the preview ---------------- */

/**
 * Fetches the URL, validates the SKILL.md exactly like the folder import
 * (name = folder name, description <= 1024) and returns the preview payload.
 * Writes NOTHING: the caller shows the preview, the user confirms, and only
 * then installSkillPreview writes the files.
 */
export async function fetchSkillPreview(rawUrl: unknown, env: NodeJS.ProcessEnv = process.env): Promise<SkillPreview> {
  const testEnv = skillUrlTestEnv(env)
  const parsed = parseSkillUrl(rawUrl, testEnv)
  let files: FetchedFile[]
  let folderName: string | null
  if (parsed.kind === 'github') {
    const r = await fetchGithubSkill(parsed, testEnv)
    files = r.files
    folderName = r.folderName
  } else if (parsed.kind === 'zip') {
    const r = await fetchZipSkill(parsed, testEnv)
    files = r.files
    folderName = r.folderName
  } else {
    const r = await fetchRawSkill(parsed, testEnv)
    files = r.files
    folderName = r.folderName
  }
  const skillFile = files.find((f) => f.path === 'SKILL.md')
  if (!skillFile) throw new Error('The skill has no SKILL.md at its root')
  const skillText = skillFile.data.toString('utf8')
  const parsedFront = parseSkillFrontmatter(skillText)
  if (parsedFront === null) {
    throw new Error('SKILL.md has no valid frontmatter (the minimal YAML subset of the plan §3)')
  }
  // QUESTIONS.md 2: a URL without a folder segment takes the folder name from
  // the frontmatter (still checked with the agentskills.io rule)
  const nameField = typeof parsedFront.fields['name'] === 'string' ? (parsedFront.fields['name'] as string).trim() : ''
  const effectiveFolder = folderName ?? nameField
  if (!effectiveFolder) {
    throw new Error('The URL carries no folder name and the SKILL.md has no "name"; the skill folder cannot be named')
  }
  const validated = validateSkill(parsedFront.fields, effectiveFolder)
  if (!validated.ok) throw new Error(`The skill was refused: ${validated.error}`)
  const name = validated.meta.name
  // row 79 (O3): the folder name and every file path the skill brings must
  // be valid names on this OS (on Windows: no CON/NUL/AUX folder, no ':' or
  // trailing period in a file name), refused before anything is written
  const portable = portableSkillError(name, files.map((f) => f.path))
  if (portable !== null) throw new Error(`The skill was refused: ${portable}`)
  return {
    name,
    description: validated.meta.description,
    skillText,
    url: typeof rawUrl === 'string' ? rawUrl.trim() : '',
    source: 'url',
    files: files.map((f) => ({ path: f.path, size: f.data.length, contentBase64: f.data.toString('base64') })),
  }
}

/** Row 79 (O3): the first name of a skill (its folder name, then each of
    its file paths) that cannot exist on this OS, as a plain message; null
    when all can. Only Windows refuses anything (src/shared/fileNames.ts). */
export function portableSkillError(name: string, filePaths: readonly string[], platform: string = process.platform): string | null {
  const own = newNameError(name, platform, 'Skill name')
  if (own !== null) return own
  for (const p of filePaths) {
    const err = newNameError(p, platform)
    if (err !== null) return err
  }
  return null
}

/* ---------------- install + create + remove (the disk side) ---------------- */

/** Writes one preview into the global skills folder; refuses an existing name. */
export async function installSkillPreview(preview: SkillPreview, globalSkillsDir: string): Promise<{ name: string; copied: number }> {
  let existing: string[] | null = null
  try {
    existing = await fs.readdir(globalSkillsDir)
  } catch {
    existing = null
  }
  if (existing !== null && existing.includes(preview.name)) {
    throw new Error(`A global skill named "${preview.name}" already exists; nothing was written`)
  }
  // row 79 (O3): checked again at install (the preview came back from the
  // renderer); nothing is written for a name this OS cannot hold
  const portable = portableSkillError(preview.name, preview.files.map((f) => f.path))
  if (portable !== null) throw new Error(portable)
  const destRoot = join(globalSkillsDir, preview.name)
  await fs.mkdir(destRoot, { recursive: true })
  let copied = 0
  for (const f of preview.files) {
    const dest = resolveContainedPath(destRoot, f.path)
    await fs.mkdir(join(dest, '..'), { recursive: true })
    await fs.writeFile(dest, Buffer.from(f.contentBase64, 'base64'))
    copied++
  }
  await writeSkillSourceMarker(destRoot, 'url', preview.url)
  return { name: preview.name, copied }
}

/** Lexical containment for one preview file path inside the destination root. */
function resolveContainedPath(root: string, rel: string): string {
  if (typeof rel !== 'string' || rel.trim().length === 0) throw new Error('Invalid skill file path')
  const normalised = rel.replace(/\\/g, '/')
  const segs = normalised.split('/')
  if (normalised.startsWith('/') || /^[A-Za-z]:\//.test(normalised) || segs.some((s) => s === '..' || s === '' || s === '.')) {
    throw new Error(`Path rejected (not inside the skill folder): ${rel}`)
  }
  const abs = resolve(join(root, normalised))
  const rootResolved = resolve(root)
  if (abs !== rootResolved && !abs.startsWith(rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep)) {
    throw new Error(`Path rejected (outside the skill folder): ${rel}`)
  }
  return abs
}

/** The row's source marker (QUESTIONS.md 4) lives in skills.ts with the
 *  discovery that reads it; this module only writes it. */

/**
 * Create new (row 46 part 3): name + description + body -> a validated
 * SKILL.md in <userData>/skills/<name>. The body editor is the row 43
 * editor's typography in a textarea (QUESTIONS.md 3); what is written is
 * byte-identical to what the folder flow produces.
 */
export async function createSkillLocal(
  input: { name: unknown; description: unknown; body: unknown },
  globalSkillsDir: string,
): Promise<{ name: string }> {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!isValidSkillName(name)) {
    throw new Error('The name must be 1-64 chars of a-z, 0-9 and hyphens, no leading, trailing or double hyphen')
  }
  const description = typeof input.description === 'string' ? input.description.trim() : ''
  if (description.length === 0 || description.length > 1024) {
    throw new Error(`The description must be 1-1024 chars (got ${description.length})`)
  }
  // row 79 (O3): a valid skill name may still be a Windows device name (con, nul, aux)
  const portable = portableSkillError(name, [])
  if (portable !== null) throw new Error(portable)
  const body = typeof input.body === 'string' ? input.body : ''
  if (body.length > SKILL_BODY_MAX_CHARS) {
    throw new Error(`The body is over ${SKILL_BODY_MAX_CHARS} chars; the limit is ${SKILL_BODY_MAX_CHARS}`)
  }
  let existing: string[] | null = null
  try {
    existing = await fs.readdir(globalSkillsDir)
  } catch {
    existing = null
  }
  if (existing !== null && existing.includes(name)) {
    throw new Error(`A global skill named "${name}" already exists; nothing was written`)
  }
  const destRoot = join(globalSkillsDir, name)
  await fs.mkdir(destRoot, { recursive: true })
  await fs.writeFile(join(destRoot, 'SKILL.md'), buildSkillMd(name, description, body), 'utf8')
  await writeSkillSourceMarker(destRoot, 'created')
  return { name }
}

/** The SKILL.md text of a created skill: frontmatter (quoted description) + body. */
export function buildSkillMd(name: string, description: string, body: string): string {
  const quoted = JSON.stringify(description) // the YAML subset reads "..." escapes for " \ n t
  const trimmedBody = body.replace(/^\n+/, '')
  return `---\nname: ${name}\ndescription: ${quoted}\n---\n${trimmedBody.length > 0 ? `\n${trimmedBody}\n` : ''}`
}

/** Remove (row 46 part 3): deletes the global skill folder; false when absent. */
export async function removeSkillDir(name: string, globalSkillsDir: string): Promise<boolean> {
  if (!isValidSkillName(name)) throw new Error(`Invalid skill name: ${String(name).slice(0, 64)}`)
  const dir = join(globalSkillsDir, name)
  try {
    const st = await fs.lstat(dir)
    if (st.isSymbolicLink()) throw new Error('The skill folder is a symlink; it is not removed')
    if (!st.isDirectory()) throw new Error('The skill path is not a directory')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
  await fs.rm(dir, { recursive: true, force: true, ...RM_RETRY })
  return true
}