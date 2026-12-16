/* ============================================================
   Row 62 part 2: the protected folders of the Computer-access
   home root.

   With 'Computer access' on, a session without a work folder
   runs the agent with the home folder as its root. The row
   names the folders that stay protected even in Bypass mode:
   ~/.ssh, ~/.gnupg, the browser profile folders, the
   password-manager/keyring folders and purr's own userData
   (purr-data.json, memory.json live there), plus whatever the
   user adds to the Settings 'Protected folders' list.

   The check is lexical (resolve + relative), like the rest of
   the safety domain: a path inside one of these folders is
   refused by EVERY file tool, in every permission mode, and
   refused as a shell working directory. The home root itself
   stays usable; only the listed folders (and what is below
   them) are off-limits.

   Pure: node builtins only, importable from
   scripts/test-agent-everywhere.mjs without electron.
   ============================================================ */
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** The folders that are always protected in the home-rooted session, per
    platform, plus purr's own userData on every platform. The row names
    ~/.ssh, ~/.gnupg, the browser profile folders and the
    password-manager/keyring folders; the platform lists cover the usual
    locations on each OS. */
export function defaultProtectedFolders(homeDir: string, userDataDir: string, platform: string): string[] {
  const out: string[] = [
    join(homeDir, '.ssh'),
    join(homeDir, '.gnupg'),
  ]
  if (platform === 'win32') {
    // Chromium and Edge keep their profiles (cookies, logins) under AppData
    out.push(join(homeDir, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'))
    out.push(join(homeDir, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'))
    out.push(join(homeDir, 'AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'User Data'))
    // Firefox keeps its profiles (logins, cookies) under AppData
    out.push(join(homeDir, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles'))
    // Windows credentials and DPAPI keys; password-manager data
    out.push(join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Credentials'))
    out.push(join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Protect'))
    out.push(join(homeDir, 'AppData', 'Local', 'Microsoft', 'Credentials'))
    out.push(join(homeDir, 'AppData', 'Roaming', 'Bitwarden'))
    out.push(join(homeDir, 'AppData', 'Local', '1Password'))
  } else if (platform === 'darwin') {
    out.push(join(homeDir, 'Library', 'Safari'))
    out.push(join(homeDir, 'Library', 'Keychains'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Chromium'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Mozilla', 'Firefox'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Firefox'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Microsoft Edge'))
    out.push(join(homeDir, 'Library', 'Application Support', 'BraveSoftware'))
    out.push(join(homeDir, 'Library', 'Application Support', 'Bitwarden'))
    out.push(join(homeDir, 'Library', 'Group Containers', '2BUA8C4S2C.com.1password'))
    out.push(join(homeDir, '.password-store'))
  } else {
    out.push(join(homeDir, '.config', 'google-chrome'))
    out.push(join(homeDir, '.config', 'chromium'))
    out.push(join(homeDir, '.config', 'microsoft-edge'))
    out.push(join(homeDir, '.config', 'BraveSoftware'))
    out.push(join(homeDir, '.config', 'vivaldi'))
    out.push(join(homeDir, '.config', 'opera'))
    out.push(join(homeDir, '.mozilla', 'firefox'))
    out.push(join(homeDir, 'snap', 'firefox'))
    out.push(join(homeDir, 'snap', 'chromium'))
    out.push(join(homeDir, '.var', 'app', 'org.mozilla.firefox'))
    out.push(join(homeDir, '.var', 'app', 'com.google.Chrome'))
    out.push(join(homeDir, '.var', 'app', 'org.chromium.Chromium'))
    out.push(join(homeDir, '.local', 'share', 'kwalletd'))
    out.push(join(homeDir, '.config', 'Bitwarden'))
    out.push(join(homeDir, '.config', '1Password'))
    out.push(join(homeDir, '.pki'))
    out.push(join(homeDir, '.local', 'share', 'keyrings'))
    out.push(join(homeDir, '.password-store'))
  }
  // purr's own data folder: purr-data.json and memory.json live there
  out.push(userDataDir)
  return out
}

/** Row 62 review: the comparison form of a path. macOS and Windows file
    systems are case-insensitive by default (~/.SSH is ~/.ssh there) and
    macOS stores names decomposed, so both sides are NFC-normalized and, on
    those platforms, lower-cased before the containment test. */
function comparable(p: string, caseInsensitive: boolean): string {
  const abs = resolve(p).normalize('NFC')
  return caseInsensitive ? abs.toLowerCase() : abs
}

/** Case-insensitive file systems by default (macOS, Windows). */
export const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

/** p is one of the protected folders or lies inside one (lexical, after
    resolve; case-folded on macOS and Windows). Relative or empty p is never
    protected (callers resolve first; a non-absolute path fails containment
    elsewhere). */
export function isProtectedPath(p: string, protectedPaths: readonly string[], caseInsensitive: boolean = CASE_INSENSITIVE_FS): boolean {
  if (typeof p !== 'string' || !isAbsolute(p)) return false
  const abs = comparable(p, caseInsensitive)
  for (const pp of protectedPaths) {
    if (typeof pp !== 'string' || pp.trim() === '' || !isAbsolute(pp.trim())) continue
    const root = comparable(pp.trim(), caseInsensitive)
    const rel = relative(root, abs)
    // '' = the folder itself; a relative path that is not '..' = inside it
    if (rel === '') return true
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return true
  }
  return false
}

/** Row 62 review: the protected folders that apply below a root. A folder
    the user chose INSIDE a protected folder (picked ~/.ssh itself, or a
    folder under it) keeps working: the entries that contain the root are
    dropped; every entry strictly below the root (or unrelated to it) stays.
    So a root at or above home (Computer access, a project at ~) never
    reaches ~/.ssh, purr's userData or the user's list. */
export function protectedBelowRoot(root: string, protectedPaths: readonly string[], caseInsensitive: boolean = CASE_INSENSITIVE_FS): string[] {
  if (typeof root !== 'string' || !isAbsolute(root)) return [...protectedPaths]
  return protectedPaths.filter((pp) => !isProtectedPath(root, [pp], caseInsensitive))
}

/** Row 62 review: an approval of `root` does not reach `p` when a protected
    folder lies between them (contains p but not the root). */
export function crossesProtected(root: string, p: string, protectedPaths: readonly string[], caseInsensitive: boolean = CASE_INSENSITIVE_FS): boolean {
  return isProtectedPath(p, protectedBelowRoot(root, protectedPaths, caseInsensitive), caseInsensitive)
}

/** The full protected list of the home root: the platform defaults plus the
    user's additions (absolute only, resolved, deduped, defaults first). */
export function buildProtectedList(
  homeDir: string,
  userDataDir: string,
  platform: string,
  userExtra: readonly string[]
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const candidates: string[] = [...defaultProtectedFolders(homeDir, userDataDir, platform)]
  if (Array.isArray(userExtra)) candidates.push(...userExtra)
  for (const p of candidates) {
    if (typeof p !== 'string') continue
    const trimmed = p.trim()
    if (!trimmed) continue
    if (!isAbsolute(trimmed)) continue
    const abs = resolve(trimmed)
    if (seen.has(abs)) continue
    seen.add(abs)
    out.push(abs)
  }
  return out
}

/** Row 62 review: the shell half of the protected folders. run_shell and
    start_process spawn without a shell, so `~`, `$HOME` and globs are not
    expanded by anyone; an argv entry (or the value after `--opt=`, or a word
    of an inline script such as `bash -c "..."`) that names a path inside a
    protected folder, resolved against the cwd, is refused before the spawn
    in every permission mode. Best effort: a program can still build such a
    path at run time (a script, a glob inside `bash -c`); the confirmation
    card (Ask, Auto-accept edits) is the real gate for the shell. Paths
    inside `allowed` (the run's enabled skill folders) pass. Returns the
    offending argv entry, or null. */
export function argvProtectedHit(
  argv: readonly string[],
  cwd: string,
  protectedPaths: readonly string[],
  homeDir: string,
  allowed: readonly string[] = [],
  caseInsensitive: boolean = CASE_INSENSITIVE_FS,
): string | null {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  const list = protectedBelowRoot(cwd, protectedPaths, caseInsensitive)
  if (list.length === 0) return null
  const okRoots = allowed.filter((a) => typeof a === 'string' && isAbsolute(a))
  for (const raw of argv) {
    if (typeof raw !== 'string' || raw === '') continue
    const candidates = new Set<string>([raw])
    const eq = raw.indexOf('=')
    if (eq > 0) candidates.add(raw.slice(eq + 1))
    if (/[\s'"`;|&()<>=,:]/.test(raw)) for (const w of raw.split(/[\s'"`;|&()<>=,:]+/)) candidates.add(w)
    for (let c of candidates) {
      c = c.trim()
      if (c === '') continue
      if (c === '~' || c.startsWith('~/') || c.startsWith('~\\')) c = homeDir + c.slice(1)
      c = c.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, homeDir).replace(/^%USERPROFILE%(?=[\\/]|$)/i, homeDir)
      const abs = isAbsolute(c) ? resolve(c) : resolve(cwd, c)
      if (okRoots.length > 0 && isProtectedPath(abs, okRoots, caseInsensitive)) continue
      if (isProtectedPath(abs, list, caseInsensitive)) return raw
    }
  }
  return null
}
