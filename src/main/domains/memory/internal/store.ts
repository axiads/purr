/**
 * Persistenta locala (schema v3, M5 + row 02): sesiunile, istoricul, folderul
 * de lucru, preferintele, setarile si proiectele se salveaza intr-un singur
 * JSON in app.getPath('userData'): { version, sessions, settings, projects,
 * migrations, ... }. Scrierea ramane atomica (temp + rename) ca un crash sa
 * nu lase jumatati de fisier. Fisierul v1 (fara version / settings) este
 * migrat la pornire, cu sesiunile intacte; un fisier corupt cade pe
 * default-uri, niciodata un crash la boot. SQLite este refuzat expres (zero
 * runtime dependencies).
 */
import { app } from 'electron'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { systemSecretStorage } from '../../../lib/secretStorage'
import { encodeSettingsSecrets, decodeSettingsSecrets } from './settingsSecrets'
import { writeFileAtomic } from '../../../lib/atomicWrite'
import type { PersistedState, Project, WindowBounds } from '../../../../shared/contracts/types'
import { applyLegacyConfirm, defaultsCopy, mergeSettingsSecrets, migratePermMode, normalizeSettings, type Settings } from '../../../../shared/settings'
import { type Approvals, MAX_APPROVED_FILES, MAX_APPROVED_ROOTS, MIGRATION_APPROVALS, emptyApprovals, migrateApprovals, normalizeApprovals, pruneApprovals, setProtectedProvider, stateRefs } from './approvals'
import { buildProtectedList } from '../../safety/index'

export const SCHEMA_VERSION = 3
const MIGRATION_V1_V2 = 'v1-to-v2'
const MIGRATION_V2_V3 = 'v2-to-v3'

function storePath(): string {
  return join(app.getPath('userData'), 'purr-data.json')
}

/** Row 62 review: the protected folders, from main's own settings: the
    platform defaults (~/.ssh, ~/.gnupg, browser profiles, keyrings, purr's
    userData) plus the user's 'Protected folders' list. Every agent run, the
    approval record and the read/write gates use this one list. */
export function protectedFolders(): string[] {
  let userData = ''
  try {
    userData = app.getPath('userData')
  } catch {
    userData = ''
  }
  // an unknown userData ('') drops out of the list (buildProtectedList skips
  // empty entries); the other defaults still apply
  return buildProtectedList(homedir(), userData, process.platform, settingsCache.protectedFolders ?? [])
}
setProtectedProvider(protectedFolders)

/* Cache-ul de setari: main-ul e sursa de adevar, deci un store:save venit
   din renderer (care nu cunoaste setarile) nu le poate suprascrie.
   Row 02 (a): proiectele sunt mostenite de acest model: alt cache alimentat
   de loadState si de handler-ele projects:*, pe care saveState il scrie
   intotdeauna, ignorand orice projects din argumentul ei. */
let settingsCache: Settings = defaultsCopy()
let projectsCache: Project[] = []
let lastMigrations: string[] = []
let lastState: PersistedState | null = null
/* Row 59 part 2: main's own approval record (approvals.ts), a main-owned
   section like settings and projects: saveState always writes this cache
   and ignores any approvals in its argument, so store:save cannot add one. */
let approvalsCache: Approvals = emptyApprovals()
/** the record is pruned once per process, at its first successful load */
let approvalsPruned = false

/** Pastreaza doar intrarile bine formate din projects-ul din fisier (row 02). */
function normalizeProjects(raw: unknown): Project[] {
  if (!Array.isArray(raw)) return []
  const out: Project[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const p = item as Record<string, unknown>
    if (typeof p.id !== 'string' || !p.id) continue
    if (typeof p.rootFolder !== 'string' || !p.rootFolder) continue
    out.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name ? p.name : p.id,
      rootFolder: p.rootFolder,
      ...(typeof p.instructions === 'string' ? { instructions: p.instructions } : {}),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    })
  }
  return out
}

/**
 * Audit 55 zone 3 (F6): a file that parses but carries malformed sessions
 * (null entries, a session without an id or without messages) must not reach
 * the renderer, whose boot touches s.id / s.messages / m.steps unchecked and
 * would die on every launch. Entries that are not objects with a string id
 * are dropped; messages/files default to [] and a run message gets steps [].
 * Every other field passes through untouched.
 */
