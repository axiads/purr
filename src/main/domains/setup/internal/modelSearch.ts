/**
 * Row 84 part 2: the model search, main side only (the 0.1.4 settings UI is
 * row 83). searchModels(query) merges the sources into ModelSearchRow rows:
 *
 *  1. purr's catalog (catalog.json, every engine; the Strata model list is
 *     the catalog's strata entries, as the row prescribes);
 *  2. the Hugging Face Hub, GGUF repositories only.
 *
 * The Hugging Face calls (verified 2026-12-17):
 *
 *  - GET https://huggingface.co/api/models?search=<q>&filter=gguf&limit=<n>
 *    The official client builds exactly this call (huggingface_hub,
 *    src/huggingface_hub/hf_api.py, HfApi.list_models: path
 *    f"{endpoint}/api/models", params search / filter / limit): `search` is
 *    "a string that will be contained in the returned model ids", `filter`
 *    filters "by library, language, task, tags", and the Hub docs
 *    (https://huggingface.co/docs/hub/gguf, "Finding GGUF files") name gguf
 *    as the tag GGUF repositories carry. Each item carries `id`.
 *  - GET https://huggingface.co/api/models/<repo>/tree/main
 *    In the Hub's published OpenAPI spec
 *    (https://huggingface.co/.well-known/openapi.json, "List folder
 *    content", GET /api/models/{namespace}/{repo}/tree/{rev}/{path}): an
 *    array of entries with `type` ('file' | 'directory'), `size` ("If the
 *    file is a LFS pointer, it'll return the size of the remote file") and
 *    `lfs` { oid, size, pointerSize }; the client reads `path` and takes
 *    lfs.oid as the SHA-256 (hf_api.py RepoFile / BlobLfsInfo). It is the
 *    SAME call setup:download makes for a custom GGUF (hfDownload.ts
 *    resolveHfFileSha), so a row marked downloadable is one that download
 *    accepts (root files, published SHA-256).
 *
 * Network guard: only https://huggingface.co is reached (the host is on the
 * sourceOrigin.ts allow-list and, stricter than downloads, any redirect is
 * refused); PURR_SETUP_TEST_ORIGIN (http://127.0.0.1:<port> only) moves the
 * calls to the loopback fake the unit tests run. Nothing private is sent:
 * no token, no cookie, no machine data; the only thing that leaves the
 * machine is the query the user typed. Answers are read up to
 * HF_MAX_BODY_BYTES.
 *
 * Offline or timeout: the local rows come back with a plain-words note.
 */
import type { CatalogModel, HardwareReport, ModelSearchResult, ModelSearchRow, ModelSource } from '../../../../shared/contracts/setup'
import { loadCatalog } from './catalog'
import { evaluateFit, unsupportedReasonFor } from './recommend'
import { applyTestOrigin, assertFetchable, currentTestOrigin, testOriginFromEnv } from './sourceOrigin'

/** The one host the search reaches. */
export const HF_HOST = 'huggingface.co'

/** A repo id purr can hand to setup:download (the hfDownload.ts repo rule). */
const REPO_ID_RE = /^[\w.-]+\/[\w.-]+$/
const SHA256_RE = /^[0-9a-f]{64}$/
/** A root GGUF file (setup:download's tree/main call lists the root only). */
const GGUF_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.gguf$/i
/** One part of a split GGUF (name-00001-of-00003.gguf): not usable alone. */
const GGUF_SHARD_RE = /-\d{5}-of-\d{5}\.gguf$/i
/** A multimodal projector, not a model (mmproj-*.gguf). */
const MMPROJ_RE = /(^|[-_.])mmproj([-_.]|$)/i

/** The whole HF phase (search + repo files) is bounded by one timeout. */
export const HF_TIMEOUT_MS = 10_000
/** At most this many repos are asked for their GGUF files per search. */
export const HF_REPO_CAP = 8
/** At most this many GGUF files become rows per repo (a search, not a listing). */
export const HF_FILES_PER_REPO = 3
/** At most this many HF rows in one answer. */
export const HF_ROWS_CAP = 24
/** An answer larger than this is refused (a repo tree page is far smaller). */
export const HF_MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * The headroom a GGUF file needs on top of its weights: the one every
 * llama.cpp Hugging Face entry of catalog.json carries (minRamMiB =
 * minVramMiB = weights MiB + 1024 at context 8192; the unit test checks the
 * catalog still follows it), so a searched file and a catalog file are
 * measured the same way.
 */
