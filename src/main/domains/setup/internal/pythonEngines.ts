/* Refactor C2: the row 20 installers (uv, Strata, Basalt, vLLM), moved verbatim from installers.ts. */
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { RM_RETRY } from '../../../lib/fsRetry'
import { detachForTree, endChildTree, killTree } from '../../../lib/osCommand'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { binaryNames, findInPath, isExecutableFile } from './engines'
import { download } from './download'
import { fetchLatestRelease, pickAsset, pickUvAsset } from './releases'
import { extractArchive } from './archive'
import { streamLogs } from './runner'
import { resolveUv, resolveVllmBinary, UV_OWNER, UV_REPO, uvBinaryName } from './uv'
import { BASALT_OWNER, BASALT_RELEASE_BASE, BASALT_REPO, type InstallOptions, type InstallResult, STRATA_OWNER, STRATA_RELEASE_BASE, STRATA_REPO, downloadAsset, findBinaryRel, normalizeInstallLayout, safeTag } from './installCommon'

/* ================= row 20: strata / basalt / vllm / uv (§5) ================= */

export interface RunCommandOptions {
  binary: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  signal?: AbortSignal
  onLog?: (line: string) => void
  /** limita output-ului colectat (pentru mesajele de eroare); default 100000 */
  maxOutputChars?: number
}

export interface RunCommandResult {
  code: number | null
  output: string
}

/**
 * §5: "every child process is spawned with an argv array (no shell), its
 * stdout/stderr streamed as logLines." Ruleaza un program extern (installer-ul
 * Strata, uv sync, basalt doctor, vllm download-kernels), colecteaza output-ul
 * (pentru mesajele de eroare) si il da in stream ca logLines. Un esec de spawn
 * (ENOENT) respinge cu numele binarului; abort-ul omora copilul. Nu e timer de
 * timeout aici, deci capcana spawn-timeout-ENOENT nu se aplica.
 */
export interface RunCommandDeps {
  /** injected by the unit gate; defaults to process.platform */
  platform?: NodeJS.Platform
  /** the Windows tree kill (taskkill /t), injectable */
  killTreeFn?: (pid: number) => boolean
  /** after the process exited, how long its pipes may stay open (a
      grandchild that inherited them) before the call settles anyway */
  pipeGraceMs?: number
  /** after a cancel, how long before the tree gets SIGKILL */
  killGraceMs?: number
}

/** Row 85 (F04): after the process exits, the call settles within this
    much even when a grandchild still holds stdout/stderr open. */
export const RUN_COMMAND_PIPE_GRACE_MS = 2000
const RUN_COMMAND_KILL_GRACE_MS = 3000

export function runCommand(opts: RunCommandOptions, deps: RunCommandDeps = {}): Promise<RunCommandResult> {
  const platform = deps.platform ?? process.platform
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(opts.binary, opts.args, {
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // row 85 (F04): POSIX: the installer leads its own process group, so
        // a cancel reaches uv / install.sh / pip and their children too
        detached: detachForTree(platform),
      })
    } catch (e) {
      reject(e as Error)
      return
    }
    const maxOutput = opts.maxOutputChars ?? 100_000
    let output = ''
    let settled = false
    let exitCode: number | null = null
    let pipeTimer: ReturnType<typeof setTimeout> | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const endTree = (signal: NodeJS.Signals): void => {
      if (platform === 'win32') {
        // taskkill /pid N /t /f: the whole tree, always forceful
        endChildTree(child, signal, { platform, ...(deps.killTreeFn ? { killTreeFn: deps.killTreeFn } : {}) })
      } else if (typeof child.pid === 'number' && !killTree(child.pid, signal, { platform })) {
        try { child.kill(signal) } catch { /* already gone */ }
      }
    }
    const onAbort = (): void => {
      endTree('SIGTERM')
      if (platform !== 'win32') {
        killTimer = setTimeout(() => endTree('SIGKILL'), deps.killGraceMs ?? RUN_COMMAND_KILL_GRACE_MS)
        killTimer.unref?.()
      }
    }
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      opts.signal?.removeEventListener('abort', onAbort)
      if (pipeTimer) clearTimeout(pipeTimer)
      // a pending SIGKILL escalation (killTimer) stays armed: group members
      // that ignored SIGTERM outlive the direct child
      fn()
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (c: string) => {
      if (output.length < maxOutput) output += c
    })
    child.stderr?.on('data', (c: string) => {
      if (output.length < maxOutput) output += c
    })
    streamLogs(child, opts.onLog)
    child.once('error', (e) => {
      done(() => reject(new Error(`${opts.binary} could not be started: ${(e as Error).message}`)))
    })
    child.once('exit', (code) => {
      exitCode = code
      // row 85 (F04): 'close' waits for every holder of the pipes; a
      // grandchild that inherited them would keep it pending forever
      pipeTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        done(() => resolve({ code: exitCode, output }))
      }, deps.pipeGraceMs ?? RUN_COMMAND_PIPE_GRACE_MS)
      pipeTimer.unref?.()
    })
    child.once('close', (code) => {
      done(() => resolve({ code, output }))
    })
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** Ultimele linii ale unui output, pentru mesajele de eroare. */
function outputTail(output: string, lines = 3): string {
  const tail = output.trim().split('\n').slice(-lines).join('\n')
  return tail ? ` Last output: ${tail}` : ''
}

