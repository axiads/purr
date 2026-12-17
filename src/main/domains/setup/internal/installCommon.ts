/* Refactor C2: the release sources, the install options/result shapes and the layout helpers shared by every installer, moved verbatim from installers.ts. */
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { RM_RETRY } from '../../../lib/fsRetry'
import { basename, join } from 'node:path'
import type { EngineId, HardwareReport, SetupProgress } from '../../../../shared/contracts/setup'
import { binaryNames } from './engines'
import { download } from './download'
import { digestSha256, type ReleaseAsset } from './releases'

/** §0.2: release-urile Ollama vin de pe ollama/ollama. */
export const OLLAMA_OWNER = 'ollama'
export const OLLAMA_REPO = 'ollama'
/** §0.3: nightly-urile llama.cpp vin de pe ggml-org/llama.cpp. */
export const LLAMACPP_RELEASE_BASE = 'https://github.com/ggml-org/llama.cpp/releases/download'
/** §0.4: Strata (Niko1221); installer-ul per-user install.sh / install.ps1 e un asset de release. */
export const STRATA_OWNER = 'Niko1221'
export const STRATA_REPO = 'Strata'
export const STRATA_RELEASE_BASE = 'https://github.com/Niko1221/Strata/releases/download'
/** §0.5: Basalt (jesdga95). */
export const BASALT_OWNER = 'jesdga95'
export const BASALT_REPO = 'basalt'
export const BASALT_RELEASE_BASE = 'https://github.com/jesdga95/basalt/releases/download'

/** §5 / row: macOS primeste mesajul explicit, fara automatism dmg (R10). */
export const OLLAMA_DARWIN_MESSAGE = 'Install Ollama from ollama.com, then press Retry'

export interface InstallProgressFn {
  (phase: SetupProgress['phase'], message?: string, bytes?: { done: number; total: number }): void
}

export interface InstallOptions {
  enginesDir: string
  hardware: HardwareReport
  signal: AbortSignal
  onProgress: InstallProgressFn
  /** default: currentTestOrigin() (PURR_SETUP_TEST_ORIGIN) */
  testOrigin?: string | null
  /** platforma tinta; default: hardware.platform (testele injectioneaza) */
  platform?: 'linux' | 'win32' | 'darwin'
  /** PATH pentru rezolvarea uv/strata; default process.env.PATH (teste: un PATH temporal) */
  pathEnv?: string
  /** home pentru binarul strata + installer; default os.homedir() (teste: HOME temporal) */
  homeDir?: string
  /** XDG_DATA_HOME pentru installer-ul Strata; neconfigurat => installerul foloseste ~/.local/share */
  xdgDataHome?: string
  /** LOCALAPPDATA pentru binarul strata pe Windows */
  localAppData?: string
}

export interface InstallResult {
  version: string
  binary: string
}

/* ================= unelte de layout ================= */

/** Tag-ul unui release, sigur ca nume de folder (v0.40.22 -> v0.40.22). */
export function safeTag(tag: string): string {
  const t = String(tag ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '_')
  if (!t) throw new Error('The release tag is empty; refusing to guess an install folder')
  return t
}

/**
 * Binarul dintr-un arbore extras: intai ca nume relativ cunoscut (bin/ollama,
 * llama-server), apoi o cautare de adancime <= 3 pentru numele de baza.
 * Intoarce calea relativa gasita sau null.
 */
export function findBinaryRel(root: string, names: string[]): string | null {
  for (const name of names) {
    const p = join(root, name)
    if (existsSync(p) && statSync(p).isFile()) return name
  }
  const wanted = new Set(names.map((n) => basename(n)))
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 3) return null
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isFile() && wanted.has(e.name)) return full.slice(root.length + 1)
      if (e.isDirectory()) {
        const sub = walk(full, depth + 1)
        if (sub) return sub
      }
    }
    return null
  }
  return walk(root, 1)
}

