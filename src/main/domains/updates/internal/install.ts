/**
 * Row 67 (self-install): the per-platform install steps. They run only on
 * a file whose SHA-256 matched the release's SHA256SUMS.txt (service.ts
 * checks that before calling here) and only after the user clicked
 * 'Restart to update'. Every OS touch goes through InstallOps, so the unit
 * tests drive each path with stubs (scripts/test-update-check.mjs).
 *
 * - AppImage: the new file is copied next to the running AppImage as a
 *   temp file, chmod 755, then renamed over the running file (atomic on
 *   the same filesystem); relaunch with the AppImage path, quit.
 * - Windows (NSIS per-user install): the verified -setup.exe is spawned
 *   detached with `/S --updated --force-run` (electron-builder's assisted
 *   installer starts the app after a silent run only with --force-run,
 *   templates/nsis/installSection.nsh), then purr quits; the installer
 *   waits for the running purr to exit (allowOnlyOneInstallerInstance.nsh).
 * - macOS: the -mac-<arch>.zip is extracted with `ditto -x -k`, the new
 *   bundle must pass `codesign --verify --deep --strict` and carry the same
 *   Team ID as the running bundle (`codesign -dv`; an ad-hoc signature has
 *   none and is refused), then the running bundle moves to a backup next to
 *   it, the new one moves in, and purr relaunches. The backup is removed by
 *   the next start (cleanupMacBackup) once the new version runs.
 */
import { join, dirname, basename } from 'node:path'
import { parseTeamId } from '../../../../shared/updateCheck'