export function normalizeSessions(raw: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const s = item as Record<string, unknown>
    if (typeof s.id !== 'string' || !s.id) continue
    const messages = Array.isArray(s.messages)
      ? s.messages
          .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && !Array.isArray(m))
          .map((m) => (m.kind === 'run' && !Array.isArray(m.steps) ? { ...m, steps: [] } : m))
      : []
    out.push({
      ...s,
      title: typeof s.title === 'string' ? s.title : 'New session',
      files: Array.isArray(s.files) ? s.files.filter((f) => typeof f === 'string') : [],
      messages,
      workFolder: typeof s.workFolder === 'string' ? s.workFolder : null,
    })
  }
  return out
}

/* Audit 55 zone 3 (F8): every saveState bumps this; a loadState whose read
   began before a save landed must not roll lastState and the caches back
   to the older file. */
let saveGeneration = 0

/**
 * Citeste si migreaza fisierul de date. Intoarce null cand lipseste sau e
 * corupt (renderer-ul seamana atunci sesiunile demo); migrarea v1 -> v2 e
 * scrisa inapoi pe disc, ca urmatoarea pornire sa inceapa deja din v2.
 */
/** 0.1.4 (owner 2026-12-17): Computer access is on by default, so a profile
    whose switch is on (a fresh one included) holds the home root in its
    approval record without the user ever flipping the switch; the switch
    stays the only thing that approves home (off: nothing is added). */
function switchHomeApproved(a: Approvals, settings: Settings): Approvals {
  if (settings.computerAccess !== true) return a
  const home = homedir()
  if (!isAbsolute(home) || a.roots.includes(home)) return a
  return normalizeApprovals({ ...a, roots: [...a.roots, home] })
}

/* Row 85 (F06): a data file that exists but cannot be read (EPERM/EBUSY
   from an antivirus or backup tool, EMFILE, EIO) is neither missing nor
   corrupt. The caches keep what they hold and no save may overwrite the
   file until it reads again: the reset-to-defaults branch would otherwise
   let the next save wipe the settings and every folder approval.
   readBlocked names the error; bootBlocked marks a block that happened
   before any good read in this process (the renderer then seeded a fresh
   state, which must never land over the real file: refused until restart). */
/* owner 2026-12-18: the window geometry, main-owned like projects: a
   renderer store:save never carries it, so the cache (not the payload) is
   what saveState writes back. */
let windowBoundsCache: WindowBounds | null = null

/** A stored geometry is trusted only when it is finite and sane; anything
    else (old files, hand-edited fields) falls to null = the default size. */
export function normalizeWindowBounds(v: unknown): WindowBounds | null {
  if (!v || typeof v !== 'object') return null
  const b = v as Record<string, unknown>
  if (![b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null
  if ((b.width as number) < 400 || (b.height as number) < 300) return null
  return { x: b.x as number, y: b.y as number, width: b.width as number, height: b.height as number, maximized: b.maximized === true }
}

/** The geometry to restore at the next start (null = the default size). */
export function getWindowBounds(): WindowBounds | null {
  return windowBoundsCache
}

/** Main writes the geometry on window close; the next start restores it. */
export async function setWindowBounds(b: WindowBounds | null): Promise<void> {
  await ensureLoaded()
  windowBoundsCache = b
  await saveState(baseState())
}

let readBlocked: string | null = null
let bootBlocked = false
const READ_RETRY_DELAYS_MS = [50, 150, 400]

async function readStoreFile(): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.readFile(storePath(), 'utf8')
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || attempt >= READ_RETRY_DELAYS_MS.length) throw e
      await new Promise((r) => setTimeout(r, READ_RETRY_DELAYS_MS[attempt]))
    }
  }
}

