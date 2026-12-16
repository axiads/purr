/* Refactor C2: the archive shapes and the entry safety rules shared by the tar and zip paths (pure), moved verbatim from archive.ts. */
import { lstat, readdir, readlink, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative as pathRelative, resolve, sep } from 'node:path'

export type Platform = 'linux' | 'win32' | 'darwin'

export interface ExecResult {
  ok: boolean
  stdout: string
  stderr: string
}

/** execFile cu argv (fara shell); injectabil in teste. */
export type ExecFileImpl = (cmd: string, args: string[]) => Promise<ExecResult>

export interface ExtractOptions {
  /** default: process.platform */
  platform?: Platform
  /** default: node:child_process execFile */
  execFileImpl?: ExecFileImpl
}

export type ArchiveKind = 'tar.gz' | 'tar.zst' | 'zip'

export const TAR_BLOCK = 512

export function platformOf(): Platform {
  const p = process.platform
  return p === 'darwin' || p === 'win32' ? p : 'linux'
}

export function detectArchiveKind(fileName: string): ArchiveKind | null {
  const n = String(fileName ?? '').toLowerCase()
  if (n.endsWith('.tar.gz') || n.endsWith('.tgz')) return 'tar.gz'
  if (n.endsWith('.tar.zst')) return 'tar.zst'
  if (n.endsWith('.zip')) return 'zip'
  return null
}

/* ================= regulile de siguranta (pure, partajate tar + zip) ================= */

/**
 * §4.3: o intrare e sigura cand RAMANE in folderul de extragere: path relativ,
 * fara segmente '..', nici absolute (POSIX, Windows sau UNC).
 */
export function assertSafeEntryPath(name: string, folder: string): void {
  const raw = String(name ?? '')
  if (!raw) throw new Error('Archive entry with an empty name refused')
  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(raw)
  ) {
    throw new Error(`Archive entry ${JSON.stringify(raw)} refused: absolute paths are not allowed`)
  }
  for (const seg of raw.split(/[/\\]+/)) {
    if (seg === '..') {
      throw new Error(`Archive entry ${JSON.stringify(raw)} refused: ".." segments are not allowed`)
    }
  }
  // centura a doua: dupa normalizare, intrarea trebuie sa ramana in folder
  const root = resolve(folder)
  const normalized = resolve(root, raw)
  if (normalized !== root && !normalized.startsWith(root + sep)) {
    throw new Error(`Archive entry ${JSON.stringify(raw)} refused: it leaves the extraction folder`)
  }
}

/**
 * §4.3: symlink-ul e refuzat cand target-ul lui (relativ la folderul intrarii)
 * iese din folderul de extragere, fie e relativ, fie e absolut.
 */
export function assertSymlinkTargetInside(linkname: string, entryPath: string, folder: string): void {
  const target = String(linkname ?? '')
  if (!target) {
    throw new Error(`Archive symlink ${JSON.stringify(entryPath)} refused: it has no target`)
  }
  const root = resolve(folder)
  const from = dirname(resolve(root, entryPath))
  const resolved = resolve(from, target)
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error(
      `Archive symlink ${JSON.stringify(entryPath)} refused: its target ${JSON.stringify(target)} leaves the extraction folder`,
    )
  }
}

function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root + sep)
}

/**
 * Review row 18 F1: verificarea lexicala de mai sus nu vede symlink-urile deja
 * scrise pe disc (`l -> .` apoi `l/x -> ..` trece lexical, dar pe disc `x`
 * iese din folder). Inainte de a scrie o intrare, nicio componenta a caii ei
 * (in afara de radacina) nu are voie sa fie un symlink: asa calea reala a
 * oricarei scrieri e chiar calea lexicala verificata. Ultima componenta poate
 * exista doar ca fisier/director obisnuit, niciodata ca symlink.
 */
export async function assertNoSymlinkOnPath(root: string, entryName: string): Promise<void> {
  const rootAbs = resolve(root)
  const parts = pathRelative(rootAbs, resolve(rootAbs, entryName)).split(sep).filter((s) => s.length > 0)
  let cur = rootAbs
  for (const part of parts) {
    cur = join(cur, part)
    let st
    try {
      st = await lstat(cur)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    if (st.isSymbolicLink()) {
      throw new Error(
        `Archive entry ${JSON.stringify(entryName)} refused: it goes through the symlink ${JSON.stringify(pathRelative(rootAbs, cur))}`,
      )
    }
  }
}

const MAX_SYMLINK_FOLLOWS = 40

/**
 * Review row 18 F2: rezolvarea REALA a unui symlink in folderul extras -
 * componentele care sunt ele insele symlink-uri pe disc se urmeaza (cel mult
 * 40), iar daca vreun pas iese din folder, symlink-ul e refuzat. Target-urile
 * absolute sunt refuzate (dupa rename ar indica folderul temporar sters).
 */
async function assertSymlinkResolvesInside(root: string, linkPath: string): Promise<void> {
  const rootAbs = resolve(root)
  const rel = pathRelative(rootAbs, linkPath)
  const refuse = (why: string): Error =>
    new Error(`Archive symlink ${JSON.stringify(rel)} refused: ${why}`)
  let follows = 0
  const split = (t: string): string[] => t.split(/[/\\]+/)
  const first = await readlink(linkPath)
  if (isAbsolute(first) || /^[a-zA-Z]:/.test(first)) throw refuse(`its target ${JSON.stringify(first)} is absolute`)
  let cur = dirname(linkPath)
  const queue = split(first)
  while (queue.length > 0) {
    const part = queue.shift() as string
    if (part === '' || part === '.') continue
    if (part === '..') {
      cur = dirname(cur)
      if (!isInside(rootAbs, cur)) throw refuse('its target leaves the extraction folder')
      continue
    }
    const next = join(cur, part)
    if (!isInside(rootAbs, next)) throw refuse('its target leaves the extraction folder')
    let st
    try {
      st = await lstat(next)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') {
        cur = next
        continue
      }
      throw e
    }
    if (st.isSymbolicLink()) {
      if (++follows > MAX_SYMLINK_FOLLOWS) throw refuse('too many levels of symbolic links')
      const t = await readlink(next)
      if (isAbsolute(t) || /^[a-zA-Z]:/.test(t)) throw refuse(`it goes through a symlink with the absolute target ${JSON.stringify(t)}`)
      queue.unshift(...split(t))
      continue // un target relativ se rezolva din directorul symlink-ului (cur)
    }
    cur = next
  }
}

/** Dupa extragere (tar si zip): fiecare symlink din folder trebuie sa ramana, real, in el. */
export async function auditSymlinks(root: string, dir: string = root): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isSymbolicLink()) {
      await assertSymlinkResolvesInside(root, p)
    } else if (e.isDirectory()) {
      await auditSymlinks(root, p)
    }
  }
}
