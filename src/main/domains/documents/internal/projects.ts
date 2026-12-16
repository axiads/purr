/**
 * Proiectele (row 02): CRUD-ul folderelor de proiect din sidebar. main-ul
 * poseda lista (cache-ul din store.ts, row 02 (a)); rendererul trimite doar
 * intentii. Fiecare payload IPC este validat aici, id-urile necunoscute sunt
 * refuzate (plan, sectiunea 1.4), iar instructions.md este recitit de pe disc
 * la fiecare rulare, niciodata presupus a fi valabil din cache.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Project } from '../../../../shared/contracts/types'
import { PROJECT_INSTRUCTIONS_MAX_CHARS, truncate } from '../../../../shared/truncate'
import { assertSafePath, pickFolder } from './files'
import { getProjects, setProjects } from '../../memory/index'
import { isFolderApproved } from './approvalActions'

/**
 * Citeste <rootFolder>/.purr/instructions.md, limitat la 4000 de caractere
 * cu marker-ul partajat (row 02, (b)). Nu arunca niciodata: cale lipsa,
 * ilizibila sau nesigura dau pur si simplu null, ca rularea agentului sa
 * continue fara blocul de instructiuni (row 02, plan 1.4).
 */
export async function loadInstructions(rootFolder: unknown): Promise<string | null> {
  try {
    if (typeof rootFolder !== 'string' || !rootFolder) return null
    const file = join(rootFolder, '.purr', 'instructions.md')
    assertSafePath(file)
    const st = await fs.stat(file)
    if (!st.isFile()) return null
    const raw = await fs.readFile(file, 'utf8')
    // un BOM UTF-8 la inceput nu e continut: se curata (row 02)
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    return truncate(text, PROJECT_INSTRUCTIONS_MAX_CHARS)
  } catch {
    return null
  }
}

/**
 * Dialogul nativ de folder pentru un proiect nou (row 02): refoloseste
 * dialogul fs:pick-folder (files.pickFolder), cu titlul proiectului, si
 * intoarce calea aleasa sau null la anulare.
 */
export async function pickProjectFolder(sender: Electron.IpcMainInvokeEvent): Promise<string | null> {
  return pickFolder(sender, 'Choose the project folder')
}

/** Numele implicit al unui proiect: numele folderului (row 02). */
export function projectNameFrom(folder: string): string {
  const trimmed = folder.replace(/[/\\]+$/, '')
  return basename(trimmed) || folder
}

/** 'proj-' + o felie de randomUUID: id-ul nu se deriva niciodata din nume (row 02). */
function newProjectId(existing: Project[]): string {
  for (;;) {
    const id = `proj-${randomUUID().slice(0, 8)}`
    if (!existing.some((p) => p.id === id)) return id
  }
}

function payloadOf(req: unknown): Record<string, unknown> {
  if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('Invalid projects payload')
  return req as Record<string, unknown>
}

function requireId(req: unknown): string {
  const id = payloadOf(req).id
  if (typeof id !== 'string' || !id) throw new Error('Invalid project id')
  return id
}

function findProject(id: string): Project {
  const p = getProjects().find((x) => x.id === id)
  // id-urile necunoscute sunt refuzate, niciodata ghicite (row 02, plan 1.4)
  if (!p) throw new Error('Unknown project')
  return p
}

/**
 * Adauga un proiect din folderul ales cu picker-ul nativ (row 02): calea
 * trebuie absoluta si un director existent, iar acelasi folder nu poate
 * fi doua ori proiect (refuz cu textul din row 02). Numele vine din payload
 * sau, implicit, din numele folderului.
 */
export async function addProject(req: unknown): Promise<Project> {
  const payload = payloadOf(req)
  const rootFolder = typeof payload.rootFolder === 'string' ? payload.rootFolder.trim() : ''
  if (!rootFolder || !isAbsolute(rootFolder)) {
    throw new Error('The project folder must be an absolute path chosen with the folder picker')
  }
  // row 59 part 2: only a folder main approved (projects:pick or the folder
  // dialog returned it) becomes a project; a path the renderer sends on its
  // own is refused, so projects:add cannot widen the read/write roots
  if (!isFolderApproved(rootFolder)) {
    throw new Error(`Choose the project folder with the folder picker: purr never approved ${rootFolder.slice(0, 160)}`)
  }
  const st = await fs.stat(rootFolder).catch(() => null)
  if (!st?.isDirectory()) throw new Error(`The project folder does not exist or is not a directory: ${rootFolder}`)
  const existing = getProjects()
  const resolved = resolve(rootFolder)
  if (existing.some((p) => resolve(p.rootFolder) === resolved)) {
    throw new Error('That folder is already a project')
  }
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : projectNameFrom(rootFolder)
  const project: Project = {
    id: newProjectId(existing),
    name,
    rootFolder,
    createdAt: Date.now(),
  }
  const instructions = await loadInstructions(rootFolder)
  if (instructions !== null) project.instructions = instructions
  await setProjects([...existing, project])
  return project
}

/** Redenumeste un proiect: id-ul si rootFolder-ul nu se schimba niciodata (row 02). */
export async function renameProject(req: unknown): Promise<Project> {
  const payload = payloadOf(req)
  if (typeof payload.id !== 'string' || !payload.id) throw new Error('Invalid project id')
  const id = payload.id
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  if (!name) throw new Error('The project name cannot be empty')
  findProject(id)
  const next = getProjects().map((p) => (p.id === id ? { ...p, name } : p))
  await setProjects(next)
  return next.find((p) => p.id === id) as Project
}

/**
 * Sterge un proiect. Sesiunile apartin rendererului (row 02, checkpoint
 * (c)): main-ul elimina doar proiectul; rendererul muta sesiunile afectate
 * in General si persista. Sesiunile nu se sterg niciodata aici.
 */
export async function removeProject(req: unknown): Promise<void> {
  const id = requireId(req)
  findProject(id)
  await setProjects(getProjects().filter((p) => p.id !== id))
}

/**
 * Reciteste <rootFolder>/.purr/instructions.md la cerere si prospeste
 * cache-ul din store (row 02). Intoarce { instructions: null } cand fisierul
 * lipseste; un id necunoscut este refuzat.
 */
export async function projectInstructions(req: unknown): Promise<{ instructions: string | null }> {
  const id = requireId(req)
  const project = findProject(id)
  const instructions = await loadInstructions(project.rootFolder)
  await setProjects(getProjects().map((p) => {
    if (p.id !== id) return p
    const updated: Project = { ...p }
    if (instructions === null) delete updated.instructions
    else updated.instructions = instructions
    return updated
  }))
  return { instructions }
}