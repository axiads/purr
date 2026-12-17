/**
 * Row 86 (strata-local-inventory): what a Strata install already holds on
 * disk, while the engine is off.
 *
 *  - The documented command (Strata docs/TERMINAL.md, 'Discover setup-written
 *    model run configs in an installation without loading the engine';
 *    docs/DEVELOPER_INTEGRATION_HANDOFF.md operation recipes):
 *    `strata models list --installed --output json`. It is read-only and
 *    launches no engine ('No import, copy, download, repair or engine launch
 *    occurs in these inventory and preview commands'), it scans only the
 *    top-level strata-*.json files of the install folders it knows, and it
 *    reports each config's component_status / missing files with the same
 *    read-only inventory `doctor` uses. Run through execFile (no shell), with
 *    the 15 s timeout of the other engine checks (ENGINE_CHECK_TIMEOUT_MS)
 *    and a bounded output buffer.
 *  - Defensive parsing: schema_version must be 1 and ok true; models[]
 *    entries need an id (name, source_config, component_status, missing[] and
 *    install_dir fall back to safe defaults); install_dirs[] is the list of
 *    other Strata installs the CLI knows. Anything else (unknown
 *    schema_version, ok false, a non-zero exit, a timeout, bad JSON) is no
 *    inventory: the caller logs a quiet note, never an error dialog.
 *  - The install_dirs[] of a known binary's inventory are other Strata
 *    installs: each <dir>/bin/strata that is an executable file counts as
 *    found, so a second install never needs picking by hand. purr never reads
 *    ~/.config/strata/settings.json ('installs' is undocumented and stale on
 *    real machines) and never scans the disk.
 */
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, win32 } from 'node:path'
import { ENGINE_CHECK_TIMEOUT_MS } from './installed'
import { strataPythonEnv } from './engineCommands'
import { binaryNames } from './engines'

/** One model of a Strata install's on-disk inventory. */
export interface StrataInventoryModel {
  id: string
  name: string
  sourceConfig: string
  /** 'present' when Strata found every required file; anything else means
   *  the pack is incomplete and `missing` names what is not there */
  componentStatus: string
  missing: string[]
  installDir: string
}

export interface StrataInventory {
  models: StrataInventoryModel[]
  /** the install folders the CLI knows (its own, the desktop app's and
   *  folders earlier installs remembered) */
  installDirs: string[]
}

/** The documented inventory command, as one argument list (no shell). */
export const STRATA_MODELS_LIST_ARGS = ['models', 'list', '--installed', '--output', 'json']

/** The output cap: discovery_limit is 128 models, but a missing-file list can
 *  be long; 4 MB is far past any real answer and still bounded. */
export const STRATA_MODELS_LIST_MAX_BUFFER = 4 * 1024 * 1024

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
}

/**
 * Parses the JSON of `strata models list --installed --output json`.
 * schema_version must be 1 and ok true; a model without an id is skipped
 * (the rest of the list still counts). Anything else: null (no inventory).
 */
export function parseStrataModelsList(raw: unknown): StrataInventory | null {
  if (!isPlainObject(raw)) return null
  if (raw['schema_version'] !== 1) return null
  if (raw['ok'] !== true) return null
  const models: StrataInventoryModel[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw['models'])) {
    for (const entry of raw['models']) {
      if (!isPlainObject(entry)) continue
      const id = entry['id']
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      models.push({
        id,
        name: typeof entry['name'] === 'string' && entry['name'] !== '' ? entry['name'] : id,
        sourceConfig: typeof entry['source_config'] === 'string' ? entry['source_config'] : '',
        // a config without a reported status is not nagged about: the real
        // CLI always reports one, and 'present' is the safe default
        componentStatus: typeof entry['component_status'] === 'string' ? entry['component_status'] : 'present',
        missing: stringArray(entry['missing']),
        installDir: typeof entry['install_dir'] === 'string' ? entry['install_dir'] : '',
      })
    }
  }
  return { models, installDirs: stringArray(raw['install_dirs']) }
}

/**
 * Runs `<binary> models list --installed --output json` (execFile, no shell)
 * with a timeout and a bounded buffer, and parses the answer. A non-zero
 * exit, a timeout, bad JSON or an unexpected schema: null (no inventory).
 */
