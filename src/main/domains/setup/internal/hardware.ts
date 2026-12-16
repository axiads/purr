/**
 * Row 17 (setup design §3): sonda de hardware. Parser-ele sunt pure
 * si exportate pentru teste (S1, S2); probeHardware-le foloseste pe cele
 * reale. Comenzile externe pornesc cu execFile (argv, fara shell, timeout
 * 5 s): nvidia-smi (linux + windows), rocm-smi (doar linux), sysctl (doar
 * macOS). O comanda lipsa/devina produce o nota in HardwareReport.notes,
 * niciodata o eroare.
 */
import { execFile } from 'node:child_process'
import { mkdir, statfs } from 'node:fs/promises'
import { cpus, totalmem } from 'node:os'
import type { GpuInfo, HardwareReport } from '../../../../shared/contracts/setup'

const MIB = 1048576

/** Interogarea nvidia-smi verificata live pe masina ownerului (plan §0.1). */
export const NVIDIA_SMI_QUERY = '--query-gpu=name,memory.total,driver_version,compute_cap'

interface ExecResult {
  ok: boolean
  stdout: string
  /** ENOENT: binarul nu exista pe acest sistem */
  missing: boolean
}

function execQuiet(cmd: string, args: string[], timeoutMs = 5000): Promise<ExecResult> {
  return new Promise((resolve) => {
    // timeout-ul opreste comanda care atarne; un spawn esuat (ENOENT) nu
    // lasa timer in urma cat timp procesul parinte traiesc (app-ul), iar
    // scripturile de teste isi incheie procesul explicit (see knowledge note)
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, stdout: '', missing: (err as NodeJS.ErrnoException).code === 'ENOENT' })
        return
      }
      resolve({ ok: true, stdout: String(stdout ?? ''), missing: false })
    })
  })
}

/**
 * S1: o linie CSV nvidia-smi -> un GpuInfo. Campuri: name, memory.total (MiB),
 * driver_version, compute_cap. Linii garbag (sub 2 campuri, MiB care nu e
 * numar) sunt sarite; "N/A" devine lipsa, nu informatii inventate.
 */
export function parseNvidiaSmi(stdout: string): GpuInfo[] {
  const out: GpuInfo[] = []
  for (const line of String(stdout ?? '').split('\n')) {
    const t = line.trim()
    if (!t) continue
    const parts = t.split(',').map((p) => p.trim())
    if (parts.length < 2) continue
    const name = parts[0]
    const mib = Number(parts[1])
    if (!name || !Number.isFinite(mib) || mib < 0) continue
    const driver = parts[2] && parts[2] !== 'N/A' ? parts[2] : undefined
    const cap = parts[3] && parts[3] !== 'N/A' ? parts[3] : undefined
    out.push({
      vendor: 'nvidia',
      name,
      vramMiB: Math.round(mib),
      ...(driver ? { driver } : {}),
      ...(cap ? { computeCap: cap } : {}),
    })
  }
  return out
}

/**
 * S2: iesirea `rocm-smi --showmeminfo vram --showproductname --json`.
 * Forma e verificata impotriva sursei tool-ului vendor insusi
 * (/usr/libexec/rocm_smi/rocm_smi.py, pachetul rocm-smi-7.2.1-4.fc45 de pe
 * masina de test, 2026-12-15): JSON_DATA are chei 'card<N>' (:4459-4461),
 * showMemInfo scrie 'VRAM Total Memory (B)' / 'VRAM Total Used Memory (B)'
 * (:2472-2473), showProduct scrie 'Card Series' = numele de piata din
 * rsmi_dev_market_name_get (:2757, :424-438), iar --json exista (:4408);
 * varianta tool-ului nu are --parse. Numele de produs care nu se citeste
 * (lipsa / 'N/A') lasa numele = cheia cardului + o nota: astfel GPU-ul
 * devine "unsupported" in recommend.ts (decizia architectului din
 * QUESTIONS.md, raspuns 2026-12-15), in loc de un nume inventat.
 * Orice forma neinteleasa -> lista goala + nota, niciodata aruncare.
 */
