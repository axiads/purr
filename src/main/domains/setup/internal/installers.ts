/**
 * Row 19 (setup design §5): instalatoarele per motor.
 *
 * Ollama: release-ul oficial (fetchLatestRelease + pickAsset din row 18),
 * download cu SHA-256 publicat (decizia 4), extragere in
 * <enginesDir>/ollama/<tag>/ conform layout-ului documentat tar (docs.ollama.com/linux:
 * "tar x -C /usr" produce bin/ + lib/, deci in <folder> produces <folder>/bin/
 * + <folder>/lib/). macOS: ollama-darwin.tgz NU e confirmat ca contine CLI-ul
 * (docs.ollama.com/macos documenteaza doar dmg + Ollama.app/Contents/Resources/
 * ollama), deci decizia safe din row: "Install Ollama from ollama.com, then
 * press Retry" (R10, §9.4). Un Ollama de sistem e folosit ca atare, niciodata
 * actualizat sau indepartat de purr (§8).
 *
 * llama.cpp: nightly-ul (fetchLlamacppNightlyRelease), pickAsset dupa GPU si
 * driver (CUDA/ROCm/Vulkan/CPU + arhiva cudart), fiecare asset verificat cu
 * digest-ul publicat, extragere in <enginesDir>/llamacpp/<tag>/ cu flattening
 * pentru folderul-top al arhivei.
 *
 * Modele: GGUF/.basalt de pe Hugging Face prin download.ts (row 18); sha256
 * pentru un download custom vine din tree API (lfs.oid, §0.7), iar un model
 * de catalog isi foloseste sha256-ul din catalog (row clarification).
 *
 * Fara elevation (§6): doar dezarhivare in foldere per user; installer-ul
 * Strata e rulat ca user (bash <file> / powershell -File <file>). Row 20 adaugа
 * strata/basalt/vllm/uv: instalatoarele lor, runCommand si rezolvarea binarelor.
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { RM_RETRY } from '../../../lib/fsRetry'
import { join } from 'node:path'
import { binaryNames } from './engines'
import { download } from './download'
import { fetchLatestRelease, fetchLlamacppNightlyRelease, pickAsset } from './releases'
import { extractArchive } from './archive'
import { type InstallOptions, type InstallResult, LLAMACPP_RELEASE_BASE, OLLAMA_DARWIN_MESSAGE, OLLAMA_OWNER, OLLAMA_REPO, downloadAsset, findBinaryRel, mergeTreeOver, moveTreeContents, normalizeInstallLayout, safeTag } from './installCommon'
export { BASALT_OWNER, BASALT_RELEASE_BASE, BASALT_REPO, LLAMACPP_RELEASE_BASE, OLLAMA_DARWIN_MESSAGE, OLLAMA_OWNER, OLLAMA_REPO, STRATA_OWNER, STRATA_RELEASE_BASE, STRATA_REPO, findBinaryRel, normalizeInstallLayout, safeTag } from './installCommon'
export type { InstallOptions, InstallProgressFn, InstallResult } from './installCommon'
export { assertHfSource, downloadHfModel, resolveHfFileSha } from './hfDownload'
export type { DownloadHfOptions } from './hfDownload'
export { assertCustomSource, listOllamaModels, pullOllamaModel } from './ollamaPull'
export type { PullEvent, PullOptions } from './ollamaPull'
export { installBasalt, installStrata, installUv, installVllm, resolveStrataBinary } from './pythonEngines'
export type { RunCommandOptions, RunCommandResult, StrataBinaryOptions } from './pythonEngines'

/* ================= Ollama (§5) ================= */