export interface StrataBinaryOptions {
  platform: string
  homeDir?: string
  pathEnv?: string
  localAppData?: string
}

/**
 * Duplica documentedLocations+findInPath din engines.ts pentru strata (row
 * 17), dar cu foldere/PATH injectate (teste: HOME temporal, niciodata PATH-ul
 * real). Ordinea din row: locatia documentata (installer-ul per-user o pune
 * acolo), apoi PATH.
 */
export function resolveStrataBinary(opts: StrataBinaryOptions): string | null {
  const win = opts.platform === 'win32'
  const locs: string[] = []
  if (win) {
    const lad = opts.localAppData ?? process.env['LOCALAPPDATA'] ?? ''
    if (lad) locs.push(join(lad, 'Strata', 'terminal', 'current', 'bin', 'strata.exe'))
  } else {
    const home = opts.homeDir ?? ''
    if (home) locs.push(join(home, '.local', 'bin', 'strata'))
  }
  for (const loc of locs) {
    if (isExecutableFile(loc, opts.platform)) return loc
  }
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
  const strataBin = win ? 'strata.exe' : 'strata'
  return findInPath(strataBin, pathEnv, opts.platform)
}

/** uv: cel de pe PATH sau cel dezarhivat in engines/uv/, altfel il instaleaza. */
async function ensureUv(opts: InstallOptions): Promise<string> {
  const platform = opts.platform ?? opts.hardware.platform
  const resolved = resolveUv({
    enginesDir: opts.enginesDir,
    ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
    platform,
  })
  if (resolved) return resolved
  const installed = await installUv(opts)
  return installed.binary
}

/**
 * §0.8 / §5: uv standalone official din release-ul astral-sh/uv in
 * engines/uv/<tag>/. Numele asset-urilor + digest-ul sha256 verificate in
 * metadata release-ului (decizia row 2026-12-15); download-ul e verificat cu
 * digest-ul publicat (decizia 4), ca la celelalte motoare.
 */