export const GGUF_HEADROOM_MIB = 1024
/** The context those catalog entries are sized for. */
const GGUF_CONTEXT = 8192

export const OFFLINE_NOTE = 'Hugging Face could not be reached; showing local results only.'
export const ALL_REPOS_FAILED_NOTE = 'Hugging Face did not answer for any repository; showing local results only.'
export const SOME_REPOS_FAILED_NOTE = 'Some Hugging Face results could not be read; showing the ones that answered plus local results.'
const UNKNOWN_SIZE_REASON = 'purr could not read the file size from Hugging Face.'
const NO_PUBLISHED_SHA_REASON = 'purr does not download files without a published SHA-256.'

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** A catalog entry matches the query when its id or label holds it (empty = all). */
function matchesQuery(id: string, label: string, q: string): boolean {
  if (!q) return true
  const t = q.toLowerCase()
  return id.toLowerCase().includes(t) || label.toLowerCase().includes(t)
}

function catalogRow(model: CatalogModel, hw: HardwareReport): ModelSearchRow {
  const fit = evaluateFit(model, hw)
  // an engine this machine does not support cannot be installed for use here
  // (unsupportedReasonFor: ollama and llamacpp are always supported)
  const unsupported = unsupportedReasonFor(model.engine, hw)
  return {
    id: model.id,
    name: model.label,
    engine: model.engine,
    source: model.source,
    sizeBytes: model.sizeBytes,
    fits: fit.fits,
    needsMiB: fit.needsMiB,
    reason: unsupported === undefined ? fit.reason : `${unsupported}. ${fit.reason}`,
    downloadable: unsupported === undefined && fit.runs,
  }
}

/** Read a body up to the cap; larger answers are refused. */
async function readCapped(res: Response, cap: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error('the Hugging Face answer is too large')
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel().catch(() => undefined)
      throw new Error('the Hugging Face answer is too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * GET one Hub JSON answer: https://huggingface.co only (or the loopback test
 * origin), no redirect followed, no credential, capped body.
 */
async function hubGetJson(path: string, signal: AbortSignal, testOrigin: string | null): Promise<unknown> {
  const u = new URL(applyTestOrigin(`https://${HF_HOST}${path}`, testOrigin))
  assertFetchable(u, testOrigin)
  if (!testOrigin && u.hostname !== HF_HOST) throw new Error(`Refused to fetch ${u.hostname}: the model search reaches only ${HF_HOST}`)
  const res = await fetch(u, { signal, redirect: 'error', headers: { Accept: 'application/json' } })
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Hugging Face answered HTTP ${res.status}`)
  }
  return JSON.parse(await readCapped(res, HF_MAX_BODY_BYTES)) as unknown
}

/** A tree entry is a usable model file: a root .gguf, not a shard, not a projector. */
export function isSearchableGguf(path: string): boolean {
  return GGUF_FILE_RE.test(path) && !GGUF_SHARD_RE.test(path) && !MMPROJ_RE.test(path)
}

/** One GGUF file of a repo (a tree/main entry) as a search row. */
function ggufRow(repo: string, entry: Record<string, unknown>, hw: HardwareReport): ModelSearchRow {
  const file = entry['path'] as string
  const lfs = isRecord(entry['lfs']) ? entry['lfs'] : undefined
  const sizeRaw = entry['size'] ?? lfs?.['size']
  const sizeBytes = typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw > 0 ? Math.round(sizeRaw) : 0
  const sha = typeof lfs?.['oid'] === 'string' ? (lfs['oid'] as string).toLowerCase() : ''
  const published = SHA256_RE.test(sha)
  const source: ModelSource = { kind: 'hf', repo, file, sha256: published ? sha : '' }
  const id = `hf:${repo}/${file}`
  if (sizeBytes === 0) {
    return {
      id,
      name: file,
      engine: 'llamacpp',
      source,
      sizeBytes: 0,
      fits: 'unknown',
      needsMiB: 0,
      reason: published ? UNKNOWN_SIZE_REASON : `${UNKNOWN_SIZE_REASON} ${NO_PUBLISHED_SHA_REASON}`,
      downloadable: false,
    }
  }
  // the catalog-shaped model the budget rules measure (llama.cpp runs GGUF)
  const needMiB = Math.ceil(sizeBytes / (1024 * 1024)) + GGUF_HEADROOM_MIB
  const model: CatalogModel = {
    id,
    engine: 'llamacpp',
    label: file,
    sizeBytes,
    minVramMiB: needMiB,
    minRamMiB: needMiB,
    context: GGUF_CONTEXT,
    source,
    sourceUrl: `https://${HF_HOST}/${repo}`,
    checkedAt: '',
  }
  const fit = evaluateFit(model, hw)
  return {
    id,
    name: file,
    engine: 'llamacpp',
    source,
    sizeBytes,
    fits: fit.fits,
    needsMiB: fit.needsMiB,
    reason: published ? fit.reason : `${fit.reason} ${NO_PUBLISHED_SHA_REASON}`,
    downloadable: published,
  }
}