export interface InstallOps {
  copyFile(src: string, dest: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  rename(src: string, dest: string): Promise<void>
  rm(path: string): Promise<void>
  mkdtemp(prefix: string): Promise<string>
  readdir(path: string): Promise<string[]>
  writeFile(path: string, data: string): Promise<void>
  /** runs a command without a shell; resolves with its exit code and output */
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>
  /** spawns a detached process that outlives purr */
  spawnDetached(cmd: string, args: string[]): void
  relaunch(opts: { execPath?: string; args?: string[] }): void
  quit(): void
  log(msg: string): void
}

export class InstallError extends Error {}

const rand = (): string => Math.random().toString(36).slice(2, 10)

/** Replaces the running AppImage with the verified one and relaunches. */
export async function installAppImage(verified: string, runningAppImage: string, ops: InstallOps): Promise<void> {
  if (!runningAppImage) throw new InstallError('No running AppImage path')
  const tmp = join(dirname(runningAppImage), `.${basename(runningAppImage)}.update-${rand()}`)
  ops.log(`update: copying the verified AppImage next to ${basename(runningAppImage)}`)
  try {
    await ops.copyFile(verified, tmp)
    await ops.chmod(tmp, 0o755)
    await ops.rename(tmp, runningAppImage)
  } catch (e) {
    await ops.rm(tmp).catch(() => undefined)
    throw new InstallError(`Could not replace the AppImage: ${e instanceof Error ? e.message : String(e)}`)
  }
  ops.log('update: AppImage replaced, relaunching')
  ops.relaunch({ execPath: runningAppImage })
  ops.quit()
}

/** The arguments of the silent NSIS update run. */
export const NSIS_ARGS: readonly string[] = ['/S', '--updated', '--force-run']

/** Starts the verified NSIS installer silently and quits. */
export async function installNsis(verifiedSetup: string, ops: InstallOps): Promise<void> {
  if (!/-setup\.exe$/i.test(verifiedSetup)) throw new InstallError('Not an installer')
  ops.log('update: starting the silent installer')
  ops.spawnDetached(verifiedSetup, [...NSIS_ARGS])
  ops.quit()
}

/** The Team ID of a bundle (codesign -dv prints to stderr); null when unsigned or ad-hoc. */
export async function teamIdOf(bundle: string, ops: InstallOps): Promise<string | null> {
  const r = await ops.run('codesign', ['-dv', '--verbose=2', bundle])
  if (r.code !== 0) return null
  return parseTeamId(r.stderr + '\n' + r.stdout)
}

/** Extracts, verifies and swaps the macOS bundle, then relaunches. */
export async function installMac(verifiedZip: string, runningBundle: string, workDir: string, ops: InstallOps): Promise<void> {
  if (!runningBundle.endsWith('.app')) throw new InstallError('Not running from an .app bundle')
  const tmp = await ops.mkdtemp(join(workDir, 'extract-'))
  const cleanup = async (): Promise<void> => { await ops.rm(tmp).catch(() => undefined) }
  ops.log('update: extracting the verified zip with ditto')
  const unzip = await ops.run('ditto', ['-x', '-k', verifiedZip, tmp])
  if (unzip.code !== 0) { await cleanup(); throw new InstallError('Could not extract the update') }
  const apps = (await ops.readdir(tmp)).filter((n) => n.endsWith('.app'))
  if (apps.length !== 1) { await cleanup(); throw new InstallError('The update archive does not hold exactly one app') }
  const fresh = join(tmp, apps[0])
  ops.log('update: verifying the signature of the new app')
  const verify = await ops.run('codesign', ['--verify', '--deep', '--strict', fresh])
  if (verify.code !== 0) { await cleanup(); throw new InstallError('The new app failed the signature check; nothing was installed.') }
  const [newTeam, curTeam] = [await teamIdOf(fresh, ops), await teamIdOf(runningBundle, ops)]
  if (!newTeam || !curTeam || newTeam !== curTeam) {
    await cleanup()
    throw new InstallError('The new app is not signed by the same developer (Team ID) as this one; nothing was installed.')
  }
  const backup = join(dirname(runningBundle), `.${basename(runningBundle)}.backup-${rand()}`)
  // row 85 (F21): the backup marker is written BEFORE the swap, so a failed
  // write installs nothing; written after it, a failure left the bundle
  // replaced with no tracked backup, no cleanup and no relaunch
  const marker = join(workDir, 'mac-backup.json')
  try {
    await ops.writeFile(marker, JSON.stringify({ backup }))
  } catch (e) {
    await cleanup()
    throw new InstallError(`Could not record the backup of the running app; nothing was installed: ${e instanceof Error ? e.message : String(e)}`)
  }
  ops.log('update: swapping the app bundle')
  try {
    await ops.rename(runningBundle, backup)
  } catch (e) {
    await ops.rm(marker).catch(() => undefined)
    await cleanup()
    throw new InstallError(`Could not move the running app aside: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await moveOrCopy(fresh, runningBundle, ops)
  } catch (e) {
    await ops.rename(backup, runningBundle).catch(() => undefined)
    await ops.rm(marker).catch(() => undefined)
    await cleanup()
    throw new InstallError(`Could not move the new app in (the old one was restored): ${e instanceof Error ? e.message : String(e)}`)
  }
  await cleanup()
  ops.log('update: app bundle replaced, relaunching')
  ops.relaunch({})
  ops.quit()
}

/** rename, or `ditto src dest` when the two sit on different volumes. */
async function moveOrCopy(src: string, dest: string, ops: InstallOps): Promise<void> {
  try {
    await ops.rename(src, dest)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EXDEV') throw e
    const r = await ops.run('ditto', [src, dest])
    if (r.code !== 0) throw new InstallError('Could not copy the new app into place')
  }
}

/** At start: the backup of a finished macOS swap is removed (the new app runs). */
export async function cleanupMacBackup(workDir: string, ops: Pick<InstallOps, 'rm'> & { readFile(p: string): Promise<string> }): Promise<void> {
  const marker = join(workDir, 'mac-backup.json')
  let backup = ''
  try {
    const j = JSON.parse(await ops.readFile(marker)) as { backup?: unknown }
    backup = typeof j.backup === 'string' ? j.backup : ''
  } catch {
    return
  }
  if (/\.app\.backup-[a-z0-9]+$/.test(backup)) await ops.rm(backup).catch(() => undefined)
  await ops.rm(marker).catch(() => undefined)
}
