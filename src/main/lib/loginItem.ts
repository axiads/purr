/**
 * Row 84 part 1: the 'Open purr when you log in' setting, main side only
 * (the 0.1.4 settings UI is row 83). The setting is a plain settings key
 * (settings.openAtLogin, default off, src/shared/settings.ts); this module
 * turns it into the OS mechanism per platform. Everything OS-facing is
 * injected (platform, launch path, autostartDir, setLoginItemSettings) so
 * the unit tests run with a temporary HOME and never touch the real
 * ~/.config/autostart or the owner's profile.
 *
 * Verified contracts (read 2026-12-17):
 *  - Electron 45 (node_modules/electron/electron.d.ts 45.7.0 and
 *    docs/api/app.md on the 45-x-y branch): app.setLoginItemSettings and
 *    app.getLoginItemSettings are macOS and Windows only. Settings:
 *    openAtLogin (default false); type / serviceName (macOS); path, args,
 *    enabled, name (Windows; path defaults to process.execPath, args to []).
 *    getLoginItemSettings answers openAtLogin, and on macOS wasOpenedAtLogin
 *    ("true if the app was opened at login automatically") and status.
 *    openAsHidden / wasOpenedAsHidden were REMOVED (app.md changelog), so a
 *    macOS login launch carries no argument: purr reads wasOpenedAtLogin.
 *  - Desktop Application Autostart Specification
 *    (https://specifications.freedesktop.org/autostart/latest/): the
 *    autostart directories are $XDG_CONFIG_DIRS/autostart with
 *    $XDG_CONFIG_HOME first; the files follow the Desktop Entry
 *    Specification; Hidden=true means the file MUST be ignored (purr owns
 *    its file, so switching off deletes it instead of writing Hidden).
 *  - Desktop Entry Specification, "The Exec key"
 *    (https://specifications.freedesktop.org/desktop-entry/latest/exec-variables.html):
 *    an argument holding a reserved character (space, tab, newline, " ' \
 *    > < ~ | & ; $ * ? # ( ) `) is enclosed in double quotes, with " ` $ \
 *    preceded by a backslash; the general string escape (\\ for a
 *    backslash) is applied on top, and a literal % is written %%.
 *  - XDG Base Directory Specification
 *    (https://specifications.freedesktop.org/basedir-spec/latest/):
 *    $XDG_CONFIG_HOME unset or empty means $HOME/.config; a relative value
 *    is invalid and ignored.
 *  - AppImage (https://docs.appimage.org/packaging-guide/environment-variables.html):
 *    APPIMAGE is the "(Absolute) path to AppImage file"; process.execPath
 *    inside an AppImage is the temporary mount point, which changes on
 *    every run, so the autostart Exec uses APPIMAGE when it is set.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The flag the login launch carries (the Linux autostart Exec line and the
 * Windows login item args). purr honours it: it starts in the background
 * with no window until a dock click or the next launch (src/main/index.ts:
 * the second-instance handler creates the window then; macOS 'activate'
 * does the same for a dock click).
 */
export const HIDDEN_START_FLAG = '--hidden'

/**
 * True when this launch is the login launch: the flag on the command line
 * (Linux, Windows) or, on macOS, Electron's wasOpenedAtLogin (the only
 * login signal Electron 45 has there, see above).
 */
export function shouldStartHidden(argv: readonly string[], macWasOpenedAtLogin = false): boolean {
  return argv.includes(HIDDEN_START_FLAG) || macWasOpenedAtLogin === true
}

/**
 * The Linux autostart directory: $XDG_CONFIG_HOME/autostart, or
 * ~/.config/autostart when XDG_CONFIG_HOME is unset, empty or relative.
 * homeDir is injected so tests never resolve the real home.
 */
export function xdgAutostartDir(env: { XDG_CONFIG_HOME?: string | undefined }, homeDir: string): string {
  const raw = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : ''
  const base = raw.startsWith('/') ? raw : join(homeDir, '.config')
  return join(base, 'autostart')
}

