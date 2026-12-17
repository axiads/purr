/**
 * Row 17 (setup design §3): detectia motoarelor. Un motor e
 * 'purr' cand exista in <userData>/engines/<id>/<versiune>/, 'system' cand
 * binarul e gasit pe PATH sau in locatiile documentate (plan §3), altfel
 * 'none'. Starea "running" vine din porturile cunoscute: 11434 -> Ollama
 * (default-ul sau, plan 1.6), 8080 -> Strata (default-ul sau, plan 0.4);
 * 1234 nu e atribuit niciunui motor de instalare (e portul OpenAI-compatible
 * generic, vazut de sonda engine existenta). Suportul pe masina vine din
 * predicatele pure din recommend.ts.
 *
 * Detectia nu importa electron si nu citeaza setarile: tot ce e exterior
 * (platform, foldere, PATH, home, sonde de port) intra pe opts, ca testele
 * sa ruleze pe directoare temporare si porturi de test.
 */
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { EngineId, EngineStatus, HardwareReport } from '../../../../shared/contracts/setup'
import { applyProbePortOverride, probePortsFromEnv } from '../../../../shared/testProbePorts'
import { fetchJson, probeShape, PROBE_TIMEOUT_MS } from '../../providers/pure'
import { isBasaltSupported, isStrataSupported, isVllmSupported, unsupportedReasonFor } from './recommend'

export const ENGINE_IDS: EngineId[] = ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm']

/** Numele binarelor per motor (varianta .exe pe Windows). Row 19: arhiva
 *  Linux de Ollama se extrage dupa layout-ul documentat tar (docs.ollama.com/linux:
 *  "tar x -C /usr" => bin/ + lib/), deci in engines/ollama/<tag>/ binarul e
 *  bin/ollama; 'ollama' ramane first pentru instalările de sistem și pentru
 *  folderele fără bin/ (un zip Windows poate pune ollama.exe in radacina). */
export function binaryNames(engine: EngineId, platform: string): string[] {
  const base: Record<EngineId, string[]> = {
    ollama: ['ollama', join('bin', 'ollama')],
    llamacpp: ['llama-server'],
    strata: ['strata'],
    basalt: [join('bin', 'basalt')],
    vllm: ['vllm'],
  }
  const names = base[engine]
  return platform === 'win32' ? names.map((n) => `${n}.exe`) : names
}

