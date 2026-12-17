/**
 * Row 82 (engines-manager-truth): what is really installed.
 *
 *  - The models an engine actually has: catalog matching of what the engine
 *    reports (Ollama GET /api/tags names, Strata GET /v1/models ids, the
 *    llama.cpp / Basalt files purr downloaded), pure so the tests and the
 *    optimize report share one rule.
 *  - The records purr keeps of what it put on disk outside the models
 *    folder: the Ollama tags purr pulled (only those get Remove, through the
 *    documented DELETE /api/delete) and the Strata install purr ran (the
 *    'system' badge's tooltip says so).
 *  - 'Use an existing install...': the per-engine binary the user picked in
 *    main's file dialog, checked by running its documented version (or help)
 *    command with a timeout before it is saved. The list lives in
 *    <enginesDir>/engine-paths.json, written by main only (like tuning.json),
 *    so a renderer settings write can never point purr at a binary to run.
 *
 * Endpoint and command citations (docs fetched 2026-12-16):
 *  - Ollama docs/api.md 'List Local Models' (GET /api/tags: models[] with
 *    name, model, size), 'List Running Models' (GET /api/ps: models[] with
 *    name, model, size, size_vram), 'Delete a Model' (DELETE /api/delete
 *    with {"model": name}; 200 OK, 404 when it does not exist); docs/linux.mdx
 *    'ollama -v' for the version.
 *  - Strata (Niko1221/Strata master) docs/DETAILS.md 'Using it': GET
 *    /v1/models lists only the loaded model (id, max_model_len,
 *    context_length, ...), lists it as 'unloaded' while it is; GET /health
 *    says 'loaded'; docs/INSTALL.md 'Updating': 'strata --version';
 *    docs/TERMINAL_LAUNCH.md: 'strata models remove ID' only takes a custom
 *    build out of the list and leaves the files - Strata documents no command
 *    that deletes a pack, so purr offers no Remove for Strata packs.
 *  - llama.cpp tools/server/README.md: '--version  show version and build info'.
 *  - Basalt (jesdga95/basalt) docs/configuration/index.md: 'bin/basalt --help'.
 *  - vLLM docs/cli/README.md: 'vllm --help'.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CatalogModel, EngineId } from '../../../../shared/contracts/setup'

/* ---------------- catalog matching (pure) ---------------- */

/** The name a Strata server serves a catalog pack under: '<family>-<model>'
 *  lower case ('inkling-2-mini-sq-10' for Inkling-2-Mini SQ-10, as the
 *  owner's Mac shows it). */
export function strataServedId(m: CatalogModel): string | null {
  if (m.source.kind !== 'strata') return null
  return `${m.source.family}-${m.source.model}`.toLowerCase()
}

/** Ollama names a tag without ':latest' and with it alike. */
export function ollamaTagKey(tag: string): string {
  const t = tag.trim().toLowerCase()
  return t.endsWith(':latest') ? t.slice(0, -':latest'.length) : t
}

/** The catalog entry a running engine's model name stands for, or null. */
export function catalogIdForServed(engine: EngineId | string, served: string, catalog: CatalogModel[]): string | null {
  const name = served.trim().toLowerCase()
  if (!name) return null
  for (const m of catalog) {
    if (m.engine !== engine) continue
    if (m.source.kind === 'strata' && strataServedId(m) === name) return m.id
    if (m.source.kind === 'ollama' && ollamaTagKey(m.source.tag) === ollamaTagKey(name)) return m.id
    if (m.source.kind === 'hf') {
      const file = m.source.file.toLowerCase()
      const base = name.split(/[/\\]/).pop() ?? name
      if (base === file || base === file.replace(/\.(gguf|basalt)$/, '')) return m.id
    }
  }
  return null
}

/* ---------------- the records purr keeps ---------------- */

interface Records {
  /** Ollama tags purr pulled (ollamaTagKey form) */
  ollamaPulled?: string[]
  /** the Strata install purr's own installer ran */
  strataInstalledByPurr?: boolean
}

function recordsPath(enginesDir: string): string {
  return join(enginesDir, 'installed-by-purr.json')
}

