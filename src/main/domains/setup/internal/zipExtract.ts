/* Refactor C2: zip extraction through the OS tool (no shell), moved verbatim from archive.ts. */
import { execFile } from 'node:child_process'
import { type ExecFileImpl, type ExecResult, type Platform, assertSafeEntryPath, auditSymlinks } from './archiveRules'

/* ================= zip prin tool-ul OS (fara shell) ================= */

function zipToolCommands(
  platform: Platform,
  archivePath: string,
  destDir: string,
): { list: [string, string[]]; extract: [string, string[]] } {
  if (platform === 'win32') {
    // bsdtar, inclus in Windows 10 1803+ (plan §4.3)
    return {
      list: ['tar.exe', ['-tf', archivePath]],
      extract: ['tar.exe', ['-xf', archivePath, '-C', destDir]],
    }
  }
  if (platform === 'darwin') {
    return {
      // tar-ul macOS e bsdtar: poate lista zip; extragere cu ditto (plan §4.3)
      list: ['tar', ['-tf', archivePath]],
      extract: ['ditto', ['-x', '-k', archivePath, destDir]],
    }
  }
  return {
    list: ['unzip', ['-Z', '-1', archivePath]],
    extract: ['unzip', ['-q', '-o', archivePath, '-d', destDir]],
  }
}

export async function extractZipInto(
  destDir: string,
  archivePath: string,
  platform: Platform,
  exec: ExecFileImpl,
  label: string,
): Promise<void> {
  const cmds = zipToolCommands(platform, archivePath, destDir)
  const listed = await exec(cmds.list[0], cmds.list[1])
  if (!listed.ok) {
    const detail = listed.stderr.trim() || listed.stdout.trim() || 'the list tool failed'
    throw new Error(`Could not list ${label}: ${detail}`)
  }
  // §4.3: listarea se verifica INAINTE de extragere
  const names = listed.stdout
    .split('\n')
    .map((s) => s.replace(/\r$/, ''))
    .filter((s) => s.length > 0)
  for (const name of names) {
    assertSafeEntryPath(name, destDir)
  }
  const extracted = await exec(cmds.extract[0], cmds.extract[1])
  if (!extracted.ok) {
    const detail = extracted.stderr.trim() || 'the extract tool failed'
    throw new Error(`Could not extract ${label}: ${detail}`)
  }
  // modul de listare arata doar numele; target-ul unui symlink e in datele
  // intrarii, deci regula "symlink-uri care escapa" se verifica dupa extragere
  await auditSymlinks(destDir)
}

export function defaultExec(cmd: string, args: string[]): Promise<ExecResult> {
  return new Promise((res) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      res({
        ok: !err,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (err ? String((err as Error).message) : ''),
      })
    })
  })
}