export async function installUv(opts: InstallOptions): Promise<InstallResult> {
  opts.onProgress('queued')
  const platform = opts.platform ?? opts.hardware.platform
  const release = await fetchLatestRelease(UV_OWNER, UV_REPO, {
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
  })
  const picked = pickUvAsset(release.assets, opts.hardware)
  const asset = picked.assets[0]
  const tag = safeTag(release.tag_name)
  const targetDir = join(opts.enginesDir, 'uv', tag)
  const name = uvBinaryName(platform)
  if (findBinaryRel(targetDir, [name])) {
    opts.onProgress('done', `uv ${tag} is already installed`)
    return { version: tag, binary: join(targetDir, findBinaryRel(targetDir, [name]) as string) }
  }
  const stageDir = join(opts.enginesDir, 'uv', '.staging')
  await rm(targetDir, { recursive: true, force: true, ...RM_RETRY })
  try {
    opts.onProgress('download', `Downloading ${asset.name} (${picked.description})`)
    const archive = await downloadAsset(asset, `https://github.com/${UV_OWNER}/${UV_REPO}/releases/download`, tag, stageDir, opts)
    opts.onProgress('extract', `Extracting into engines/uv/${tag}`)
    await extractArchive(archive, targetDir)
    await rm(archive, { force: true })
    // o arhiva uv cu un singur folder-top se flatten-eaza, ca la celelalte motoare
    let rel = findBinaryRel(targetDir, [name])
    if (rel && rel !== name) {
      const top = rel.split(/[\\/]/)[0]
      const entries = readdirSync(targetDir)
      if (entries.length === 1 && statSync(join(targetDir, top)).isDirectory()) {
        for (const entry of readdirSync(join(targetDir, top))) {
          renameSync(join(targetDir, top, entry), join(targetDir, entry))
        }
        rmSync(join(targetDir, top), { recursive: true, force: true, ...RM_RETRY })
        rel = findBinaryRel(targetDir, [name])
      }
    }
    if (!rel) {
      throw new Error(`The extracted uv archive does not contain its binary (${name}); refusing to guess the layout`)
    }
    const binary = join(targetDir, rel)
    if (platform !== 'win32') chmodSync(binary, 0o755)
    opts.onProgress('done', `uv ${tag} installed`)
    return { version: tag, binary }
  } catch (e) {
    await rm(targetDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    throw e
  } finally {
    await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  }
}

/**
 * §5 / §1.3: Strata se instaleaza cu installer-ul per-user al proiectului
 * (install.sh Linux/mac, install.ps1 Windows), descarcat cu digest verificat si
 * rulat ca user, fara elevation. Strata ajunge in locatiile lui documentate
 * (~/.local/bin/strata sau %LOCALAPPDATA%\\Strata\\...), nu in engines/.
 */
export async function installStrata(opts: InstallOptions): Promise<InstallResult> {
  opts.onProgress('queued')
  const platform = opts.platform ?? opts.hardware.platform
  const release = await fetchLatestRelease(STRATA_OWNER, STRATA_REPO, {
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
  })
  const picked = pickAsset(release.assets, opts.hardware, 'strata')
  const asset = picked.assets[0]
  const tag = safeTag(release.tag_name)
  const stageDir = join(opts.enginesDir, 'strata', '.staging')
  opts.onProgress('download', `Downloading ${asset.name}`)
  let installerPath: string
  try {
    installerPath = await downloadAsset(asset, STRATA_RELEASE_BASE, tag, stageDir, opts)
  } catch (e) {
    await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    throw e
  }
  const [bin, binArgs] =
    platform === 'win32'
      ? ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installerPath]]
      : ['bash', [installerPath]]
  const homeDir = opts.homeDir ?? homedir()
  const env: Record<string, string> = { HOME: homeDir }
  if (opts.xdgDataHome) env['XDG_DATA_HOME'] = opts.xdgDataHome
  opts.onProgress('install', 'Running the Strata installer')
  let result
  try {
    result = await runCommand({
      binary: bin,
      args: binArgs,
      env,
      signal: opts.signal,
      onLog: (line) => opts.onProgress('install', line),
    })
  } finally {
    await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  }
  if (result.code !== 0) {
    throw new Error(`The Strata installer failed (exit ${result.code}).${outputTail(result.output)}`)
  }
  const binary = resolveStrataBinary({
    platform,
    homeDir,
    ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
    ...(opts.localAppData !== undefined ? { localAppData: opts.localAppData } : {}),
  })
  if (!binary) {
    throw new Error('The Strata installer finished but the strata binary was not found in its documented location or on PATH')
  }
  opts.onProgress('done', `Strata ${tag} installed`)
  return { version: tag, binary }
}

/**
 * §5 / §0.5: Basalt doar cand e suportat (managerul poarta poarta de suport cu
 * unsupportedReasonFor); arhiva basalt-<v>-<os>-<arch> in engines/basalt/<tag>/,
 * apoi `uv sync` in ea (creeaza .venv), apoi `bin/basalt doctor` (output-ul e
 * afisat; un esec opreste instalarea cu mesajul doctorului).
 */