/**
 * Dupа extragere, binarul trebuie sa fie unde il gaseste detectia (engines.ts:
 * <enginesDir>/<id>/<versiune>/<binaryNames>). Arhivele cu un singur
 * folder-top (llama.cpp: llama-b<tag>-bin-.../llama-server) se flatten-eaza;
 * layout-ul documentat ollama (bin/ + lib/, docs.ollama.com/linux) ramane
 * ca atare (binaryNames includes 'bin/ollama'); alt layout = eroare zgomotoasa.
 */
export function normalizeInstallLayout(root: string, engine: EngineId, platform: string): string {
  const names = binaryNames(engine, platform)
  const rel = findBinaryRel(root, names)
  if (!rel) {
    throw new Error(
      `The extracted ${engine} archive does not contain its binary (${names.join(', ')}); refusing to guess the layout`,
    )
  }
  if (names.includes(rel)) return rel
  // gasit in interior: un singur folder-top -> muta continutul lui in root
  const top = rel.split(/[\\/]/)[0]
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    throw new Error(`Unexpected ${engine} install layout: ${rel}`)
  }
  if (entries.length === 1 && statSync(join(root, top)).isDirectory()) {
    // continutul folderului-top se muta in root (nu intrarea insasi)
    for (const name of readdirSync(join(root, top))) {
      renameSync(join(root, top, name), join(root, name))
    }
    rmSync(join(root, top), { recursive: true, force: true, ...RM_RETRY })
    const after = findBinaryRel(root, names)
    if (after) return after
  }
  throw new Error(`Unexpected ${engine} install layout: ${rel}; purr does not guess where the binary lives`)
}

/** Download-ul unui asset de release intr-un folder de staging, cu digest-ul sau. */
export async function downloadAsset(
  asset: ReleaseAsset,
  fallbackBase: string,
  tag: string,
  stageDir: string,
  opts: InstallOptions,
): Promise<string> {
  const sha = digestSha256(asset)
  if (!sha) {
    throw new Error(
      `Asset ${asset.name} has no published SHA-256 digest; purr does not download files without a published hash`,
    )
  }
  const url =
    typeof asset.browser_download_url === 'string' && asset.browser_download_url
      ? asset.browser_download_url
      : `${fallbackBase}/${tag}/${asset.name}`
  // row 85 (F11): the release's asset name never chooses the folder (the
  // same sanitizing as the update download, updates/internal/service.ts)
  const dest = join(stageDir, basename(asset.name).replace(/[^A-Za-z0-9._-]/g, '_'))
  await mkdir(stageDir, { recursive: true })
  await download(
    { url, dest, sha256: sha, ...(typeof asset.size === 'number' ? { sizeBytes: asset.size } : {}) },
    opts.signal,
    (done, total) => opts.onProgress('download', undefined, { done, total }),
    { ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}) },
  )
  opts.onProgress('verify', `SHA-256 verified for ${asset.name}`)
  return dest
}

/**
 * Merges an add-on archive over an install, the way the docs' `tar x` into
 * the same directory does (docs.ollama.com/linux: 'also download and
 * extract the additional ROCm package' into /usr; docs.ollama.com/windows:
 * 'extract additional packages into the same directory'): folders that
 * exist on both sides are merged, a file in both is replaced by the add-on's.
 */
export function mergeTreeOver(src: string, dest: string): void {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, e.name)
    const to = join(dest, e.name)
    if (e.isDirectory() && existsSync(to) && statSync(to).isDirectory()) {
      mergeTreeOver(from, to)
      continue
    }
    if (existsSync(to)) rmSync(to, { recursive: true, force: true })
    renameSync(from, to)
  }
}

/** Muta recursiv tot ce e in src in dest (fused); o coliziune de fisiere e eroare. */
export function moveTreeContents(src: string, dest: string): void {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, e.name)
    const to = join(dest, e.name)
    if (existsSync(to)) {
      throw new Error(`Cannot merge ${e.name}: ${dest} already contains it`)
    }
    renameSync(from, to)
  }
}