export function runStrataModelsList(
  binary: string,
  timeoutMs: number = ENGINE_CHECK_TIMEOUT_MS,
  maxBuffer: number = STRATA_MODELS_LIST_MAX_BUFFER,
  installDir = '',
): Promise<StrataInventory | null> {
  try {
    if (!statSync(binary).isFile()) return Promise.resolve(null)
  } catch {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    execFile(
      binary,
      installDir ? [...STRATA_MODELS_LIST_ARGS, '--install-dir', installDir] : STRATA_MODELS_LIST_ARGS,
      // the same Python rule as start (a source checkout's .venv)
      { timeout: timeoutMs, windowsHide: true, maxBuffer, env: { ...process.env, ...strataPythonEnv(binary) } },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        try {
          resolve(parseStrataModelsList(JSON.parse(String(stdout))))
        } catch {
          resolve(null)
        }
      },
    )
  })
}

/**
 * Row 86 (3): the <dir>/bin/strata of each install folder of an inventory -
 * the candidate binaries of the other Strata installs. Detection checks each
 * with isExecutableFile; a non-existent or non-executable one is skipped.
 */
export function strataSiblingBinaries(inventory: StrataInventory, platform: 'linux' | 'win32' | 'darwin'): string[] {
  const name = binaryNames('strata', platform)[0]
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of inventory.installDirs) {
    const candidate = join(dir, 'bin', name)
    if (seen.has(candidate)) continue
    seen.add(candidate)
    out.push(candidate)
  }
  return out
}

/**
 * Owner 2026-12-17: the launch values of a run config Strata's setup wrote
 * (strata-<id>.json): the engine's own args (`--max-context`, `--kv`,
 * `--spec`) and the MTP keys docs/SETTINGS.md lists (`qwen4_mtp_mode`: auto
 * or on, no sidecar path = off; `drafting`). Read only, for display; a file
 * that cannot be read or parsed gives null.
 */
export function readStrataRunConfig(file: string): { file: string; context?: number; kv?: string; spec?: number; mtp?: string; drafting?: string } | null {
  if (!file) return null
  let raw: unknown
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > 1024 * 1024) return null
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!isPlainObject(raw)) return null
  const args = Array.isArray(raw['args']) ? raw['args'].map(String) : []
  const argOf = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined
  }
  const out: { file: string; context?: number; kv?: string; spec?: number; mtp?: string; drafting?: string } = { file }
  const ctx = Number(argOf('--max-context'))
  if (Number.isFinite(ctx) && ctx > 0) out.context = ctx
  const kv = argOf('--kv')
  if (kv) out.kv = kv
  // MTP: the sidecar path and its mode (docs/SETTINGS.md: auto or on, no
  // path = off) and its window (the running server reports it as mtp_max;
  // the engine's own --spec is a different window, so it is not shown).
  // The config's 'drafting' key names another drafter, not MTP: not shown.
  if (typeof raw['qwen4_mtp'] === 'string' || typeof raw['qwen4_mtp_mode'] === 'string') {
    out.mtp = typeof raw['qwen4_mtp'] === 'string' && raw['qwen4_mtp'] ? (typeof raw['qwen4_mtp_mode'] === 'string' ? raw['qwen4_mtp_mode'] : 'auto') : 'off'
    const spec = Number(raw['qwen4_mtp_spec'])
    if (out.mtp !== 'off' && Number.isFinite(spec) && spec > 0) out.spec = spec
  }
  return out
}


/**
 * Owner 2026-12-17: purr's copy of a Strata run config with the user's
 * changes applied, so a model Strata set up runs with another context, KV
 * format or MTP setting without purr ever editing Strata's own file (the
 * original stays as Strata wrote it). The copy keeps every other key; the
 * engine args `--max-context` / `--kv` take the new values, MTP 'off' drops
 * the sidecar path (docs/SETTINGS.md: no path = off), 'on' sets
 * qwen4_mtp_mode on, spec sets qwen4_mtp_spec. Returns the original path
 * when there is nothing to change, or when it cannot be read.
 */
