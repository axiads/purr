/**
 * Row 17 (decizia 1.8 + "decis de Claude, de confirmat"): catalogul de modele
 * e date, nu cod: src/main/setup/catalog.json, fiecare intrare cu sourceUrl si
 * checkedAt; dimensiunile si hash-urile vin din surse publice live (HF tree
 * API, manifestele registry-ului Ollama), niciodata tasteate din memorie.
 *
 * validateCatalog impune regulile randului 17:
 *  - source.kind 'hf'      -> sha256 de 64 de caractere hexazecimale
 *  - source.kind 'ollama'  -> tag
 *  - source.kind 'strata'  -> family + model (Strata isi verifica pachetele,
 *                             deci fara sha256)
 *  - fiecare intrare: sourceUrl (https) + checkedAt (data ISO)
 *  - sizeBytes pozitiv, minVramMiB/minRamMiB/context intregi pozitivi,
 *    id unic, engine cunoscut, kind de sursa compatibil cu engine-ul.
 */
import rawCatalog from './catalog.json' with { type: 'json' }
import type { CatalogModel, EngineId, ModelSource } from '../../../../shared/contracts/setup'

const ENGINE_IDS: EngineId[] = ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm']
const HEX64 = /^[0-9a-f]{64}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const OLLAMA_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/

/** engine -> kind-ul de sursa asteptat (1.8: motoare cu download propriu). */
const ENGINE_SOURCE_KIND: Record<EngineId, ModelSource['kind'][]> = {
  ollama: ['ollama'],
  llamacpp: ['hf'],
  strata: ['strata'],
  basalt: ['hf'],
  vllm: ['hf'],
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

/**
 * Returneaza lista de erori (goala = catalog valid). Nu arunca: testerul (S4)
 * si loadCatalog decid ce fac cu erorile.
 */
export function validateCatalog(raw: unknown): string[] {
  const errors: string[] = []
  if (!Array.isArray(raw)) return ['catalog must be an array']
  const seenIds = new Set<string>()
  raw.forEach((entry, i) => {
    const at = `entry ${i}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${at}: not an object`)
      return
    }
    const e = entry as Record<string, unknown>
    const id = isNonEmptyString(e.id) ? e.id.trim() : ''
    if (!id) errors.push(`${at}: missing id`)
    else if (seenIds.has(id)) errors.push(`${at}: duplicate id '${id}'`)
    else seenIds.add(id)
    const where = id ? `entry '${id}'` : at

    if (!isNonEmptyString(e.label)) errors.push(`${where}: missing label`)
    if (!isPositiveInt(e.sizeBytes)) errors.push(`${where}: sizeBytes must be a positive integer`)
    if (!isNonNegativeInt(e.minVramMiB)) errors.push(`${where}: minVramMiB must be a non-negative integer`)
    if (!isNonNegativeInt(e.minRamMiB)) errors.push(`${where}: minRamMiB must be a non-negative integer`)
    if (!isPositiveInt(e.context)) errors.push(`${where}: context must be a positive integer`)

    const engine = isNonEmptyString(e.engine) ? (e.engine.trim() as EngineId) : null
    if (!engine || !ENGINE_IDS.includes(engine)) {
      errors.push(`${where}: unknown engine '${String(e.engine)}'`)
    }

    if (!isNonEmptyString(e.sourceUrl) || !/^https:\/\//i.test(e.sourceUrl.trim())) {
      errors.push(`${where}: sourceUrl must be an https URL`)
    }
    if (!isNonEmptyString(e.checkedAt) || !ISO_DATE.test(e.checkedAt.trim())) {
      errors.push(`${where}: checkedAt must be an ISO date (YYYY-MM-DD)`)
    } else {
      const d = new Date(`${e.checkedAt.trim()}T00:00:00Z`)
      if (!Number.isFinite(d.getTime())) errors.push(`${where}: checkedAt '${e.checkedAt}' is not a real date`)
    }

    const src = e.source as Record<string, unknown> | undefined
    if (!src || typeof src !== 'object') {
      errors.push(`${where}: missing source`)
      return
    }
    const kind = src.kind
    if (kind === 'hf') {
      if (!isNonEmptyString(src.repo)) errors.push(`${where}: hf source missing repo`)
      if (!isNonEmptyString(src.file)) errors.push(`${where}: hf source missing file`)
      if (!isNonEmptyString(src.sha256) || !HEX64.test(src.sha256.trim())) {
        errors.push(`${where}: hf source sha256 must be 64 hex characters`)
      }
    } else if (kind === 'ollama') {
      if (!isNonEmptyString(src.tag) || !OLLAMA_TAG.test(src.tag.trim())) {
        errors.push(`${where}: ollama source missing a valid tag`)
      }
    } else if (kind === 'strata') {
      if (!isNonEmptyString(src.family)) errors.push(`${where}: strata source missing family`)
      if (!isNonEmptyString(src.model)) errors.push(`${where}: strata source missing model`)
    } else {
      errors.push(`${where}: unknown source kind '${String(kind)}'`)
    }

    if (engine && ENGINE_IDS.includes(engine) && kind) {
      const allowed = ENGINE_SOURCE_KIND[engine]
      if (!allowed.includes(kind as ModelSource['kind'])) {
        errors.push(`${where}: engine '${engine}' needs a ${allowed.join(' or ')} source, got '${String(kind)}'`)
      }
    }
  })
  return errors
}

let cached: CatalogModel[] | null = null

/**
 * Catalogul impachetat, validat la prima folosire. Un catalog invalid arunca
 * (esec zgomotos in main, niciodata date inventate in UI).
 */
export function loadCatalog(): CatalogModel[] {
  if (cached) return cached
  const raw: unknown = rawCatalog
  const errors = validateCatalog(raw)
  if (errors.length > 0) {
    throw new Error(`Invalid setup catalog:\n- ${errors.join('\n- ')}`)
  }
  cached = raw as CatalogModel[]
  return cached
}

/** Doar pentru teste: reseteaza cache-ul (nu se apeleaza in aplicatie). */
export function resetCatalogCache(): void {
  cached = null
}