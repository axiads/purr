/* Refactor C2: Hugging Face model downloads (sha from the tree API), moved verbatim from installers.ts. */
import { basename, join } from 'node:path'
import { download } from './download'
import { fetchSource } from './sourceOrigin'

/* ================= Hugging Face: sha din tree API + download (§0.7, §5) ================= */

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/
/** family/model Strata: nume sigure (fara separatori de cale), ca in catalog. */
export const STRATA_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Repo + file valide pentru un download HF (fara path traversal, owner/repo). */
export function assertHfSource(repo: string, file: string): void {
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid Hugging Face repository '${repo}'; expected owner/name`)
  }
  if (!file || !FILE_PATTERN.test(file) || file.split('/').some((s) => s === '' || s === '.' || s === '..') || file.includes('\\')) {
    throw new Error(`Invalid Hugging Face file path '${file}'`)
  }
}

/**
 * §0.7 / row clarification: sha256-ul unui download custom HF vine din tree
 * API (GET /api/models/<repo>/tree/main, intrarea cu lfs.oid). Fara lfs.oid
 * publicat, purr nu download-eaza (decizia 4).
 */
export async function resolveHfFileSha(
  repo: string,
  file: string,
  opts: { signal?: AbortSignal; testOrigin?: string | null; headers?: Record<string, string> } = {},
): Promise<string> {
  assertHfSource(repo, file)
  const url = `https://huggingface.co/api/models/${repo}/tree/main`
  const res = await fetchSource(url, {
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
  })
  if (res.status === 401 || res.status === 403) {
    // §8: "Gated Hugging Face model without a token"
    await res.body?.cancel().catch(() => undefined)
    throw new Error('This model needs a Hugging Face token')
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`The Hugging Face tree API answered HTTP ${res.status} for ${repo}`)
  }
  let entries: unknown
  try {
    entries = await res.json()
  } catch {
    throw new Error(`The Hugging Face tree API answered invalid JSON for ${repo}`)
  }
  if (!Array.isArray(entries)) {
    throw new Error(`The Hugging Face tree API answered an unexpected shape for ${repo}`)
  }
  const entry = entries.find(
    (e): e is Record<string, unknown> =>
      !!e && typeof e === 'object' && (e as Record<string, unknown>)['type'] === 'file' && (e as Record<string, unknown>)['path'] === file,
  )
  if (!entry) {
    throw new Error(`The file ${file} was not found in the Hugging Face repository ${repo}`)
  }
  const lfs = entry['lfs'] as Record<string, unknown> | undefined
  const oid = typeof lfs?.['oid'] === 'string' ? (lfs['oid'] as string).toLowerCase() : ''
  if (!/^[0-9a-f]{64}$/.test(oid)) {
    throw new Error(
      `The file ${file} in ${repo} has no published SHA-256 (lfs.oid); purr does not download files without a published hash`,
    )
  }
  return oid
}

export interface DownloadHfOptions {
  repo: string
  file: string
  /** sha256 publicat: din catalog (model de catalog) sau din tree API (custom) */
  sha256: string
  modelsDir: string
  signal: AbortSignal
  onProgress: (done: number, total: number) => void
  /** token-ul din setari (hfToken); Optional */
  hfToken?: string
  testOrigin?: string | null
}

/** §5: un fisier HF in modelsDir, prin download.ts (row 18), cu numele de baza. */
export async function downloadHfModel(opts: DownloadHfOptions): Promise<string> {
  assertHfSource(opts.repo, opts.file)
  const base = basename(opts.file)
  if (!base || base === '.' || base === '..') {
    throw new Error(`Invalid Hugging Face file path '${opts.file}'`)
  }
  const headers: Record<string, string> = {}
  if (opts.hfToken) headers['Authorization'] = `Bearer ${opts.hfToken}`
  const url = `https://huggingface.co/${opts.repo}/resolve/main/${opts.file}`
  const dest = join(opts.modelsDir, base)
  try {
    await download(
      { url, dest, sha256: opts.sha256, ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}), ...(Object.keys(headers).length ? { headers } : {}) },
      opts.signal,
      opts.onProgress,
      { ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}) },
    )
  } catch (e) {
    const msg = (e as Error).message ?? ''
    if (!opts.hfToken && /HTTP 40[13]/.test(msg)) {
      // §8: gated repo fara token
      throw new Error('This model needs a Hugging Face token')
    }
    throw e
  }
  return dest
}
