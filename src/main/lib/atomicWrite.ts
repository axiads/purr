/* ============================================================
   Audit 55 zone 3 (F14): crash-safe file writes.

   writeFileAtomic: temp file in the same directory, data fsynced before the
   rename (a power loss cannot leave a renamed but empty file), the temp file
   removed when anything fails (no .tmp leftovers in userData).

   writeUserFileAtomic: the same for the user's own files (agent edits,
   editor saves), with the cases where a rename would change the file in a
   way a plain write does not falling back to the plain in-place write: a
   symlink is followed (its target is written, the link stays), the mode is
   kept, and a file with other hard links or owned by another user, or a
   directory where no temp file can be created, is written in place.

   Pure Node module: no electron, importable from the scripts/ tests.
   ============================================================ */
import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { renameRetry } from './fsRetry'

function tempPathFor(file: string): string {
  return join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
}

async function writeTempSynced(tmp: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const fh = await fs.open(tmp, 'wx', mode)
  try {
    await fh.writeFile(data, typeof data === 'string' ? 'utf8' : undefined)
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/** temp + fsync + rename; the temp file never survives a failure. */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const tmp = tempPathFor(file)
  try {
    await writeTempSynced(tmp, data, mode)
    if (mode !== undefined) await fs.chmod(tmp, mode)
    // row 79 (O4): on Windows an antivirus or indexer holding the target
    // open makes the rename fail for a moment (EPERM/EBUSY): short retries
    await renameRetry(tmp, file)
  } catch (e) {
    await fs.unlink(tmp).catch(() => undefined)
    throw e
  }
}

/** The user-file variant (see the header for the in-place fallbacks). */
export async function writeUserFileAtomic(path: string, content: string): Promise<void> {
  let target = path
  try {
    target = await fs.realpath(path)
  } catch {
    /* a new file: written where it was asked */
  }
  let mode: number | undefined
  try {
    const st = await fs.stat(target)
    const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid
    if (!st.isFile() || st.nlink > 1 || st.uid !== uid) {
      await fs.writeFile(target, content, 'utf8')
      return
    }
    mode = st.mode & 0o7777
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  try {
    await writeFileAtomic(target, content, mode)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    // the directory refuses a temp file (but the file itself may be writable)
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      await fs.writeFile(target, content, 'utf8')
      return
    }
    throw e
  }
}