/** The GGUF rows of one repo: its root files, the useful ones first. */
async function repoGgufRows(repo: string, hw: HardwareReport, signal: AbortSignal, testOrigin: string | null): Promise<ModelSearchRow[]> {
  const data = await hubGetJson(`/api/models/${repo}/tree/main`, signal, testOrigin)
  if (!Array.isArray(data)) throw new Error(`the Hugging Face file list for ${repo} had an unexpected shape`)
  const candidates = data
    .filter(isRecord)
    .filter((e) => e['type'] === 'file' && typeof e['path'] === 'string' && isSearchableGguf(e['path'] as string))
    .map((e) => ggufRow(repo, e, hw))
  // the files that fit first (smallest first), then the rest (smallest first)
  candidates.sort((a, b) => (a.fits === 'fits' ? 0 : 1) - (b.fits === 'fits' ? 0 : 1) || a.sizeBytes - b.sizeBytes)
  return candidates.slice(0, HF_FILES_PER_REPO)
}

export interface ModelSearchInput {
  /** the query (already trimmed and capped by the IPC handler) */
  query: string
  hardware: HardwareReport
  /** test seam: the HF phase timeout in ms (default HF_TIMEOUT_MS) */
  hfTimeoutMs?: number
  /** test seam: the loopback origin (default PURR_SETUP_TEST_ORIGIN) */
  testOrigin?: string | null
}

export async function searchModels(input: ModelSearchInput): Promise<ModelSearchResult> {
  const q = input.query.trim()
  const hw = input.hardware
  const rows: ModelSearchRow[] = loadCatalog()
    .filter((m) => matchesQuery(m.id, m.label, q))
    .map((m) => catalogRow(m, hw))
  // an empty query is a local browse: the Hub is not asked
  if (!q) return { rows }

  const testOrigin = input.testOrigin === undefined ? currentTestOrigin() : testOriginFromEnv(input.testOrigin)
  let note: string | undefined
  const hfRows: ModelSearchRow[] = []
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.hfTimeoutMs ?? HF_TIMEOUT_MS)
  try {
    const params = new URLSearchParams({ search: q, filter: 'gguf', limit: String(HF_REPO_CAP) })
    const items = await hubGetJson(`/api/models?${params.toString()}`, controller.signal, testOrigin)
    if (!Array.isArray(items)) throw new Error('the Hugging Face search answered an unexpected shape')
    const repos = items
      .filter(isRecord)
      .map((item) => item['id'])
      .filter((id): id is string => typeof id === 'string' && REPO_ID_RE.test(id))
      .slice(0, HF_REPO_CAP)
    const perRepo = await Promise.all(
      repos.map((repo) => repoGgufRows(repo, hw, controller.signal, testOrigin).catch(() => null)),
    )
    let failed = 0
    for (const repoRows of perRepo) {
      if (repoRows === null) failed++
      else hfRows.push(...repoRows)
    }
    if (repos.length > 0 && failed === repos.length) note = ALL_REPOS_FAILED_NOTE
    else if (failed > 0) note = SOME_REPOS_FAILED_NOTE
  } catch {
    // offline, timeout or a bad answer: the local rows stand, with the note
    note = OFFLINE_NOTE
  } finally {
    clearTimeout(timer)
  }
  return { rows: [...rows, ...hfRows.slice(0, HF_ROWS_CAP)], ...(note ? { note } : {}) }
}