export async function installBasalt(opts: InstallOptions): Promise<InstallResult> {
  opts.onProgress('queued')
  const platform = opts.platform ?? opts.hardware.platform
  const release = await fetchLatestRelease(BASALT_OWNER, BASALT_REPO, {
    signal: opts.signal,
    ...(opts.testOrigin !== undefined ? { testOrigin: opts.testOrigin } : {}),
  })
  const picked = pickAsset(release.assets, opts.hardware, 'basalt')
  const asset = picked.assets[0]
  const tag = safeTag(release.tag_name)
  const targetDir = join(opts.enginesDir, 'basalt', tag)
  const names = binaryNames('basalt', platform)
  if (findBinaryRel(targetDir, names)) {
    opts.onProgress('done', `Basalt ${tag} is already installed`)
    return { version: tag, binary: join(targetDir, findBinaryRel(targetDir, names) as string) }
  }
  const stageDir = join(opts.enginesDir, 'basalt', '.staging')
  await rm(targetDir, { recursive: true, force: true, ...RM_RETRY })
  let extracted = false
  try {
    opts.onProgress('download', `Downloading ${asset.name} (${picked.description})`)
    const archive = await downloadAsset(asset, BASALT_RELEASE_BASE, tag, stageDir, opts)
    opts.onProgress('extract', `Extracting into engines/basalt/${tag}`)
    await extractArchive(archive, targetDir)
    normalizeInstallLayout(targetDir, 'basalt', platform)
    extracted = true
    await rm(archive, { force: true })
    const rel = findBinaryRel(targetDir, names)
    if (!rel) {
      throw new Error('The extracted Basalt archive does not contain bin/basalt; refusing to guess the layout')
    }
    const basaltBin = join(targetDir, rel)
    if (platform !== 'win32') chmodSync(basaltBin, 0o755)
    opts.onProgress('install', 'Running uv sync')
    const uv = await ensureUv(opts)
    const sync = await runCommand({
      binary: uv,
      args: ['sync'],
      cwd: targetDir,
      signal: opts.signal,
      onLog: (line) => opts.onProgress('install', line),
    })
    if (sync.code !== 0) {
      throw new Error(`uv sync failed (exit ${sync.code}).${outputTail(sync.output)}`)
    }
    opts.onProgress('install', 'Running basalt doctor')
    const doc = await runCommand({
      binary: basaltBin,
      args: ['doctor'],
      cwd: targetDir,
      signal: opts.signal,
      onLog: (line) => opts.onProgress('install', line),
    })
    if (doc.code !== 0) {
      throw new Error(`basalt doctor failed (exit ${doc.code}). ${doc.output.trim()}`)
    }
    opts.onProgress('done', `Basalt ${tag} installed`)
    return { version: tag, binary: basaltBin }
  } catch (e) {
    if (extracted || existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
    }
    throw e
  } finally {
    await rm(stageDir, { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  }
}

/**
 * §5 / §0.6: vLLM doar Linux + NVIDIA (managerul poarta poarta de suport); se
 * instaleaza intr-un venv uv in engines/vllm/: `uv venv --python 3.12 --seed
 * --managed-python`, `uv pip install vllm --torch-backend=auto`, apoi
 * `vllm download-kernels`. Greutatile se download-eaza de vLLM la primul serve
 * (doar log), nu aici.
 */
export async function installVllm(opts: InstallOptions): Promise<InstallResult> {
  opts.onProgress('queued')
  const platform = opts.platform ?? opts.hardware.platform
  const vllmDir = join(opts.enginesDir, 'vllm')
  const binary = resolveVllmBinary(opts.enginesDir, platform)
  if (existsSync(binary)) {
    opts.onProgress('done', 'vLLM is already installed')
    return { version: 'venv', binary }
  }
  await mkdir(vllmDir, { recursive: true })
  const uv = await ensureUv(opts)
  opts.onProgress('install', 'Creating the vLLM venv')
  const venv = await runCommand({
    binary: uv,
    args: ['venv', '--python', '3.12', '--seed', '--managed-python'],
    cwd: vllmDir,
    signal: opts.signal,
    onLog: (line) => opts.onProgress('install', line),
  })
  if (venv.code !== 0) {
    throw new Error(`uv venv failed (exit ${venv.code}).${outputTail(venv.output)}`)
  }
  opts.onProgress('install', 'Installing vLLM')
  const pip = await runCommand({
    binary: uv,
    args: ['pip', 'install', 'vllm', '--torch-backend=auto'],
    cwd: vllmDir,
    signal: opts.signal,
    onLog: (line) => opts.onProgress('install', line),
  })
  if (pip.code !== 0) {
    throw new Error(`uv pip install vllm failed (exit ${pip.code}).${outputTail(pip.output)}`)
  }
  if (!existsSync(binary)) {
    throw new Error('uv pip install vllm finished but the vllm binary is not in the venv; refusing to guess')
  }
  if (platform !== 'win32') chmodSync(binary, 0o755)
  opts.onProgress('install', 'Downloading vLLM kernels')
  const kern = await runCommand({
    binary,
    args: ['download-kernels'],
    cwd: vllmDir,
    signal: opts.signal,
    onLog: (line) => opts.onProgress('install', line),
  })
  if (kern.code !== 0) {
    throw new Error(`vllm download-kernels failed (exit ${kern.code}).${outputTail(kern.output)}`)
  }
  opts.onProgress('done', 'vLLM installed')
  return { version: 'venv', binary }
}
