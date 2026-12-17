/**
 * Row 67: the electron wiring of the update service: the install facts of
 * this copy, the real (or, in hidden test mode, stubbed) OS operations and
 * the update:* IPC channels. The renderer can only ask check, download,
 * install, cancel and open (the asset or the release page, URL chosen
 * here); every path and URL stays in main.
 */
import { app, ipcMain, BrowserWindow } from 'electron'
import { accessSync, constants as fsc, existsSync, promises as fs } from 'node:fs'
import { RM_RETRY, renameRetry } from '../../../lib/fsRetry'
import { spawn, execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { firstCheckDelayFromEnv, installKindFor, updateEndpointFromEnv, type UpdateStatus } from '../../../../shared/updateCheck'
import { UpdateService } from './service'
import { cleanupMacBackup, type InstallOps } from './install'

/** The .app bundle of an execPath ('' outside one). */
function macBundleOf(execPath: string): string {
  const i = execPath.indexOf('.app/Contents/')
  return i < 0 ? '' : execPath.slice(0, i + 4)
}

function writable(p: string): boolean {
  try {
    accessSync(p, fsc.W_OK)
    return true
  } catch {
    return false
  }
}

/** The update log: one line per step in <userData>/updates/update.log (no
    secrets: versions, file names, reasons). Kept under 256 KB. */
let logFile = ''

/** Row 85 (F23): one append at a time, in call order; the 256 KB rollover
    (stat, rename) can no longer race another line's append. idle()
    resolves once every queued line landed (the unit gate). */
export function createUpdateLog(getFile: () => string, maxBytes = 256 * 1024): ((msg: string) => void) & { idle: () => Promise<void> } {
  let chain: Promise<void> = Promise.resolve()
  const write = (msg: string): void => {
    const file = getFile()
    if (!file) return
    const line = `${new Date().toISOString()} ${msg}\n`
    chain = chain.then(async () => {
      try {
        await fs.mkdir(dirname(file), { recursive: true })
        const st = await fs.stat(file).catch(() => null)
        if (st && st.size > maxBytes) await fs.rename(file, file + '.1').catch(() => undefined)
        await fs.appendFile(file, line)
      } catch {
        /* logging never breaks an update */
      }
    })
  }
  return Object.assign(write, { idle: () => chain })
}

const log = createUpdateLog(() => logFile)

function realOps(): InstallOps {
  return {
    copyFile: (a, b) => fs.copyFile(a, b),
    chmod: (p, m) => fs.chmod(p, m),
    rename: (a, b) => renameRetry(a, b),
    rm: (p) => fs.rm(p, { recursive: true, force: true, ...RM_RETRY }),
    mkdtemp: (p) => fs.mkdtemp(p),
    readdir: (p) => fs.readdir(p),
    writeFile: (p, d) => fs.writeFile(p, d),
    run: (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      })
    }),
    spawnDetached: (cmd, args) => {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      child.unref()
    },
    relaunch: (opts) => app.relaunch(opts),
    // 0.1.3 (owner, macOS): 'Restart' after an update left purr open. The
    // normal quit runs first (saves, stops engines, at most ~10 s); if the
    // app is still alive after 15 s it exits, so the relaunched copy is
    // never blocked by the old one.
    quit: () => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.close()
      app.quit()
      setTimeout(() => app.exit(0), 15_000).unref()
    },
    log,
  }
}

/** Hidden test mode: the file steps are real (the runtime suite points
    APPIMAGE at a fake file inside its private HOME), but nothing is
    executed, relaunched or quit: those calls are recorded instead. */
const testCalls: Array<{ op: string; args: unknown[] }> = []
function testOps(): InstallOps {
  const real = realOps()
  return {
    ...real,
    run: async (cmd, args) => { testCalls.push({ op: 'run', args: [cmd, ...args] }); return { code: 1, stdout: '', stderr: '' } },
    spawnDetached: (cmd, args) => { testCalls.push({ op: 'spawnDetached', args: [cmd, ...args] }) },
    relaunch: (opts) => { testCalls.push({ op: 'relaunch', args: [opts] }) },
    quit: () => { testCalls.push({ op: 'quit', args: [] }) },
  }
}

let service: UpdateService | null = null

/** Builds the service, registers update:* and starts the schedule. */
export function initUpdates(opts: {
  enabled: () => boolean
  openExternal: (url: string) => boolean
  testMode: boolean
}): UpdateService {
  const env = process.env as Record<string, string | undefined>
  const execPath = process.execPath
  const macBundle = process.platform === 'darwin' ? macBundleOf(execPath) : ''
  const kind = installKindFor({
    platform: process.platform,
    appImage: env['APPIMAGE'],
    execPath,
    hasNsisUninstaller: process.platform === 'win32' && existsSync(join(dirname(execPath), `Uninstall ${app.getName()}.exe`)),
    macBundle,
    macBundleWritable: macBundle !== '' && writable(macBundle) && writable(dirname(macBundle)),
    packaged: app.isPackaged,
  })
  const ep = updateEndpointFromEnv(env)
  const workDir = join(app.getPath('userData'), 'updates')
  logFile = join(workDir, 'update.log')
  const ops = opts.testMode ? testOps() : realOps()
  const svc = new UpdateService({
    current: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    installKind: kind,
    endpoint: ep.url,
    loopbackTest: ep.loopbackTest,
    firstDelayMs: firstCheckDelayFromEnv(env),
    workDir,
    enabled: opts.enabled,
    push: (s: UpdateStatus) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('update:status', s)
    },
    ops,
    runningAppImage: env['APPIMAGE'] ?? '',
    macBundle,
  })
  service = svc
  if (process.platform === 'darwin' && !opts.testMode) {
    void cleanupMacBackup(workDir, { rm: ops.rm, readFile: (p) => fs.readFile(p, 'utf8') })
  }

  ipcMain.handle('update:status', () => svc.getStatus())
  ipcMain.handle('update:check', () => svc.checkNow())
  ipcMain.handle('update:download', () => svc.download())
  ipcMain.handle('update:cancel', () => svc.cancel())
  ipcMain.handle('update:install', () => svc.install())
  ipcMain.handle('update:open', (_ev, which: unknown) => opts.openExternal(svc.externalUrl(which === 'release' ? 'release' : 'download')))
  if (opts.testMode) ipcMain.handle('update:test-calls', () => structuredClone(testCalls))
  svc.start()
  return svc
}

/** The settings changed: the switch is applied at once. */
export function applyUpdateSetting(on: boolean): void {
  service?.setEnabled(on)
}

/** At quit: timers and requests stop. */
export function stopUpdates(): void {
  service?.stop()
}