export async function loadState(): Promise<PersistedState | null> {
  // F8: a write already queued lands before the read; a save that starts
  // while the read is in flight wins over what the read returns
  const generation = saveGeneration
  await writeChain
  let raw: string
  try {
    raw = await readStoreFile()
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      // row 85 (F06): unreadable, not missing: keep the caches, refuse saves
      readBlocked = typeof code === 'string' ? code : 'read error'
      if (lastState === null) bootBlocked = true
      return lastState
    }
    raw = ''
  }
  readBlocked = null
  let parsed: unknown
  try {
    if (raw === '') throw new Error('missing')
    parsed = JSON.parse(raw)
  } catch {
    if (saveGeneration !== generation) { await writeChain; return lastState }
    // lipseste sau e corupt: default-uri, boot-ul nu trebuie sa moara
    settingsCache = defaultsCopy()
    projectsCache = []
    lastMigrations = []
    // row 59 part 2: a fresh (or unreadable) profile has nothing to approve
    approvalsCache = switchHomeApproved(emptyApprovals(), settingsCache)
    approvalsPruned = true
    lastState = null
    return null
  }
  if (saveGeneration !== generation) { await writeChain; return lastState }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as PersistedState).sessions)) {
    settingsCache = defaultsCopy()
    projectsCache = []
    lastMigrations = []
    // row 59 part 2: a fresh (or unreadable) profile has nothing to approve
    approvalsCache = switchHomeApproved(emptyApprovals(), settingsCache)
    approvalsPruned = true
    lastState = null
    return null
  }
  const src = parsed as PersistedState & Record<string, unknown>
  // A locked keyring or corrupt ciphertext must never reset a profile to
  // defaults and let an autosave replace the only copy of its credentials.
  try {
    src.settings = await decodeSettingsSecrets(src.settings, systemSecretStorage) as Settings
  } catch (error) {
    readBlocked = 'secure credential storage'
    // at boot there is nothing good in memory: main shows the error and
    // quits. Later (lastState from a good read) the caches stay and the
    // callers, which rely on loadState not throwing, get them; saveState
    // still cannot write plaintext (the encode refuses a locked keyring).
    if (lastState !== null) return lastState
    bootBlocked = true
    throw error
  }
  if (saveGeneration !== generation) { await writeChain; return lastState }
  const fileVersion = typeof src.version === 'number' ? src.version : 1
  lastMigrations = Array.isArray(src.migrations)
    ? src.migrations.filter((m): m is string => typeof m === 'string')
    : []
  // row 58 part 2: a file from before the global permission mode starts it
  // from the session that was active (its old per-session mode)
  settingsCache = normalizeSettings(migratePermMode(src.settings, src.sessions, src.currentId))
  windowBoundsCache = normalizeWindowBounds(src.windowBounds)
  projectsCache = normalizeProjects(src.projects)
  const migrated: PersistedState = {
    ...src,
    sessions: normalizeSessions(src.sessions),
    version: SCHEMA_VERSION,
    settings: settingsCache,
    projects: projectsCache,
    migrations: lastMigrations,
  }
  if (fileVersion < 2 && !lastMigrations.includes(MIGRATION_V1_V2)) {
    lastMigrations = [...lastMigrations, MIGRATION_V1_V2]
    migrated.migrations = lastMigrations
  }
  // v2-to-v3 (row 02): adauga doar projects; sesiunile, setarile si
  // currentId trec nemodificate, exact ca in ramura v1-to-v2.
  if (fileVersion < 3) {
    if (!Array.isArray(migrated.projects)) migrated.projects = []
    if (!lastMigrations.includes(MIGRATION_V2_V3)) {
      lastMigrations = [...lastMigrations, MIGRATION_V2_V3]
      migrated.migrations = lastMigrations
    }
  }
  // row 59 part 2: the approval record. A file from before row 59 (no
  // 'approvals-v1' marker) approves what it already references, exactly
  // once; afterwards only the record counts, pruned once per process. The
  // migration is not written back on its own (a v3 file is never rewritten
  // just for being read): the record and the marker land together with
  // main's next write of any kind, so the first state main writes, the
  // renderer's first store:save included, already carries the marker and
  // nothing it adds is ever migrated. Until then a re-read migrates the
  // same unchanged file to the same record.
  if (!lastMigrations.includes(MIGRATION_APPROVALS)) {
    approvalsCache = migrateApprovals(migrated, normalizeApprovals(src.approvals))
    lastMigrations = [...lastMigrations, MIGRATION_APPROVALS]
    migrated.migrations = lastMigrations
  } else {
    approvalsCache = normalizeApprovals(src.approvals)
    if (!approvalsPruned) approvalsCache = pruneApprovals(approvalsCache, migrated)
  }
  approvalsPruned = true
  approvalsCache = switchHomeApproved(approvalsCache, settingsCache)
  migrated.approvals = approvalsCache
  if (fileVersion < SCHEMA_VERSION) {
    try {
      await saveState(migrated)
    } catch {
      // discul nu poate fi scris: servim oricum starea migrata din memorie
    }
  }
  lastState = migrated
  return migrated
}

/* Scrierile se fac una dupa alta: doua salvari simultane (de ex. un settings:set
   si un store:save, sau doua settings:set) ar folosi acelasi fisier temp, iar
   rename-ul celei de-a doua ar esua cu ENOENT. In coada, ultima chemata castiga. */
