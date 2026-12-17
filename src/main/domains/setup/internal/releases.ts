/**
 * Row 18 (setup design §4.2): cautarea release-urilor.
 * GET https://api.github.com/repos/<owner>/<repo>/releases/latest,
 * neautentificat, cache 10 minute. llama.cpp (§0.3): release-ul "latest" nu
 * poarta binare, ci doar nightly-tag.txt; binarele sunt pe prerelease-ul din
 * acel fisier (fallback: primul tag b<cifre> din body-ul release-ului, §4.2).
 * pickAsset(assets, hardware, engine) e pur: potrivește numele dupa tipare si
 * esueaza zgomotos ("No suitable <engine> build for ..."), niciodata
 * download-eaza/ghiceste altceva. SHA-256 vine din digest-ul asset-ului.
 *
 * Limite de rata GitHub (60/o ora, neautentificat): eroare care numește
 * limita si ora de reset (§8).
 */
import type { EngineId, HardwareReport } from '../../../../shared/contracts/setup'
import { parseDriverMajor } from './recommend'
import { fetchSource } from './sourceOrigin'

export const RELEASE_CACHE_TTL_MS = 10 * 60 * 1000

export const GITHUB_API_ORIGIN = 'https://api.github.com'

/** Un asset din API-ul GitHub (campurile de care are nevoie purr). */
export interface ReleaseAsset {
  name: string
  /** 'sha256:<hex>' - GitHub il publica pe fiecare asset (§0.2, §0.3) */
  digest?: string | null
  size?: number
  browser_download_url?: string
}

export interface ReleaseInfo {
  tag_name: string
  prerelease: boolean
  body: string
  assets: ReleaseAsset[]
}

export interface ReleaseOptions {
  signal?: AbortSignal
  /** default: Date.now */
  now?: () => number
  /** default: currentTestOrigin() (PURR_SETUP_TEST_ORIGIN) */
  testOrigin?: string | null
}

interface CacheEntry {
  at: number
  data: ReleaseInfo
}

const releaseCache = new Map<string, CacheEntry>()

/** Doar pentru teste: golește cache-ul de 10 minute. */
export function clearReleaseCache(): void {
  releaseCache.clear()
}

function canonicalUrl(owner: string, repo: string, which: string): string {
  return `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${which}`
}

async function fetchReleaseJson(
  url: string,
  owner: string,
  repo: string,
  which: string,
  options: ReleaseOptions,
): Promise<ReleaseInfo> {
  const now = options.now ?? (() => Date.now())
  const cached = releaseCache.get(url)
  if (cached && now() - cached.at < RELEASE_CACHE_TTL_MS) return cached.data

  const res = await fetchSource(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'purr',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: options.signal,
    testOrigin: options.testOrigin,
  })

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    const remaining = res.headers.get('x-ratelimit-remaining')
    if ((res.status === 403 || res.status === 429) && remaining === '0') {
      const resetEpoch = Number(res.headers.get('x-ratelimit-reset'))
      const resetAt =
        Number.isFinite(resetEpoch) && resetEpoch > 0
          ? new Date(resetEpoch * 1000).toISOString()
          : 'unknown'
      throw new Error(
        `GitHub API rate limit reached (60 requests per hour unauthenticated); the limit resets at ${resetAt}`,
      )
    }
    if (res.status === 404) {
      throw new Error(`No GitHub release found for ${owner}/${repo} (${which})`)
    }
    throw new Error(`GitHub API request failed: HTTP ${res.status} for ${url}`)
  }

  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw new Error(`GitHub API answered invalid JSON for ${url}`)
  }
  const release = validateRelease(data, url)
  releaseCache.set(url, { at: now(), data: release })
  return release
}