export function parseRocmSmiJson(raw: string): { gpus: GpuInfo[]; notes: string[] } {
  const notes: string[] = []
  let data: unknown
  try {
    data = JSON.parse(String(raw ?? ''))
  } catch {
    return { gpus: [], notes: ['rocm-smi output was not valid JSON'] }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { gpus: [], notes: ['rocm-smi output was not a JSON object'] }
  }
  const gpus: GpuInfo[] = []
  for (const [card, val] of Object.entries(data as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    let vramMiB = 0
    let productName = ''
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const lower = k.toLowerCase()
      if (lower.includes('vram total memory')) {
        const n = typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.-]/g, ''))
        if (Number.isFinite(n) && n > 0) {
          vramMiB = Math.round(n / MIB)
        }
      } else if (lower.includes('card series')) {
        const name = String(v ?? '').trim()
        if (name && name !== 'N/A') productName = name
      }
    }
    if (!productName) {
      notes.push(`rocm-smi did not report a product name for ${card}; the GPU counts as Strata-unsupported until one is read`)
    }
    gpus.push({ vendor: 'amd', name: productName || card, vramMiB })
  }
  if (gpus.length === 0) notes.push('rocm-smi reported no AMD GPU')
  return { gpus, notes }
}

/** `sysctl -n hw.memsize` (octeti) -> numar, sau null cand lipseste/nu e numar. */
export function parseSysctlMemSize(stdout: string): number | null {
  const n = Number(String(stdout ?? '').trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

/** `sysctl -n machdep.cpu.brand_string` -> modelul CPU (trim), sau ''. */
export function parseSysctlBrand(stdout: string): string {
  return String(stdout ?? '').trim()
}

/** glibc din process.report.getReport().header (linux); lipsa -> undefined. */
export function glibcVersionFromReport(header: unknown): string | undefined {
  if (!header || typeof header !== 'object') return undefined
  const v = (header as Record<string, unknown>).glibcVersionRuntime
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function platformOf(): HardwareReport['platform'] {
  const p = process.platform
  return p === 'darwin' || p === 'win32' ? p : 'linux'
}

/**
 * Row 71: testul runtime al wizard-ului porneste cu hardware falsificat.
 * PURR_TEST_FAKE_HW poarta un HardwareReport JSON; e onorat DOAR cu
 * PURR_TEST_HIDDEN=1, aceeasi regula ca suprascrierea porturilor de sonde
 * (engines.ts, row 39). Cu el, sonda nu citeste niciun command de hardware.
 */
export function fakeHardwareFromEnv(env: NodeJS.ProcessEnv = process.env): Omit<HardwareReport, 'modelsDir'> | null {
  if (env['PURR_TEST_HIDDEN'] !== '1') return null
  const raw = env['PURR_TEST_FAKE_HW']
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<HardwareReport>
    if (typeof parsed.platform !== 'string' || !Array.isArray(parsed.gpus) || typeof parsed.totalRamMiB !== 'number') return null
    return {
      platform: parsed.platform as HardwareReport['platform'],
      arch: parsed.arch ?? 'x64',
      cpuModel: parsed.cpuModel ?? 'Fake CPU',
      cpuCores: parsed.cpuCores ?? 1,
      totalRamMiB: parsed.totalRamMiB,
      ...(parsed.unifiedMiB !== undefined ? { unifiedMiB: parsed.unifiedMiB } : {}),
      gpus: parsed.gpus,
      ...(parsed.glibc !== undefined ? { glibc: parsed.glibc } : {}),
      freeDiskMiB: parsed.freeDiskMiB ?? 0,
      notes: parsed.notes ?? [],
    }
  } catch {
    return null
  }
}

/**
 * Sonda completa. modelsDir trebuie sa existe (ecreata daca lipseste) pentru
 * statfs; la esec, freeDiskMiB 0 + nota (nu eroare).
 */
export async function probeHardware(opts: { modelsDir: string }): Promise<HardwareReport> {
  const fake = fakeHardwareFromEnv()
  if (fake) {
    return { ...fake, modelsDir: opts.modelsDir, notes: [...fake.notes, 'faked hardware (PURR_TEST_FAKE_HW)'] }
  }
  const platform = platformOf()
  const notes: string[] = []
  const cpuList = cpus()
  const totalRamMiB = Math.round(totalmem() / MIB)

  // glibc doar pe linux, din header-ul raportului process
  let glibc: string | undefined
  if (platform === 'linux') {
    try {
      const report = process.report.getReport() as { header?: unknown }
      glibc = glibcVersionFromReport(report?.header)
    } catch {
      glibc = undefined
    }
    if (!glibc) notes.push('glibc version unknown')
  }

  // GPU-uri
  const gpus: GpuInfo[] = []
  if (platform === 'linux' || platform === 'win32') {
    const smi = await execQuiet('nvidia-smi', [NVIDIA_SMI_QUERY, '--format=csv,noheader,nounits'])
    if (smi.ok) {
      gpus.push(...parseNvidiaSmi(smi.stdout))
    } else {
      notes.push(smi.missing ? 'nvidia-smi not found' : 'nvidia-smi did not answer')
    }
    if (platform === 'linux' && gpus.length === 0) {
      // --showproductname aduce 'Card Series' (numele de produs) langa VRAM,
      // intr-un singur call; ambele flag-uri si forma JSON sunt verificate in
      // sursa tool-ului vendor (see parseRocmSmiJson)
      const rocm = await execQuiet('rocm-smi', ['--showmeminfo', 'vram', '--showproductname', '--json'])
      if (rocm.ok) {
        const parsed = parseRocmSmiJson(rocm.stdout)
        gpus.push(...parsed.gpus)
        notes.push(...parsed.notes)
      } else if (rocm.missing) {
        notes.push('rocm-smi not found')
      } else {
        notes.push('rocm-smi did not answer')
      }
    }
    if (platform === 'win32' && gpus.length === 0) {
      notes.push('AMD/Intel GPU VRAM is not probed on Windows')
    }
  }

  // macOS: sysctl pentru memorie si brand; Apple Silicon = unified
  let unifiedMiB: number | undefined
  let appleSilicon = false
  let cpuModel = cpuList[0]?.model?.trim() || 'Unknown CPU'
  if (platform === 'darwin') {
    const mem = await execQuiet('sysctl', ['-n', 'hw.memsize'])
    const bytes = mem.ok ? parseSysctlMemSize(mem.stdout) : null
    const brandRes = await execQuiet('sysctl', ['-n', 'machdep.cpu.brand_string'])
    const brandString = brandRes.ok ? parseSysctlBrand(brandRes.stdout) : ''
    if (brandString) cpuModel = brandString
    // row 69: an x64 build of purr on Apple silicon runs under Rosetta and
    // process.arch says x64, so the Mac counted as Intel: no Apple GPU, Strata
    // "unsupported" (its Start hidden). Apple documents the sysctl
    // `sysctl.proc_translated` (1 = this process is translated by Rosetta,
    // "About the Rosetta translation environment"); the brand string of an
    // Apple chip starts with "Apple M".
    const translated = (await execQuiet('sysctl', ['-n', 'sysctl.proc_translated'])).stdout?.trim() === '1'
    appleSilicon = process.arch === 'arm64' || translated || /^Apple M/.test(brandString)
    if (appleSilicon) {
      unifiedMiB = bytes !== null && bytes > 0 ? Math.round(bytes / MIB) : totalRamMiB
      gpus.push({ vendor: 'apple', name: 'Apple Silicon', vramMiB: 0 })
    } else {
      notes.push('GPU VRAM is not probed on this Mac')
    }
  }

  // modelsDir: exista dupa ce cream folderul; statfs pe el
  let freeDiskMiB = 0
  try {
    await mkdir(opts.modelsDir, { recursive: true })
    const st = await statfs(opts.modelsDir)
    freeDiskMiB = Math.round((Number(st.bsize) * Number(st.bavail)) / MIB)
  } catch {
    notes.push('free disk space could not be determined')
  }

  return {
    platform,
    // row 69: the machine's architecture (arm64 on Apple silicon also under Rosetta)
    arch: appleSilicon ? 'arm64' : process.arch,
    cpuModel,
    cpuCores: cpuList.length,
    totalRamMiB,
    ...(unifiedMiB !== undefined ? { unifiedMiB } : {}),
    gpus,
    ...(glibc !== undefined ? { glibc } : {}),
    modelsDir: opts.modelsDir,
    freeDiskMiB,
    notes,
  }
}