/* Refactor C2: IPC payload validation and download resolution of the setup manager (pure), moved verbatim from manager.ts. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CatalogModel, EngineId, ModelSource } from '../../../../shared/contracts/setup'
import { ENGINE_IDS } from './engines'
import { assertCustomSource } from './installers'

/* ================= validarea payload-urilor IPC (pure, G19) ================= */

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

export const OLLAMA_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/
export const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
export const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/
const STRATA_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/**
 * Row 21 (§7, README item (c)): un id de model llama.cpp poate fi si
 * `hf:<repo>/<fisier.gguf>` - un GGUF custom (sau de catalog) deja descarcat
 * in modelsDir; repo-ul are exact un slash (owner/name), restul e calea
 * fisierului, iar doar basename-ul conteaza (restul caii e ignorat).
 */
export const HF_FILE_ID = /^hf:([\w.-]+\/[\w.-]+)\/(.+)$/

/** Sidecar-ul unui GGUF custom (`<fisier>.purr.json`): repo-ul, best-effort. */
export function readSidecarRepo(modelsDir: string, fileName: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(modelsDir, `${fileName}.purr.json`), 'utf8')) as { repo?: unknown }
    if (typeof parsed.repo === 'string' && REPO_PATTERN.test(parsed.repo)) return parsed.repo
  } catch { /* sidecar lipsa sau ilizibil: id-ul cade pe hf:local */ }
  return null
}

export interface InstallPayload {
  engine: EngineId
}

export function parseEnginePayload(req: unknown, channel: string): InstallPayload {
  if (!isPlainObject(req)) throw new Error(`Invalid ${channel} payload`)
  const engine = req['engine']
  if (typeof engine !== 'string' || !ENGINE_IDS.includes(engine as EngineId)) {
    throw new Error(`Invalid ${channel} payload: unknown engine '${String(engine)}'`)
  }
  return { engine: engine as EngineId }
}

export interface DownloadPayload {
  modelId?: string
  custom?: ModelSource
}

export function parseDownloadPayload(req: unknown): DownloadPayload {
  if (!isPlainObject(req)) throw new Error('Invalid setup download payload')
  const modelId = req['modelId']
  if (typeof modelId === 'string' && modelId.trim()) {
    if (req['custom'] !== undefined) throw new Error('Invalid setup download payload: modelId and custom are exclusive')
    return { modelId: modelId.trim() }
  }
  const custom = req['custom']
  if (isPlainObject(custom)) {
    const kind = custom['kind']
    if (kind === 'ollama') {
      const tag = custom['tag']
      if (typeof tag !== 'string' || !OLLAMA_TAG_PATTERN.test(tag)) {
        throw new Error(`Invalid setup download payload: unknown or invalid Ollama tag '${String(tag)}'`)
      }
      return { custom: { kind: 'ollama', tag } }
    }
    if (kind === 'hf') {
      const repo = custom['repo']
      const file = custom['file']
      if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
        throw new Error(`Invalid setup download payload: unknown Hugging Face repository '${String(repo)}'`)
      }
      if (typeof file !== 'string' || !FILE_PATTERN.test(file) || file.split('/').some((s) => s === '' || s === '.' || s === '..')) {
        throw new Error(`Invalid setup download payload: invalid file path '${String(file)}'`)
      }
      const sha = custom['sha256']
      let sha256 = ''
      if (sha !== undefined && sha !== '') {
        if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/i.test(sha)) {
          throw new Error('Invalid setup download payload: invalid sha256')
        }
        sha256 = sha.toLowerCase()
      }
      // row: sha-ul unui download custom se ia din tree API; un sha256 valid
      // primit totusi e pastrat (il ignora managerul, dar nu il respinge)
      const source: Extract<ModelSource, { kind: 'hf' }> = { kind: 'hf', repo, file, sha256 }
      return { custom: source }
    }
    if (kind === 'strata') {
      const family = custom['family']
      const model = custom['model']
      if (typeof family !== 'string' || !STRATA_NAME_PATTERN.test(family)) {
        throw new Error(`Invalid setup download payload: invalid strata family '${String(family)}'`)
      }
      if (typeof model !== 'string' || !STRATA_NAME_PATTERN.test(model)) {
        throw new Error(`Invalid setup download payload: invalid strata model '${String(model)}'`)
      }
      return { custom: { kind: 'strata', family, model } }
    }
  }
  throw new Error('Invalid setup download payload: expected { modelId } or { custom: { kind, ... } }')
}

export interface StartPayload {
  engine: EngineId
  modelId?: string
}

