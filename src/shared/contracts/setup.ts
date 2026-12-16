/**
 * Row 17 (setup design §2.1): tipurile wizard-ului de instalare
 * (hardware, motoare, catalog de modele, recomandari, progres). Doar tipuri:
 * fara importuri runtime, sigure pentru main, preload si renderer.
 */

export type EngineId = 'ollama' | 'llamacpp' | 'strata' | 'basalt' | 'vllm'

export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'unknown'
  name: string
  /** 0 cand nu se cunoaste; pe Apple Silicon vezi unifiedMiB */
  vramMiB: number
  /** ex. "620.85.02" */
  driver?: string
  /** ex. "8.6", "12.0" */
  computeCap?: string
}

export interface HardwareReport {
  platform: 'linux' | 'win32' | 'darwin'
  arch: string
  cpuModel: string
  cpuCores: number
  totalRamMiB: number
  /** Apple Silicon */
  unifiedMiB?: number
  gpus: GpuInfo[]
  /** Linux, din process.report header */
  glibc?: string
  modelsDir: string
  /** fs.statfs pe modelsDir */
  freeDiskMiB: number
  /** ex. "nvidia-smi not found" */
  notes: string[]
}

export interface EngineStatus {
  id: EngineId
  installed: 'purr' | 'system' | 'none'
  version?: string
  binary?: string
  running: boolean
  baseUrl?: string
  /** row 34 (C1): purr started this engine itself (the runner registry knows
   *  its children); the manager's Stop button is offered for those children
   *  only. Set by manager.detectWithRunner, never by engines.ts detection. */
  startedByPurr?: boolean
  supported: boolean
  /** ex. "Basalt needs an NVIDIA Blackwell GPU (compute 12.x)" */
  unsupportedReason?: string
}

export type ModelSource =
  | { kind: 'ollama'; tag: string }
  | { kind: 'hf'; repo: string; file: string; sha256: string }
  | { kind: 'strata'; family: string; model: string }

export interface CatalogModel {
  id: string
  engine: EngineId
  label: string
  sizeBytes: number
  /** bugetul de GPU necesar (greutate + headroom) */
  minVramMiB: number
  /** bugetul CPU / unificat necesar */
  minRamMiB: number
  context: number
  source: ModelSource
  sourceUrl: string
  /** data ISO cand au fost verificate dimensiunea/hash-ul */
  checkedAt: string
}

export interface Recommendation {
  engine: EngineId
  model: CatalogModel
  fit: 'gpu' | 'unified' | 'cpu'
  spareMiB: number
  reason: string
}

export interface SetupProgress {
  taskId: string
  kind: 'install-engine' | 'download-model' | 'start-engine'
  phase: 'queued' | 'download' | 'verify' | 'extract' | 'install' | 'start' | 'done' | 'error' | 'cancelled'
  bytesDone?: number
  bytesTotal?: number
  bytesPerSec?: number
  message?: string
  /** o linie din output-ul copilului, limitata la 500 de caractere */
  logLine?: string
}

/** Rezultatul canalului setup:probe (§2.2): hardware-ul + starea motoarelor. */
export interface SetupProbeResult {
  hardware: HardwareReport
  engines: EngineStatus[]
  /** row 60: settings.modelsDir names a folder main never approved through
   *  the folder picker; hardware.modelsDir is then the default folder purr
   *  uses instead. Absent when there is no custom folder or it is approved. */
  modelsDirUnapproved?: string
}

/**
 * Rezultatul canalele setup:install / setup:download / setup:start (row 19,
 * §2.2): un task pornit in main; progresul si esecurile lui vin pe
 * setup:progress (throttled), anularea pe setup:cancel.
 */
export interface SetupTaskResult {
  taskId: string
}

/**
 * Row 21 (§7 managerul de motoare si modele): un model cunoscut de purr,
 * din catalog sau un fisier GGUF custom deja descarcat in modelsDir.
 * `id`-ul unui fisier custom are forma `hf:<repo>/<fisier>` cand repo-ul e
 * cunoscut (sidecar-ul scris la download) si `hf:local/<fisier>` cand nu e;
 * start/remove il accepta in ambele forme (numai basename-ul conteaza).
 */
export interface LocalModelInfo {
  id: string
  engine: EngineId
  label: string
  sizeBytes: number
  /** true cand fisierul e deja in modelsDir (sau tag-ul exista in Ollama) */
  downloaded: boolean
  /** true cand nu vine din catalog (download custom) */
  custom: boolean
}