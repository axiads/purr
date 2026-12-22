/* ============================================================
   Row 79 (O4): short retries for file operations Windows refuses for a
   moment because another process (an antivirus scan, the search indexer,
   a backup or sync client) has the file open.

   Facts this module relies on:
   - Microsoft, System Error Codes: ERROR_SHARING_VIOLATION (32) "The
     process cannot access the file because it is being used by another
     process.", ERROR_LOCK_VIOLATION (33), ERROR_ACCESS_DENIED (5). Node
     reports them as EBUSY / EPERM / EACCES.
   - Node.js fsPromises.rm: maxRetries "If an EBUSY, EMFILE, ENFILE,
     ENOTEMPTY, or EPERM error is encountered, Node.js will retry the
     operation with a linear backoff wait of retryDelay milliseconds longer
     on each try ... This option is ignored if the recursive option is not
     true." So a recursive rm gets RM_RETRY, a single-file rm or a rename
     goes through retryBusy().

   Only Windows retries: on Linux and macOS an open file can be renamed
   over or removed, so EPERM/EBUSY there is a real refusal and is reported
   at once (no added delay). Pure Node: importable from the unit tests.
   ============================================================ */
import { promises as fs } from 'node:fs'

/** The error codes a short wait may clear on Windows. */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** At most this many retries, waiting RETRY_STEP_MS, 2x, 3x ... (linear,
    like Node's own rm retry): 50+100+...+500 = 2750 ms in the worst case.
    A nominal 400 ms lock on a loaded Windows runner can outlast a shorter
    budget (the R10 cross-platform check), so the budget covers a few
    seconds of antivirus or indexer hold. */
export const RETRY_COUNT = 10
export const RETRY_STEP_MS = 50

/** The options a recursive fs.rm gets: Node retries EBUSY/EPERM itself on
    every OS (a removal that ends in EPERM on Linux was going to fail anyway). */
export const RM_RETRY = { maxRetries: RETRY_COUNT, retryDelay: RETRY_STEP_MS } as const

export interface RetryOptions {
  platform?: NodeJS.Platform
  /** test seam: the wait between tries */
  sleep?: (ms: number) => Promise<void>
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** True when `e` is a transient Windows refusal worth one more try. */
export function isBusyError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && BUSY_CODES.has(code)
}

/** Runs `op`; on Windows an EPERM/EBUSY/EACCES failure is tried again up to
    RETRY_COUNT times with a short linear wait. Any other error, the last
    failure, or any failure on another OS is thrown as is. */
export async function retryBusy<T>(op: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const platform = opts.platform ?? process.platform
  const sleep = opts.sleep ?? realSleep
  for (let attempt = 0; ; attempt++) {
    try {
      return await op()
    } catch (e) {
      if (platform !== 'win32' || attempt >= RETRY_COUNT || !isBusyError(e)) throw e
      await sleep(RETRY_STEP_MS * (attempt + 1))
    }
  }
}

/** fs.rename with the Windows retries. */
export function renameRetry(from: string, to: string, opts?: RetryOptions): Promise<void> {
  return retryBusy(() => fs.rename(from, to), opts)
}

/** fs.rm with the retries on every path: a recursive removal gets Node's
    own maxRetries/retryDelay, a single file goes through retryBusy(). */
export function rmRetry(path: string, options: { recursive?: boolean; force?: boolean } = {}, opts?: RetryOptions): Promise<void> {
  if (options.recursive) return fs.rm(path, { ...options, ...RM_RETRY })
  return retryBusy(() => fs.rm(path, options), opts)
}