function validateRelease(data: unknown, url: string): ReleaseInfo {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`GitHub API answered an unexpected shape for ${url}`)
  }
  const r = data as Record<string, unknown>
  const tagName = typeof r['tag_name'] === 'string' ? (r['tag_name'] as string) : ''
  if (!tagName) throw new Error(`GitHub API answer for ${url} has no tag_name`)
  const assets: ReleaseAsset[] = []
  if (Array.isArray(r['assets'])) {
    for (const a of r['assets'] as unknown[]) {
      if (!a || typeof a !== 'object') continue
      const ar = a as Record<string, unknown>
      if (typeof ar['name'] !== 'string') continue
      assets.push({
        name: ar['name'] as string,
        digest: typeof ar['digest'] === 'string' ? (ar['digest'] as string) : null,
        ...(typeof ar['size'] === 'number' ? { size: ar['size'] as number } : {}),
        ...(typeof ar['browser_download_url'] === 'string'
          ? { browser_download_url: ar['browser_download_url'] as string }
          : {}),
      })
    }
  }
  return {
    tag_name: tagName,
    prerelease: r['prerelease'] === true,
    body: typeof r['body'] === 'string' ? (r['body'] as string) : '',
    assets,
  }
}

/** §4.2: releases/latest, neautentificat, cache 10 minute. */
export function fetchLatestRelease(
  owner: string,
  repo: string,
  options: ReleaseOptions = {},
): Promise<ReleaseInfo> {
  const url = canonicalUrl(owner, repo, 'latest')
  return fetchReleaseJson(url, owner, repo, 'latest', options)
}

/** §4.2: releases/tags/<tag> - pe llama.cpp aici traiesc binarele nightly. */
export function fetchReleaseByTag(
  owner: string,
  repo: string,
  tag: string,
  options: ReleaseOptions = {},
): Promise<ReleaseInfo> {
  const url = canonicalUrl(owner, repo, `tags/${encodeURIComponent(tag)}`)
  return fetchReleaseJson(url, owner, repo, `tags/${tag}`, options)
}

export const LLAMACPP_OWNER = 'ggml-org'
export const LLAMACPP_REPO = 'llama.cpp'

/**
 * §0.3/§4.2: release-ul "latest" llama.cpp poarta doar nightly-tag.txt;
 * tag-ul din fisier (fallback: primul b<cifre> din body) duce la prerelease-ul
 * cu binare. Fara tag gasit: eroare explicita, niciodata un tag ghicit.
 */
export async function fetchLlamacppNightlyRelease(options: ReleaseOptions = {}): Promise<ReleaseInfo> {
  const latest = await fetchLatestRelease(LLAMACPP_OWNER, LLAMACPP_REPO, options)
  const tagAsset = latest.assets.find((a) => a.name === 'nightly-tag.txt' && !!a.browser_download_url)
  if (tagAsset?.browser_download_url) {
    const res = await fetchSource(tagAsset.browser_download_url, {
      signal: options.signal,
      testOrigin: options.testOrigin,
    })
    if (res.ok) {
      const tag = (await res.text()).trim()
      if (tag) return fetchReleaseByTag(LLAMACPP_OWNER, LLAMACPP_REPO, tag, options)
    }
  }
  const fromBody = /b\d{3,}/.exec(latest.body)
  if (fromBody) {
    return fetchReleaseByTag(LLAMACPP_OWNER, LLAMACPP_REPO, fromBody[0], options)
  }
  throw new Error(
    'The llama.cpp nightly tag was not found: the latest release carries neither a nightly-tag.txt asset nor a tag in its body',
  )
}

/**
 * SHA-256 din digest-ul asset-ului (§4.2: "The SHA-256 comes from the asset's
 * digest"); null cand digest-ul lipsește sau nu e sha256:64 hex.
 */
export function digestSha256(asset: ReleaseAsset): string | null {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(String(asset?.digest ?? '').trim())
  return m ? m[1].toLowerCase() : null
}

/* ================= pickAsset (pur, §4.2) ================= */

