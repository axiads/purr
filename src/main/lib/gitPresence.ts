/* ============================================================
   Row 79 (O7): is git usable here, asked once, before any git call.

   macOS: /usr/bin/git exists on every Mac, but without the Command Line
   Tools it is only a stub, and Apple's "Installing the command-line tools"
   says: "On a fresh install of macOS, invoking any command in Xcode or the
   command-line tools package (such as git) from the command line prompts
   you to download and install the Command Line Tools for Xcode package."
   purr asks git for the status of every work folder, so opening a folder
   popped that system dialog. `xcode-select -p` prints the active developer
   directory (/Library/Developer/CommandLineTools for the package, or
   Xcode's) and fails when there is none, without any dialog; when it
   fails, git is treated as missing and never spawned.

   Every OS: a git that cannot be spawned (ENOENT) is missing too. The
   answer is cached; a "missing" answer is asked again after
   MISSING_RECHECK_MS, so installing git while purr runs is noticed.
   ============================================================ */
import { spawn } from 'node:child_process'

export const MISSING_RECHECK_MS = 15_000
const PROBE_TIMEOUT_MS = 5000

/** The probe seam: runs `file args` and resolves its exit code, or null
    when it could not be spawned (ENOENT) or timed out. */
export type ProbeRun = (file: string, args: string[]) => Promise<number | null>

const realProbe: ProbeRun = (file, args) =>
  new Promise((resolve) => {
    let done = false
    const finish = (v: number | null): void => {
      if (!done) {
        done = true
        resolve(v)
      }
    }
    try {
      const child = spawn(file, args, { shell: false, windowsHide: true, timeout: PROBE_TIMEOUT_MS, stdio: 'ignore' })
      child.on('error', () => finish(null))
      child.on('close', (code) => finish(typeof code === 'number' ? code : null))
    } catch {
      finish(null)
    }
  })

/** The decision itself (pure apart from the injected probe): on macOS the
    Command Line Tools (or Xcode) must be selected before git is run at all;
    then `git --version` must exit 0. */
export async function probeGit(platform: NodeJS.Platform, run: ProbeRun = realProbe): Promise<boolean> {
  if (platform === 'darwin') {
    const dev = await run('/usr/bin/xcode-select', ['-p'])
    if (dev !== 0) return false
  }
  return (await run('git', ['--version'])) === 0
}

let cached: { ok: boolean; at: number } | null = null
let inFlight: Promise<boolean> | null = null

/** True when git can be used; asked once (a missing git again after
    MISSING_RECHECK_MS). Every git caller awaits this first. */
export function gitAvailable(): Promise<boolean> {
  if (cached && (cached.ok || Date.now() - cached.at < MISSING_RECHECK_MS)) return Promise.resolve(cached.ok)
  if (inFlight) return inFlight
  inFlight = probeGit(process.platform)
    .then((ok) => {
      cached = { ok, at: Date.now() }
      return ok
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

/** Test seam: forget the cached answer. */
export function resetGitAvailable(): void {
  cached = null
  inFlight = null
}