export function parseStartPayload(req: unknown): StartPayload {
  const base = parseEnginePayload(req, 'setup:start')
  if (!isPlainObject(req)) throw new Error('Invalid setup start payload')
  const modelId = req['modelId']
  if (modelId === undefined) return base
  if (typeof modelId !== 'string' || !modelId.trim()) {
    throw new Error('Invalid setup start payload: modelId must be a non-empty string')
  }
  return { ...base, modelId: modelId.trim() }
}

export function parseStopPayload(req: unknown): InstallPayload {
  return parseEnginePayload(req, 'setup:stop')
}

export type RemovePayload = { engine?: EngineId; modelId?: string }

export function parseRemovePayload(req: unknown): RemovePayload {
  if (!isPlainObject(req)) throw new Error('Invalid setup remove payload')
  const engine = req['engine']
  if (engine !== undefined) {
    if (typeof engine !== 'string' || !ENGINE_IDS.includes(engine as EngineId)) {
      throw new Error(`Invalid setup remove payload: unknown engine '${String(engine)}'`)
    }
    if (req['modelId'] !== undefined) throw new Error('Invalid setup remove payload: engine and modelId are exclusive')
    return { engine: engine as EngineId }
  }
  const modelId = req['modelId']
  if (typeof modelId === 'string' && modelId.trim()) return { modelId: modelId.trim() }
  throw new Error('Invalid setup remove payload: expected { engine } or { modelId }')
}

export function parseCancelPayload(req: unknown): { taskId: string } {
  if (!isPlainObject(req)) throw new Error('Invalid setup cancel payload')
  const taskId = req['taskId']
  if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('Invalid setup cancel payload')
  return { taskId: taskId.trim() }
}

/* ================= row 70: payload-urile de tuning (pure, G19) ================= */

export interface TuningPayload {
  engine: EngineId
  modelId?: string
}

/** setup:tuning: engine valid + modelId optionjonal (non-empty, trimat). */
export function parseTuningPayload(req: unknown): TuningPayload {
  const base = parseEnginePayload(req, 'setup:tuning')
  if (!isPlainObject(req)) throw new Error('Invalid setup tuning payload')
  const modelId = req['modelId']
  if (modelId === undefined) return base
  if (typeof modelId !== 'string' || !modelId.trim()) {
    throw new Error('Invalid setup tuning payload: modelId must be a non-empty string')
  }
  return { ...base, modelId: modelId.trim() }
}

export interface TuningSetPayload {
  engine: EngineId
  modelId: string
  /** null = uita overrides-urile pentru acest engine + model */
  overrides: Record<string, unknown> | null
}

/** setup:tuning:set: engine + modelId obligatorii; overrides obiect sau null.
 *  Validarea valorilor (chei documentate per motor) e in tuning.ts
 *  (normalizeTuningOverrides), aplicata de manager la salvare. */
export function parseTuningSetPayload(req: unknown): TuningSetPayload {
  if (!isPlainObject(req)) throw new Error('Invalid setup tuning:set payload')
  const base = parseEnginePayload(req, 'setup:tuning:set')
  const modelId = req['modelId']
  if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 200) {
    throw new Error('Invalid setup tuning:set payload: modelId must be a non-empty string')
  }
  const overrides = req['overrides']
  if (overrides === null) return { ...base, modelId: modelId.trim(), overrides: null }
  if (!isPlainObject(overrides)) {
    throw new Error('Invalid setup tuning:set payload: overrides must be an object or null')
  }
  return { ...base, modelId: modelId.trim(), overrides }
}
/* ================= rezolvarea unui download ================= */

export interface ResolvedDownload {
  engine: EngineId
  label: string
  source: ModelSource
  /** true cand vine din catalog (sha256-ul din catalog se foloseste) */
  fromCatalog: boolean
  /** row 70: id-ul de catalog (cand download-ul vine din catalog); overrides-
   *  urile de tuning se tin sub el (start si download folosesc aceeasi cheie) */
  modelId?: string
}

export function resolveDownloadTarget(payload: DownloadPayload, catalog: CatalogModel[]): ResolvedDownload {
  if (payload.custom) {
    assertCustomSource(payload.custom)
    const source = payload.custom
    if (source.kind === 'hf') {
      return { engine: 'llamacpp', label: source.file, source, fromCatalog: false }
    }
    if (source.kind === 'ollama') {
      return { engine: 'ollama', label: source.tag, source, fromCatalog: false }
    }
    return { engine: 'strata', label: source.model, source, fromCatalog: false }
  }
  const modelId = payload.modelId ?? ''
  const model = catalog.find((m) => m.id === modelId)
  if (!model) {
    // G19: un model id necunoscut e refuzat, niciodata ghicit
    throw new Error(`Unknown model id '${modelId}'`)
  }
  return { engine: model.engine, label: model.label, source: model.source, fromCatalog: true, modelId: model.id }
}