export interface PickedBuild {
  /** asset-ele de download-uit (llama.cpp CUDA: binarul + arhiva lui cudart) */
  assets: ReleaseAsset[]
  /** numește tintele in erori si log-uri, ex. "linux-x64 + NVIDIA CUDA 13.5" */
  description: string
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function noMatch(engine: EngineId, description: string): Error {
  return new Error(`No suitable ${engine} build for ${description}`)
}

/** Un asset gasit dupa tipar, cu digest verificat (decizia 4). */
function withDigest(asset: ReleaseAsset | null, engine: EngineId, description: string): ReleaseAsset {
  if (!asset) throw noMatch(engine, description)
  if (!digestSha256(asset)) {
    throw new Error(
      `Asset ${asset.name} has no published SHA-256 digest; purr does not download files without a published hash`,
    )
  }
  return asset
}

function findAsset(assets: ReleaseAsset[], pattern: RegExp): ReleaseAsset | null {
  for (const a of assets) {
    if (pattern.test(a.name)) return a
  }
  return null
}

type GpuClass = 'nvidia' | 'amd' | 'other' | 'none'

function gpuClassFor(hardware: HardwareReport): GpuClass {
  const gpus = hardware?.gpus ?? []
  if (gpus.some((g) => g.vendor === 'nvidia')) return 'nvidia'
  if (gpus.some((g) => g.vendor === 'amd')) return 'amd'
  // §5: "Vulkan when a GPU without CUDA/ROCm is present"
  if (gpus.some((g) => g.vendor === 'intel' || (g.vramMiB > 0 && g.vendor !== 'apple'))) return 'other'
  return 'none'
}

/** Driverul NVIDIA (major), pentru alegerea build-ului CUDA (§5). */
function nvidiaDriverMajor(hardware: HardwareReport): number | null {
  const gpu = (hardware?.gpus ?? []).find((g) => g.vendor === 'nvidia')
  return gpu?.driver ? parseDriverMajor(gpu.driver) : null
}

function baseDescription(hardware: HardwareReport): string {
  const arch = hardware.arch === 'arm64' ? 'arm64' : 'x64'
  return `${hardware.platform}-${arch}`
}

function pickOllama(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  const amd = gpuClassFor(hardware) === 'amd'
  const arm = hardware.arch === 'arm64'
  if (hardware.platform === 'darwin') {
    // §5: tgz daca row 19 confirma ca contine CLI-ul; pickAsset doar potrivește numele
    const asset = withDigest(
      findAsset(assets, /^ollama-darwin\.tgz$/),
      'ollama',
      'macos',
    )
    return { assets: [asset], description: 'macos' }
  }
  const arch = arm ? 'arm64' : 'amd64'
  const os = hardware.platform === 'win32' ? 'windows' : 'linux'
  const ext = os === 'windows' ? 'zip' : 'tar.zst'
  const description = amd ? `${os}-${arch} + AMD ROCm` : `${os}-${arch}`
  // the base archive holds the ollama binary; on an AMD GPU the ROCm archive
  // is an add-on extracted over it ('also download and extract the
  // additional ROCm package', docs.ollama.com/linux; 'extract additional
  // packages into the same directory', docs.ollama.com/windows) - alone it
  // has no binary
  const base = withDigest(assets.find((a) => a.name === `ollama-${os}-${arch}.${ext}`) ?? null, 'ollama', description)
  if (!amd) return { assets: [base], description }
  const rocm = withDigest(assets.find((a) => a.name === `ollama-${os}-${arch}-rocm.${ext}`) ?? null, 'ollama', description)
  return { assets: [base, rocm], description }
}

function pickLlamacpp(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  const base = baseDescription(hardware)
  const arm = hardware.arch === 'arm64'
  const arch = arm ? 'arm64' : 'x64'
  const cls = gpuClassFor(hardware)

  if (hardware.platform === 'darwin') {
    const description = `macos-${arch}`
    const asset = withDigest(
      findAsset(assets, new RegExp(`^llama-.+-bin-macos-${arch}\\.tar\\.gz$`)),
      'llamacpp',
      description,
    )
    return { assets: [asset], description }
  }

  const linux = hardware.platform === 'linux'
  const osPart = linux ? 'ubuntu' : 'win'
  const ext = linux ? 'tar.gz' : 'zip'

  if (cls === 'nvidia') {
    // §5: CUDA by driver - >= 580 -> 13.x, altfel 12.x; plus arhiva cudart
    // corespunzatoare. Driver >= 580 ruleaza si un build 12.x (fallback),
    // un build 13.x NU ruleaza pe driver < 580 (decizia 4 / §0.4).
    const driver = nvidiaDriverMajor(hardware)
    const families = driver !== null && driver >= 580 ? ['13', '12'] : ['12']
    for (const family of families) {
      const bin = findAsset(
        assets,
        new RegExp(`^llama-.+-bin-${osPart}-cuda-${family}\\.\\d+-${arch}\\.${escapeRe(ext)}$`),
      )
      if (!bin) continue
      const verMatch = /cuda-(\d+\.\d+)/.exec(bin.name)
      const ver = verMatch ? verMatch[1] : ''
      const cudartPattern = linux
        ? new RegExp(`^cudart-llama-.+-bin-ubuntu-cuda-${escapeRe(ver)}-${arch}\\.tar\\.gz$`)
        : new RegExp(`^cudart-llama-bin-win-cuda-${escapeRe(ver)}-${arch}\\.zip$`)
      const cudart = findAsset(assets, cudartPattern)
      if (!cudart) {
        throw new Error(
          `The llama.cpp CUDA ${ver} build was found but its matching cudart archive is missing from the release; refusing to guess`,
        )
      }
      withDigest(bin, 'llamacpp', base)
      withDigest(cudart, 'llamacpp', base)
      return { assets: [bin, cudart], description: `${base} + NVIDIA CUDA ${ver}` }
    }
    throw noMatch('llamacpp', `${base} + NVIDIA CUDA ${families[0]}`)
  }

  if (cls === 'amd') {
    const pattern = linux
      ? new RegExp(`^llama-.+-bin-ubuntu-rocm-[\\d.]+-${arch}\\.tar\\.gz$`)
      : new RegExp(`^llama-.+-bin-win-rocm-[\\d.]+-${arch}\\.zip$`)
    const description = `${base} + AMD ROCm`
    const asset = withDigest(findAsset(assets, pattern), 'llamacpp', description)
    return { assets: [asset], description }
  }

  if (cls === 'other') {
    const pattern = linux
      ? new RegExp(`^llama-.+-bin-ubuntu-vulkan-${arch}\\.tar\\.gz$`)
      : new RegExp(`^llama-.+-bin-win-vulkan-${arch}\\.zip$`)
    const description = `${base} + Vulkan GPU`
    const asset = withDigest(findAsset(assets, pattern), 'llamacpp', description)
    return { assets: [asset], description }
  }

  // fara GPU: build-ul CPU. Tiparul e specific, ca sa nu prinda
  // cuda/rocm/vulkan/sycl/openvino/snapdragon (nume reale verificate in row).
  const pattern = linux
    ? new RegExp(`^llama-.+-bin-ubuntu-${arch}\\.tar\\.gz$`)
    : new RegExp(`^llama-.+-bin-win-cpu-${arch}\\.zip$`)
  const asset = withDigest(findAsset(assets, pattern), 'llamacpp', base)
  return { assets: [asset], description: base }
}

function pickBasalt(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  // §0.5: Linux x86-64 (glibc 2.38) sau Windows x64/arm64 - nu macOS
  if (hardware.platform === 'darwin') throw noMatch('basalt', baseDescription(hardware))
  const os = hardware.platform === 'win32' ? 'windows' : 'linux'
  const arch = hardware.arch === 'arm64' ? 'arm64' : 'x64'
  const ext = os === 'windows' ? 'zip' : 'tar.gz'
  const pattern = new RegExp(`^basalt-.+-${os}-${arch}\\.${escapeRe(ext)}$`)
  const description = `${os}-${arch}`
  const asset = withDigest(findAsset(assets, pattern), 'basalt', description)
  return { assets: [asset], description }
}

function pickStrata(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  // §1.3: installer-ul per-user al proiectului, folosit ca atare
  const name = hardware.platform === 'win32' ? 'install.ps1' : 'install.sh'
  const description = baseDescription(hardware)
  const asset = withDigest(
    assets.find((a) => a.name === name) ?? null,
    'strata',
    description,
  )
  return { assets: [asset], description }
}

/**
 * §0.8 / row 20: build-ul standalone official de uv (nu e un EngineId, deci
 * nu trece prin pickAsset). Numele asset-urilor au fost verificate in
 * metadata release-ului astral-sh/uv (decizia row 2026-12-15):
 * `uv-<triple>.tar.gz`
 * (linux/macos) si `uv-<triple>.zip` (windows), fiecare cu digest GitHub
 * `sha256:<hex>` (aceeasi forma pe care o parseaza digestSha256). Pe Linux
 * se prefera varianta gnu, musl e fallback. Pur ca pickAsset.
 */
function pickUv(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  const arm = hardware.arch === 'arm64'
  const arch = arm ? 'aarch64' : 'x86_64'
  const description = `${hardware.platform}-${arm ? 'arm64' : 'x64'}`
  let candidates: string[]
  if (hardware.platform === 'linux') {
    candidates = [`uv-${arch}-unknown-linux-gnu.tar.gz`, `uv-${arch}-unknown-linux-musl.tar.gz`]
  } else if (hardware.platform === 'darwin') {
    candidates = [`uv-${arch}-apple-darwin.tar.gz`]
  } else if (hardware.platform === 'win32') {
    candidates = [`uv-${arch}-pc-windows-msvc.zip`]
  } else {
    throw new Error(`No suitable uv build for ${description}`)
  }
  for (const name of candidates) {
    const asset = assets.find((a) => a.name === name)
    if (!asset) continue
    if (!digestSha256(asset)) {
      throw new Error(
        `Asset ${asset.name} has no published SHA-256 digest; purr does not download files without a published hash`,
      )
    }
    return { assets: [asset], description }
  }
  throw new Error(`No suitable uv build for ${description}`)
}

/** §0.8: alegerea pura a asset-ului standalone de uv dintr-un release astral-sh/uv. */
export function pickUvAsset(assets: ReleaseAsset[], hardware: HardwareReport): PickedBuild {
  if (!Array.isArray(assets)) throw new Error('pickUvAsset needs the release asset list')
  if (!hardware || typeof hardware !== 'object') throw new Error('pickUvAsset needs the hardware report')
  return pickUv(assets, hardware)
}

/**
 * §4.2: alegerea pura a asset-urilor unui release dupa nume, pentru
 * platforma/GPU/ driver-ul din HardwareReport. Fara potrivire: "No suitable
 * <engine> build for ...", niciodata un asset ghicit. Fiecare asset ales
 * trebuie sa aiba digest sha256 (decizia 4).
 */
export function pickAsset(assets: ReleaseAsset[], hardware: HardwareReport, engine: EngineId): PickedBuild {
  if (!Array.isArray(assets)) throw new Error('pickAsset needs the release asset list')
  if (!hardware || typeof hardware !== 'object') throw new Error('pickAsset needs the hardware report')
  switch (engine) {
    case 'ollama':
      return pickOllama(assets, hardware)
    case 'llamacpp':
      return pickLlamacpp(assets, hardware)
    case 'basalt':
      return pickBasalt(assets, hardware)
    case 'strata':
      return pickStrata(assets, hardware)
    default:
      // vllm nu se instaleaza dintr-un arhiva de release (uv/pip, §5)
      throw new Error(`pickAsset does not serve the ${engine} engine; it has no release archive to pick`)
  }
}