function readRecords(enginesDir: string): Records {
  try {
    const raw = JSON.parse(readFileSync(recordsPath(enginesDir), 'utf8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Records) : {}
  } catch {
    return {}
  }
}

function writeRecords(enginesDir: string, r: Records): void {
  mkdirSync(enginesDir, { recursive: true })
  writeFileSync(recordsPath(enginesDir), `${JSON.stringify(r, null, 2)}\n`)
}

export function ollamaPulledByPurr(enginesDir: string): Set<string> {
  const list = readRecords(enginesDir).ollamaPulled
  return new Set(Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string').map(ollamaTagKey) : [])
}

export function recordOllamaPull(enginesDir: string, tag: string, pulled: boolean): void {
  const r = readRecords(enginesDir)
  const set = new Set((Array.isArray(r.ollamaPulled) ? r.ollamaPulled : []).map(ollamaTagKey))
  if (pulled) set.add(ollamaTagKey(tag))
  else set.delete(ollamaTagKey(tag))
  writeRecords(enginesDir, { ...r, ollamaPulled: [...set].sort() })
}

export function strataInstalledByPurr(enginesDir: string): boolean {
  return readRecords(enginesDir).strataInstalledByPurr === true
}

export function recordStrataInstall(enginesDir: string): void {
  writeRecords(enginesDir, { ...readRecords(enginesDir), strataInstalledByPurr: true })
}

/* ---------------- 'Use an existing install...' ---------------- */

/** The documented command that proves a picked binary is the engine (see the
 *  citations above). */
export const ENGINE_CHECK_ARGS: Record<EngineId, string[]> = {
  ollama: ['-v'],
  llamacpp: ['--version'],
  strata: ['--version'],
  basalt: ['--help'],
  vllm: ['--help'],
}

export const ENGINE_CHECK_TIMEOUT_MS = 15_000

function pathsFile(enginesDir: string): string {
  return join(enginesDir, 'engine-paths.json')
}

/** The binaries the user picked, per engine (only files that still exist). */
export function pickedEnginePaths(enginesDir: string): Partial<Record<EngineId, string>> {
  try {
    const raw = JSON.parse(readFileSync(pathsFile(enginesDir), 'utf8')) as Record<string, unknown>
    const out: Partial<Record<EngineId, string>> = {}
    for (const id of Object.keys(ENGINE_CHECK_ARGS) as EngineId[]) {
      const p = raw?.[id]
      if (typeof p === 'string' && p !== '' && existsSync(p)) out[id] = p
    }
    return out
  } catch {
    return {}
  }
}

export interface CheckResult {
  ok: boolean
  /** plain words: the version line, or why the file was refused */
  message: string
}

/** Runs `<binary> <documented check args>` (no shell) with a timeout; ok when
 *  it exits 0. Nothing else is ever run: the binary is the file the user
 *  picked in the dialog. */
export function checkEngineBinary(engine: EngineId, binary: string, timeoutMs = ENGINE_CHECK_TIMEOUT_MS): Promise<CheckResult> {
  const label = ENGINE_NAMES[engine]
  const how = `${binary.split(/[/\\]/).pop()} ${ENGINE_CHECK_ARGS[engine].join(' ')}`
  try {
    if (!statSync(binary).isFile()) return Promise.resolve({ ok: false, message: `${binary} is not a file` })
  } catch {
    return Promise.resolve({ ok: false, message: `${binary} does not exist` })
  }
  return new Promise((resolve) => {
    execFile(binary, ENGINE_CHECK_ARGS[engine], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: unknown }
        const why = e.killed ? `it did not answer within ${Math.round(timeoutMs / 1000)} s`
          : e.code === 'EACCES' ? 'it is not executable'
          : typeof e.code === 'number' ? `it exited with code ${e.code}`
          : 'it could not be run'
        resolve({ ok: false, message: `This does not look like ${label}: '${how}' failed (${why}).` })
        return
      }
      const first = `${String(stdout)}\n${String(stderr)}`.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''
      resolve({ ok: true, message: first.slice(0, 160) || `${label} answered '${how}'` })
    })
  })
}

/** Saves the picked binary after the check passed; refuses (and saves
 *  nothing) when it failed. */
export async function adoptEngineBinary(enginesDir: string, engine: EngineId, binary: string, timeoutMs?: number): Promise<CheckResult> {
  const res = await checkEngineBinary(engine, binary, timeoutMs)
  if (!res.ok) return res
  let raw: Record<string, unknown> = {}
  try {
    raw = JSON.parse(readFileSync(pathsFile(enginesDir), 'utf8')) as Record<string, unknown>
  } catch {
    raw = {}
  }
  raw[engine] = binary
  mkdirSync(enginesDir, { recursive: true })
  writeFileSync(pathsFile(enginesDir), `${JSON.stringify(raw, null, 2)}\n`)
  return res
}

const ENGINE_NAMES: Record<EngineId, string> = {
  ollama: 'Ollama',
  llamacpp: 'llama.cpp (llama-server)',
  strata: 'Strata',
  basalt: 'Basalt',
  vllm: 'vLLM',
}