/**
 * The program the Linux login launch starts: the AppImage file itself when
 * purr runs from one (APPIMAGE, absolute), else the executable.
 */
export function linuxLaunchPath(env: { APPIMAGE?: string | undefined }, execPath: string): string {
  const img = typeof env.APPIMAGE === 'string' ? env.APPIMAGE.trim() : ''
  return img.startsWith('/') ? img : execPath
}

/** The one desktop file purr owns in the autostart directory. */
export const AUTOSTART_FILE_NAME = 'purr.desktop'

/** Reserved characters of an Exec argument (the spec's list, above). */
const EXEC_RESERVED_RE = /["'\t\n\\&;<>|~*$?#()` ]/

/**
 * One Exec argument as it is written in the file: quoted when it holds a
 * reserved character (" ` $ \ backslash-escaped inside the quotes), then the
 * general string escape (every backslash doubled) and %% for a literal %.
 * A control character cannot be represented and is refused.
 */
export function encodeExecArg(arg: string): string {
  if (!arg || /[\u0000-\u001f\u007f]/.test(arg)) throw new Error('The program path cannot be written into an autostart file')
  const quoted = EXEC_RESERVED_RE.test(arg) ? `"${arg.replace(/["`$\\]/g, (m) => `\\${m}`)}"` : arg
  return quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%')
}

/**
 * The .desktop file content for the autostart directory. Type, Name and
 * Exec are the required keys (Desktop Entry Specification); the Exec runs
 * purr with the hidden-start flag.
 */
export function renderAutostartDesktopFile(launchPath: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=purr',
    'Comment=Open purr when you log in',
    `Exec=${encodeExecArg(launchPath)} ${HIDDEN_START_FLAG}`,
    'Terminal=false',
    '',
  ].join('\n')
}

export interface LoginItemDeps {
  /** process.platform ('darwin', 'win32', 'linux', ...) */
  platform: string
  /** what the login launch starts: process.execPath, or the AppImage file on Linux (linuxLaunchPath) */
  launchPath: string
  /** the Linux autostart directory (xdgAutostartDir); ignored elsewhere */
  autostartDir: string
  /** Electron app.setLoginItemSettings (darwin and win32 only) */
  setLoginItemSettings(settings: { openAtLogin: boolean; path?: string; args?: string[] }): void
}

export interface LoginItemResult {
  applied: boolean
  /** why the OS side could not be reached (plain words) */
  reason?: string
}

/**
 * Sync the OS login state with the setting. Idempotent: index.ts calls it at
 * start (the stored value wins) and after every settings save that changes
 * it. Never throws.
 */
export function applyLoginItem(enabled: boolean, deps: LoginItemDeps): LoginItemResult {
  try {
    if (deps.platform === 'darwin') {
      // macOS: openAtLogin only (path / args are Windows options)
      deps.setLoginItemSettings({ openAtLogin: enabled })
      return { applied: true }
    }
    if (deps.platform === 'win32') {
      // Windows: the Run entry starts the executable with --hidden; the same
      // path and args both ways, as getLoginItemSettings needs to compare
      deps.setLoginItemSettings({ openAtLogin: enabled, path: deps.launchPath, args: [HIDDEN_START_FLAG] })
      return { applied: true }
    }
    if (deps.platform === 'linux') {
      const file = join(deps.autostartDir, AUTOSTART_FILE_NAME)
      if (!enabled) {
        if (existsSync(file)) rmSync(file)
        return { applied: true }
      }
      const content = renderAutostartDesktopFile(deps.launchPath)
      mkdirSync(deps.autostartDir, { recursive: true })
      writeFileSync(file, content, 'utf8')
      return { applied: true }
    }
    return { applied: false, reason: `purr has no login item mechanism for platform '${deps.platform}'` }
  } catch (e) {
    return { applied: false, reason: e instanceof Error ? e.message : String(e) }
  }
}
