/* ============================================================
   Row 57 part 5a (owner decision 2026-12-16): the containment
   test of the read channels, on the real file system.

   realPathWithin(root, abs) is true when `abs` lies inside
   `root` (or is the root itself) BOTH lexically and after
   resolving symlinks: realpath(abs) must stay inside
   realpath(root), so a symlink below the root that points
   out of it (work/link -> /etc) is an escape and is refused,
   while a root that is itself reached through a symlink
   (the user picked ~/docs -> /data/docs) still works. A
   path that does not exist cannot be resolved: it passes
   only when it is lexically inside and no existing segment
   below the root is a symlink (noSymlinkBelow, row 40); the
   read that follows then fails on its own. Node built-ins
   only; never throws.
   ============================================================ */
import { promises as fs } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { noSymlinkBelow } from './guards'

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

async function real(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p)
  } catch {
    return null
  }
}

/** The first path segment of `abs` below `root` ('' for the root itself). */
export function firstSegmentBelow(root: string, abs: string): string {
  const rel = relative(resolve(root), resolve(abs))
  return rel === '' ? '' : (rel.split(sep)[0] ?? '')
}

export async function realPathWithin(root: string, abs: string): Promise<boolean> {
  if (typeof root !== 'string' || typeof abs !== 'string' || !isAbsolute(root) || !isAbsolute(abs)) return false
  const r = resolve(root)
  const a = resolve(abs)
  if (!inside(r, a)) return false
  const realRoot = (await real(r)) ?? r
  const realAbs = await real(a)
  if (realAbs === null) return noSymlinkBelow(r, a, { subtree: false })
  return inside(realRoot, realAbs)
}