let writeChain: Promise<void> = Promise.resolve()

/** Scriere atomica (temp + rename); version/settings/projects/migrations sunt ale main-ului. */
export async function saveState(state: PersistedState): Promise<void> {
  if (readBlocked !== null || bootBlocked) {
    // row 85 (F06): a block after a good read clears as soon as the file
    // reads again (the caches and the renderer's state came from that read);
    // a block at boot holds until restart
    if (!bootBlocked && (await readStoreFile().then(() => true, () => false))) readBlocked = null
    else throw new Error(`purr could not read its data file (${readBlocked ?? 'at start'}), so it is not overwriting it; restart purr when the file is readable again`)
  }
  // row 59 part 2: every file main writes carries the approvals marker, so a
  // state written from now on is never migrated (approved wholesale) again
  if (!lastMigrations.includes(MIGRATION_APPROVALS)) lastMigrations = [...lastMigrations, MIGRATION_APPROVALS]
  const out: PersistedState = {
    ...state,
    version: SCHEMA_VERSION,
    settings: settingsCache,
    // row 02 (a): cache-ul de proiecte se scrie intotdeauna; un store:save
    // venit din renderer (care nu cunoaste proiectele) nu il poate suprascrie.
    projects: projectsCache,
    migrations: lastMigrations,
    // row 59 part 2: main's approval record, never the argument's
    approvals: approvalsCache,
    // owner 2026-12-18: main-owned like the approvals and the projects
    windowBounds: windowBoundsCache,
  }
  saveGeneration++
  const file = storePath()
  const write = writeChain.then(async () => {
    const diskSettings = await encodeSettingsSecrets(out.settings, systemSecretStorage)
    const body = JSON.stringify({ ...out, settings: diskSettings }, null, 2)
    await fs.mkdir(join(file, '..'), { recursive: true })
    // audit 55 zone 3 (F14b/c): fsync before the rename, temp removed on failure
    await writeFileAtomic(file, body, 0o600)
    lastState = out
  })
  // o scriere esuata nu blocheaza coada; apelantul ei primeste totusi eroarea
  writeChain = write.catch(() => undefined)
  await write
}

/** Audit 55 zone 3 (F12) and zone 4 (F5): resolves once every store write
    queued so far has landed (never rejects); both quit holds in main wait on
    it, bounded, so the renderer's last save reaches disk. */
export function pendingStoreWrites(): Promise<void> {
  return settingsWriteChain.then(() => writeChain)
}

/* Audit 55 zone 3 (F7): before the first loadState, lastState is null and a
   settings/projects write would put sessions: [] over the real file. The
   file is read first; only a missing or unreadable file gives the minimal
   state. */
async function ensureLoaded(): Promise<void> {
  if (!lastState) await loadState()
}

function baseState(): PersistedState {
  return (
    lastState ?? {
      version: SCHEMA_VERSION,
      theme: 'dark',
      selectedModel: null,
      currentId: null,
      sessions: [],
    }
  )
}

/** Row 57 part 5a: the last known persisted state without a disk read
    when main already holds it (every saveState updates it; main is the
    file's only writer), else a loadState. The read gate asks it on every
    gated read, so it must stay cheap. Never throws (loadState does not). */
export async function currentState(): Promise<PersistedState | null> {
  return lastState ?? (await loadState())
}

/** Setarile curente (cache-ul din memorie, alimentat de loadState / setSettings). */
export function getSettings(): Settings {
  return settingsCache
}

/** Proiectele curente (cache-ul din memorie, alimentat de loadState / projects:* handlers). */
export function getProjects(): Project[] {
  return projectsCache
}

/**
 * Inlocuieste cache-ul de proiecte si il persista peste ultima stare cunoscuta
 * (row 02 (a)). Il folosesc handler-ele projects:*; rendererul nu scrie
 * proiecte direct, iar setSettings ii pastra pe cele din cache.
 */
export async function setProjects(next: Project[]): Promise<void> {
  await ensureLoaded()
  projectsCache = next
  const base = baseState()
  await saveState({ ...base, projects: projectsCache })
}

/** Row 67: the listeners told after every settings save (the update check
    stops its requests at once when its switch goes off). */
const settingsListeners: Array<(s: Settings) => void> = []
export function onSettingsSaved(fn: (s: Settings) => void): void {
  settingsListeners.push(fn)
}