/** Un fisier exec? (_pe Windows, exista = exec_; X_BIT nu exista acolo) */
export function isExecutableFile(path: string, platform: string): boolean {
  if (!existsSync(path)) return false
  if (platform === 'win32') return true
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Cauta un binar in directoarele din PATH (pathEnv), in ordinea lor.
 * Separatorul e al platformei (';' pe Windows, unde ':' apare in "C:\\...").
 */
export function findInPath(bin: string, pathEnv: string, platform: string): string | null {
  for (const dir of pathEnv.split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue
    const p = join(dir, bin)
    if (isExecutableFile(p, platform)) return p
  }
  return null
}

/** What resolveInstalledBinary reads: everything DetectOptions has except
 *  the parts that need a hardware report or port probes. Row 86: the
 *  manager's Strata inventory resolves the binary with the same rule as
 *  detection, without probing anything. */
export interface BinaryLookupOptions {
  platform: 'linux' | 'win32' | 'darwin'
  /** <userData>/engines */
  enginesDir: string
  /** default: process.env.PATH */
  pathEnv?: string
  /** default: os.homedir() */
  homeDir?: string
  /** default: process.env.LOCALAPPDATA (Windows) */
  localAppData?: string
  /** row 82: the binaries the user picked ('Use an existing install...'),
   *  already checked by main; default none */
  pickedPaths?: Partial<Record<EngineId, string>>
  /** row 82: STRATA_DATA_DIR / STRATA_BIN_DIR / XDG_DATA_HOME; default
   *  process.env (the tests pass their own) */
  env?: Record<string, string | undefined>
}

export interface DetectOptions extends BinaryLookupOptions {
  /** hardware pentru regulile de suport (EngineStatus.supported) */
  hardware: HardwareReport
  /** sondeaza un port: 'ollama' cand /api/tags raspunde, 'openai' cand /v1/models raspunde */
  probePort?: (baseUrl: string) => Promise<'ollama' | 'openai' | null>
  /** row 34 (C2): serverul de pe portul Strata isi dovedeste identitatea?
   *  default: defaultProbeStrataSignal (GET /health, "service": "strata") */
  probeStrataSignal?: (baseUrl: string) => Promise<boolean>
  /** row 82 part 5: purr's own Strata install ran (the system badge's tooltip) */
  strataByPurr?: boolean
}

/** Sonda implicita de port: aceeasi forma ca detectia de provideri existenta. */
export async function defaultProbePort(baseUrl: string): Promise<'ollama' | 'openai' | null> {
  const [tags, models] = await Promise.all([
    probeShape(`${baseUrl}/api/tags`),
    probeShape(`${baseUrl}/v1/models`),
  ])
  if (tags) return 'ollama'
  if (models) return 'openai'
  return null
}

/**
 * Row 34 (C2): semnalul Strata. Un server de pe portul 8080 e Strata doar cand
 * isi dovedeste identitatea: GET /health raspunde JSON cu "service": "strata"
 * (the Strata README, "Hosts, ports, access":
 * {"status": "ok", "max_context": 262144, "model": "qwen3.8-flash-next-iq3_s",
 * "images": true, "api_key": true, "image_generation": false, "loaded": true,
 * "service": "strata"}). Fara semnal, serverul ramane randul generic
 * "OpenAI-compatible server on :8080" (providers/detect.ts), niciodata Strata.
 * Verificat inainte de orice lansare: detectia ruleaza inainte ca purr sa
 * porneasca ceva, iar managerul pune aceeasi intrebare inainte de a folosi
 * (ensureStrataRunning) un server existent pe port.
 */
export async function defaultProbeStrataSignal(baseUrl: string): Promise<boolean> {
  try {
    const body = (await fetchJson(`${baseUrl}/health`, PROBE_TIMEOUT_MS)) as { service?: unknown } | null
    return body !== null && typeof body === 'object' && body.service === 'strata'
  } catch {
    return false
  }
}

/**
 * Un motor instalat de purr: <enginesDir>/<id>/<versiune>/<binar>. Versiunea
 * e numele folderului (plan 1.2); cel mai mult un folder de versiune e
 * considerat (alphabetic, primul care contine binarul).
 */
function findPurrInstall(engine: EngineId, opts: BinaryLookupOptions): { version: string; binary: string } | null {
  const root = join(opts.enginesDir, engine)
  if (!existsSync(root)) return null
  // vLLM is installed by purr into its own venv, <enginesDir>/vllm/.venv
  // (uv.ts resolveVllmBinary), not into a version folder: without this the
  // vLLM purr installed was never found (no start form, no uninstall)
  if (engine === 'vllm') {
    const venv = opts.platform === 'win32' ? join(root, '.venv', 'Scripts', 'vllm.exe') : join(root, '.venv', 'bin', 'vllm')
    if (isExecutableFile(venv, opts.platform)) return { version: 'venv', binary: venv }
  }
  let versions: string[] = []
  try {
    versions = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch {
    return null
  }
  for (const name of binaryNames(engine, opts.platform)) {
    for (const version of versions) {
      const bin = join(root, version, name)
      if (isExecutableFile(bin, opts.platform)) return { version, binary: bin }
    }
  }
  return null
}

/** Locatiile documentate in planul §3, pe platforma curenta. */
function documentedLocations(engine: EngineId, opts: BinaryLookupOptions): string[] {
  const win = opts.platform === 'win32'
  const localAppData = opts.localAppData ?? process.env['LOCALAPPDATA'] ?? ''
  switch (engine) {
    case 'ollama':
      if (win) return localAppData ? [join(localAppData, 'Programs', 'Ollama', 'ollama.exe')] : []
      if (opts.platform === 'darwin') return ['/Applications/Ollama.app/Contents/Resources/ollama']
      return ['/usr/local/bin/ollama', '/usr/bin/ollama']
    case 'strata': {
      // row 82: the official installers (Niko1221/Strata tools/packaging/
      // install.sh :20-27, :179-180 and install.ps1 :8-18, :115, :202) put
      // the CLI at <data>/terminal/current/bin/strata, with <data> =
      // STRATA_DATA_DIR, else $XDG_DATA_HOME/strata or ~/.local/share/strata
      // (Windows: %LOCALAPPDATA%\Strata), and link it from STRATA_BIN_DIR
      // (default ~/.local/bin) on Linux and macOS
      const env = opts.env ?? process.env
      const dataEnv = env['STRATA_DATA_DIR']
      if (win) {
        const data = dataEnv || (localAppData ? join(localAppData, 'Strata') : '')
        return data ? [join(data, 'terminal', 'current', 'bin', 'strata.exe')] : []
      }
      const home = opts.homeDir ?? ''
      const out: string[] = []
      const binDir = env['STRATA_BIN_DIR'] || (home ? join(home, '.local', 'bin') : '')
      if (binDir) out.push(join(binDir, 'strata'))
      const xdg = env['XDG_DATA_HOME']
      const data = dataEnv || (xdg ? join(xdg, 'strata') : home ? join(home, '.local', 'share', 'strata') : '')
      if (data) out.push(join(data, 'terminal', 'current', 'bin', 'strata'))
      return out
    }
    default:
      // llama.cpp, basalt si vllm nu au locatii documentate de system-install
      return []
  }
}

/**
 * Row 86: which binary of an installed engine detection finds - purr's own
 * install, the picked path, PATH, then the documented locations - without
 * any port probe. detectOne and the manager's Strata inventory share this
 * one rule ('when purr knows a Strata binary').
 */
export function resolveInstalledBinary(
  engine: EngineId,
  opts: BinaryLookupOptions,
): { installed: EngineStatus['installed']; version?: string; binary?: string; picked?: boolean } {
  const purr = findPurrInstall(engine, opts)
  let installed: EngineStatus['installed'] = 'none'
  let version: string | undefined
  let binary: string | undefined
  let picked = false
  const pickedPath = opts.pickedPaths?.[engine]
  if (purr) {
    installed = 'purr'
    version = purr.version
    binary = purr.binary
  } else if (pickedPath && isExecutableFile(pickedPath, opts.platform)) {
    // row 82: the binary the user picked (checked by main before it was
    // saved) counts like a found install
    installed = 'system'
    binary = pickedPath
    picked = true
  } else {
    const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
    for (const name of binaryNames(engine, opts.platform)) {
      // pe PATH sta binarul insusi ('basalt'), nu folderul de arhiva 'bin/basalt'
      const found = findInPath(basename(name), pathEnv, opts.platform)
      if (found) {
        installed = 'system'
        binary = found
        break
      }
    }
    if (installed === 'none') {
      for (const loc of documentedLocations(engine, opts)) {
        if (isExecutableFile(loc, opts.platform)) {
          installed = 'system'
          binary = loc
          break
        }
      }
    }
  }
  return { installed, ...(version ? { version } : {}), ...(binary ? { binary } : {}), ...(picked ? { picked } : {}) }
}

function detectOne(engine: EngineId, opts: DetectOptions, runningBaseUrl: string | null): EngineStatus {
  const supportedByHw =
    engine === 'strata' ? isStrataSupported(opts.hardware)
    : engine === 'basalt' ? isBasaltSupported(opts.hardware)
    : engine === 'vllm' ? isVllmSupported(opts.hardware)
    : true // ollama, llamacpp: mereu suportate (plan §3)

  const found = resolveInstalledBinary(engine, opts)
  const installed = found.installed
  const version = found.version
  const binary = found.binary
  const picked = found.picked === true

  const running = runningBaseUrl !== null
  return {
    id: engine,
    installed,
    ...(version ? { version } : {}),
    ...(binary ? { binary } : {}),
    running,
    ...(running ? { baseUrl: runningBaseUrl as string } : {}),
    supported: supportedByHw,
    ...(supportedByHw ? {} : { unsupportedReason: unsupportedReasonFor(engine, opts.hardware) }),
    ...(picked ? { pickedByUser: true } : {}),
    ...(engine === 'strata' && installed === 'system' && !picked && opts.strataByPurr === true ? { systemByPurr: true } : {}),
  }
}

/**
 * Detectia completa. Porturile se sondeaza in paralel; 11434 -> ollama,
 * 8080 -> strata (porturile default din plan 1.6 / 0.4). 1234 nu apartine
 * niciunui motor de instalare (decizie consemnata in QUESTIONS.md).
 *
 * Row 39: PURR_TEST_PROBE_PORTS poate suprascrie porturile de sonde (onorat
 * DOAR cu PURR_TEST_HIDDEN=1), ca instanta de test sa vada fake-urile suitei
 * pe porturile lor efemere in loc de porturile default. Productia pastreaza
 * 11434 / 8080.
 */
export async function detectEngines(opts: DetectOptions): Promise<EngineStatus[]> {
  const probe = opts.probePort ?? defaultProbePort
  const strataSignal = opts.probeStrataSignal ?? defaultProbeStrataSignal
  const probeMap = probePortsFromEnv(process.env)
  const ollamaUrl = applyProbePortOverride('http://127.0.0.1:11434', probeMap)
  const strataUrl = applyProbePortOverride('http://127.0.0.1:8080', probeMap)
  const [ollamaUp, strataUp] = await Promise.all([
    probe(ollamaUrl),
    probe(strataUrl),
  ])
  const ollamaRunning = ollamaUp === 'ollama' ? ollamaUrl : null
  // row 34 (C2): un raspuns OpenAI pe port nu e destul ca sa il chemam Strata;
  // serverul trebuie sa dovedeasca prin /health ("service": "strata"). Fara
  // semnal ramane randul generic de provider OpenAI-compatible, niciodata Strata.
  const strataProven = strataUp === 'openai' ? await strataSignal(strataUrl) : false
  const strataRunning = strataProven ? strataUrl : null
  return ENGINE_IDS.map((id) =>
    detectOne(id, opts, id === 'ollama' ? ollamaRunning : id === 'strata' ? strataRunning : null),
  )
}