export async function installOllama(opts: InstallOptions): Promise<InstallResult> {
  const platform = opts.platform ?? opts.hardware.platform
  // R10: continutul ollama-darwin.tgz nu e documentat (docs.ollama.com/macos
  // doar dmg + Ollama.app/Contents/Resources/ollama); safe default = mesajul.
  if (platform === 'darwin') {
    throw new Error(OLLAMA_DARWIN_MESSAGE)
  }
  opts.onProgress('queued')
  const release = await fetchLatestRelease(OLLAMA_OWNER, OLLAMA_REPO, {
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
  })
  const picked = pickAsset(release.assets, opts.hardware, 'ollama')
  const tag = safeTag(release.tag_name)
  const targetDir = join(opts.enginesDir, 'ollama', tag)
  const names = binaryNames('ollama', platform)
  if (findBinaryRel(targetDir, names)) {
    // deja instalat de purr: idempotent, fara download
    opts.onProgress('done', `Ollama ${tag} is already installed`)
    return { version: tag, binary: join(targetDir, findBinaryRel(targetDir, names) as string) }
  }
  const stageDir = join(opts.enginesDir, 'ollama', '.staging')
  // un folder de versiune fara binar (ramas de la o incercare esuata) e al
  // purr si nu e o instalare: se curata, altfel extractArchive refuza tinta
  // existenta la fiecare Retry
  await rm(targetDir, { recursive: true, force: true, ...RM_RETRY })
  let rel: string
  try {
    // the base archive (the ollama binary), then any add-on (AMD: the ROCm
    // package, which holds no binary) extracted over it in the same folder
    for (let i = 0; i < picked.assets.length; i++) {
      const a = picked.assets[i]
      opts.onProgress('download', `Downloading ${a.name} (${picked.description})`)
      const archive = await downloadAsset(a, `https://github.com/${OLLAMA_OWNER}/${OLLAMA_REPO}/releases/download`, tag, stageDir, opts)
      opts.onProgress('extract', `Extracting ${a.name} into engines/ollama/${tag}`)
      if (i === 0) {
        await extractArchive(archive, targetDir)
      } else {
        const mergeDir = `${targetDir}.merge-${i}`
        await rm(mergeDir, { recursive: true, force: true, ...RM_RETRY })
        await extractArchive(archive, mergeDir)
        mergeTreeOver(mergeDir, targetDir)
        await rm(mergeDir, { recursive: true, force: true, ...RM_RETRY })
      }
      await rm(archive, { force: true })
    }
    rel = normalizeInstallLayout(targetDir, 'ollama', platform)
  } catch (e) {
    // §8: un install esuat nu lasa o jumatate de motor in engines/
    await rm(targetDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    throw e
  } finally {
    await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  }
  opts.onProgress('done', `Ollama ${tag} installed`)
  return { version: tag, binary: join(targetDir, rel) }
}

/* ================= llama.cpp (§5) ================= */

export async function installLlamacpp(opts: InstallOptions): Promise<InstallResult> {
  opts.onProgress('queued')
  const release = await fetchLlamacppNightlyRelease({
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
  })
  const picked = pickAsset(release.assets, opts.hardware, 'llamacpp')
  const tag = safeTag(release.tag_name)
  const targetDir = join(opts.enginesDir, 'llamacpp', tag)
  const names = binaryNames('llamacpp', opts.platform ?? opts.hardware.platform)
  if (findBinaryRel(targetDir, names)) {
    opts.onProgress('done', `llama.cpp ${tag} is already installed`)
    return { version: tag, binary: join(targetDir, findBinaryRel(targetDir, names) as string) }
  }
  const stageDir = join(opts.enginesDir, 'llamacpp', '.staging')
  // ca la Ollama: un folder de versiune fara binar nu e o instalare
  await rm(targetDir, { recursive: true, force: true, ...RM_RETRY })
  let extracted = false
  try {
    for (let i = 0; i < picked.assets.length; i++) {
      const asset = picked.assets[i]
      opts.onProgress('download', `Downloading ${asset.name} (${picked.description})`)
      const archive = await downloadAsset(asset, LLAMACPP_RELEASE_BASE, tag, stageDir, opts)
      opts.onProgress('extract', `Extracting ${asset.name}`)
      if (i === 0) {
        // prima arhiva populateste tinta (extractArchive cere tinta absenta);
        // apoi layout-ul se normalizeaza
        await extractArchive(archive, targetDir)
        normalizeInstallLayout(targetDir, 'llamacpp', opts.platform ?? opts.hardware.platform)
        extracted = true
      } else {
        // arhivele suplimentare (cudart) se fuzioneaza in tinta existenta
        const mergeDir = `${targetDir}.merge-${i}`
        await rm(mergeDir, { recursive: true, force: true, ...RM_RETRY })
        await extractArchive(archive, mergeDir)
        // un folder-top intr-o arhiva de cudart se flatten-eaza inainte de fuziune
        const topEntries = readdirSync(mergeDir)
        if (topEntries.length === 1 && statSync(join(mergeDir, topEntries[0])).isDirectory()) {
          const inner = join(mergeDir, topEntries[0])
          moveTreeContents(inner, mergeDir)
          rmSync(inner, { recursive: true, force: true, ...RM_RETRY })
        }
        moveTreeContents(mergeDir, targetDir)
        await rm(mergeDir, { recursive: true, force: true, ...RM_RETRY })
      }
      await rm(archive, { force: true })
    }
  } catch (e) {
    // un install esuat nu lasa o jumatate de motor in engines/ (§8)
    if (extracted || existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    }
    throw e
  }
  await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  const rel = findBinaryRel(targetDir, names)
  if (!rel) {
    await rm(targetDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    throw new Error(`The extracted llama.cpp archives do not contain llama-server; refusing to guess the layout`)
  }
  opts.onProgress('done', `llama.cpp ${tag} installed`)
  return { version: tag, binary: join(targetDir, rel) }
}