/**
 * Valideaza (normalizeSettings) si persista setarile primite de la IPC.
 * Scrierea se face peste ultima stare cunoscuta; daca store-ul nu a fost
 * inca citit, fisierul e citit intai (audit 55 F7); doar un fisier lipsa sau
 * corupt da starea minimala, cu sesiuni goale. Proiectele din
 * cache (row 02 (a)) sunt pastrate si de aceasta cale.
 */
let settingsWriteChain: Promise<unknown> = Promise.resolve()
export function setSettings(next: unknown): Promise<Settings> {
  const write = settingsWriteChain.then(() => persistSettings(next))
  settingsWriteChain = write.catch(() => undefined)
  return write
}

async function persistSettings(next: unknown): Promise<Settings> {
  await ensureLoaded()
  // row 62 part 2: the switch is THE main-side action that approves the home
  // root (row 59's record); the renderer only ever sends the boolean
  const prevComputerAccess = settingsCache.computerAccess
  // row 57 part 5b: the renderer never holds a stored key; an endpoint it
  // sends back without one keeps the key main has (same id, same target),
  // a new key arrives once as apiKey, clearKey removes it
  // row 59 part 1: the same for the Hugging Face token (hfToken once,
  // clearHfToken) and MCP env / headers (new values once, clearEnv /
  // clearHeaders by name; dropped when the server's target changes)
  // row 58 part 2: an old writer flipping only confirmDestructive still
  // moves the global permission mode
  const previousSettings = settingsCache
  settingsCache = normalizeSettings(mergeSettingsSecrets(applyLegacyConfirm(next, settingsCache), settingsCache))
  const base = baseState()
  try {
    await saveState({ ...base, settings: settingsCache })
  } catch (error) {
    settingsCache = previousSettings
    throw error
  }
  // row 62 part 2: turning Computer access on approves the home root once;
  // turning it off keeps the record (the start-of-process pruning drops it
  // while no session references it, approvals.ts stateRefs)
  if (settingsCache.computerAccess === true && prevComputerAccess !== true) {
    await recordApprovals({ roots: [homedir()] })
  } else if (settingsCache.computerAccess !== true && prevComputerAccess === true) {
    // row 62 review: turning the switch off takes the home root back at once
    // (not at the next start: the start-of-process pruning keeps a root that
    // holds any referenced folder, and most work folders lie under home);
    // kept only while a session or project uses home itself as its folder
    await revokeSwitchHome()
  }
  for (const fn of settingsListeners) {
    try { fn(settingsCache) } catch { /* a listener never breaks a save */ }
  }
  return settingsCache
}
/* ---------------- row 59 part 2: the approval record ---------------- */

/** Main's approval record (approvals.ts): the folders and files the user
    approved through a main-side action. Read-only for the callers. */
export function getApprovals(): Readonly<Approvals> {
  return approvalsCache
}

function boundedPush(list: string[], items: string[], max: number): boolean {
  let changed = false
  for (const p of items) {
    if (list.includes(p)) continue
    list.push(p)
    changed = true
  }
  if (list.length > max) list.splice(0, list.length - max)
  return changed
}

/**
 * Records approvals from a main-side user action (the folder dialog, the
 * open-files dialog, a drop the preload reports) and persists them over the
 * last known state. Only main's IPC handlers of those actions call it; no
 * renderer payload reaches it. Nothing new: no write.
 */
/** Row 62 review: the switch-off half of the home approval. */
async function revokeSwitchHome(): Promise<void> {
  const home = resolve(homedir())
  if (!approvalsCache.roots.includes(home)) return
  const refs = stateRefs(baseState())
  if (refs.folders.includes(home) || refs.extraFolders.includes(home)) return
  approvalsCache = { roots: approvalsCache.roots.filter((r) => r !== home), files: [...approvalsCache.files] }
  await saveState({ ...baseState() })
}

export async function recordApprovals(add: { roots?: readonly unknown[]; files?: readonly unknown[] }): Promise<void> {
  const n = normalizeApprovals({ roots: add.roots ?? [], files: add.files ?? [] })
  if (n.roots.length === 0 && n.files.length === 0) return
  await ensureLoaded()
  const next: Approvals = { roots: [...approvalsCache.roots], files: [...approvalsCache.files] }
  const rootsChanged = boundedPush(next.roots, n.roots, MAX_APPROVED_ROOTS)
  const filesChanged = boundedPush(next.files, n.files, MAX_APPROVED_FILES)
  if (!rootsChanged && !filesChanged) return
  approvalsCache = next
  await saveState({ ...baseState() })
}