export function strataRunConfigWithOverrides(source: string, overrides: Record<string, string>, outDir: string, id: string): string {
  const keys = Object.keys(overrides).filter((k) => ['context', 'kv', 'mtp', 'spec'].includes(k) && overrides[k])
  if (keys.length === 0) return source
  let raw: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(source, 'utf8')) as unknown
    if (!isPlainObject(parsed)) return source
    raw = parsed
  } catch {
    return source
  }
  const args = Array.isArray(raw['args']) ? raw['args'].map(String) : []
  const setArg = (flag: string, value: string): void => {
    const i = args.indexOf(flag)
    if (i >= 0 && i + 1 < args.length) args[i + 1] = value
    else args.push(flag, value)
  }
  const ctx = overrides['context']
  if (ctx) {
    const m = /^([0-9]+)(k?)$/i.exec(ctx.trim())
    if (m) setArg('--max-context', String(Number(m[1]) * (m[2] ? 1024 : 1)))
  }
  if (overrides['kv']) setArg('--kv', overrides['kv'])
  raw['args'] = args
  if (overrides['mtp'] === 'off') {
    delete raw['qwen4_mtp']
    delete raw['qwen4_mtp_mode']
  } else if (overrides['mtp'] === 'on' && typeof raw['qwen4_mtp'] === 'string' && raw['qwen4_mtp']) {
    raw['qwen4_mtp_mode'] = 'on'
  }
  const spec = Number(overrides['spec'])
  if (overrides['mtp'] !== 'off' && Number.isInteger(spec) && spec > 0) raw['qwen4_mtp_spec'] = spec
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, `strata-${id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  writeFileSync(out, `${JSON.stringify(raw, null, 1)}\n`)
  return out
}


/* ---------------- owner 2026-12-17: deleting a model Strata set up ----------------
   Strata documents no command that deletes the files of a model its setup
   installed (`strata models remove` only takes one of your own builds out of
   the list and refuses the others; `reset` keeps the files). It documents a
   read-only inventory of every file a model needs: `strata models inspect ID
   --output json` (docs/TERMINAL.md:31, components[] with name, kind, path).
   purr deletes only the files no other installed model lists (two models
   often share a PLE GGUF, an expert profile or a vision projector), never
   Strata's engine or picture reader, plus the model's run config. */

export interface StrataComponent { name: string; kind: string; path: string }

export function parseStrataInspect(raw: unknown): { sourceConfig: string; components: StrataComponent[] } | null {
  if (!isPlainObject(raw) || raw['schema_version'] !== 1 || raw['ok'] !== true) return null
  const block = isPlainObject(raw['components']) ? raw['components'] : null
  if (!block) return null
  const list = Array.isArray(block['components']) ? block['components'] : []
  const components: StrataComponent[] = []
  for (const c of list) {
    if (!isPlainObject(c)) continue
    const name = typeof c['name'] === 'string' ? c['name'] : ''
    const kind = typeof c['kind'] === 'string' ? c['kind'] : ''
    const path = typeof c['path'] === 'string' ? c['path'] : ''
    if (name && path && (isAbsolute(path) || win32.isAbsolute(path))) components.push({ name, kind, path })
  }
  const sourceConfig = typeof block['source_config'] === 'string' ? block['source_config'] : ''
  return { sourceConfig, components }
}

export function runStrataInspect(binary: string, id: string, installDir: string, env: Record<string, string>, timeoutMs = ENGINE_CHECK_TIMEOUT_MS): Promise<{ sourceConfig: string; components: StrataComponent[] } | null> {
  return new Promise((done) => {
    execFile(
      binary,
      ['models', 'inspect', id, ...(installDir ? ['--install-dir', installDir] : []), '--output', 'json'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: STRATA_MODELS_LIST_MAX_BUFFER, env: { ...process.env, ...env } },
      (err, stdout) => {
        if (err) return done(null)
        try { done(parseStrataInspect(JSON.parse(String(stdout)))) } catch { done(null) }
      },
    )
  })
}

/** Engine parts Strata shares between every model (never a model's file). */
function isEnginePart(c: StrataComponent): boolean {
  return c.name === 'engine' || /(^|\/)exe$/.test(c.name) || c.name.startsWith('engine/')
}

/** The model files purr knows from `strata models inspect` (Linux, Strata
 *  0.2.30): the pack folder, the native and PLE GGUFs, the expert profile,
 *  the tokenizer files and the picture reader's model files. Any other file
 *  or folder Strata lists (another platform, another version) stops the
 *  delete: purr never guesses what a file is. Non-file entries (tools,
 *  Python modules) are not files of the model and are skipped. */
const KNOWN_MODEL_PARTS = /^(pack|native|ple-gguf|expert-profile|tokenizer\/[^/]+|vision\/(mmproj|model))$/

/** The path rules of the platform a path belongs to: a drive letter means
 *  Windows (case-insensitive, backslashes), else POSIX. */
function pathsOf(p: string): typeof posix {
  return /^[A-Za-z]:[\\/]/.test(p) ? win32 : posix
}

function within(child: string, parent: string): boolean {
  const P = pathsOf(parent)
  const r = P.relative(P.resolve(parent), P.resolve(child))
  return r === '' || (!r.startsWith('..') && !P.isAbsolute(r))
}

function norm(p: string): string {
  const P = pathsOf(p)
  const r = P.resolve(p)
  return P === win32 ? r.toLowerCase() : r
}

function sizeOf(path: string): number {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return 0
    if (st.isFile()) return st.size
    if (!st.isDirectory()) return 0
    let total = 0
    for (const e of readdirSync(path)) total += sizeOf(join(path, e))
    return total
  } catch {
    return 0
  }
}

export interface StrataDeletePlan {
  /** what goes: absolute paths, their size, why */
  remove: Array<{ path: string; bytes: number; what: string }>
  /** what stays because another model uses it */
  keep: Array<{ path: string; usedBy: string[] }>
  bytes: number
  /** set when purr refuses to delete anything (an unknown part) */
  refused?: string
}

/**
 * The files deleting model `id` frees: its components no other model lists
 * (a path equal to, inside or containing another model's path stays), never
 * an engine part, never a folder that holds the home folder or an install,
 * plus its run config. Pure but for the size walk.
 */
export function strataDeletePlan(
  id: string,
  all: Map<string, { sourceConfig: string; components: StrataComponent[] }>,
  guard: { home: string; installDirs: string[] },
): StrataDeletePlan {
  const mine = all.get(id)
  const plan: StrataDeletePlan = { remove: [], keep: [], bytes: 0 }
  if (!mine) return plan
  const others = [...all.entries()].filter(([k]) => k !== id)
  const protectedRoots = [guard.home, ...guard.installDirs].filter(Boolean)
  const candidates = mine.components.filter((c) => !isEnginePart(c) && (c.kind === 'file' || c.kind === 'directory'))
  const unknown = candidates.filter((c) => !KNOWN_MODEL_PARTS.test(c.name))
  if (unknown.length) {
    return { ...plan, refused: `Strata lists parts purr does not know (${unknown.map((c) => c.name).join(', ')}): purr deletes nothing. Remove the model with Strata.` }
  }
  // a file inside one of this model's own folders goes with the folder
  const dirs = candidates.filter((c) => c.kind === 'directory').map((c) => c.path)
  const seen = new Set<string>()
  for (const c of candidates) {
    // Strata lists one file under several roles (native and vision/model)
    if (seen.has(norm(c.path))) continue
    seen.add(norm(c.path))
    if (dirs.some((d) => d !== c.path && within(c.path, d))) continue
    const usedBy = others.filter(([, o]) => o.components.some((oc) => within(oc.path, c.path) || within(c.path, oc.path))).map(([k]) => k)
    if (usedBy.length) { plan.keep.push({ path: c.path, usedBy }); continue }
    // never a folder that holds the home folder or a Strata install, never a shallow path
    if (protectedRoots.some((r) => within(r, c.path)) || pathsOf(c.path).resolve(c.path).split(/[\\/]/).filter(Boolean).length < 3) {
      plan.keep.push({ path: c.path, usedBy: [] })
      continue
    }
    const bytes = sizeOf(c.path)
    plan.remove.push({ path: c.path, bytes, what: c.name })
    plan.bytes += bytes
  }
  if (mine.sourceConfig && pathsOf(mine.sourceConfig).isAbsolute(mine.sourceConfig)) {
    const bytes = sizeOf(mine.sourceConfig)
    plan.remove.push({ path: mine.sourceConfig, bytes, what: 'run config' })
    plan.bytes += bytes
  }
  return plan
}
