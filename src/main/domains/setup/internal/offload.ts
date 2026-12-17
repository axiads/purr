/**
 * Offload-aware Optimize for Strata and Basalt: where the experts and the KV
 * cache of a large MoE model live (VRAM, pinned RAM, the model files on
 * disk), read from the engine's own monitoring endpoints, read-only (GET
 * only: no inference, no restart, no tuning call, no config edit). The I/O
 * (readStrataOffload / readBasaltOffload) is kept apart from the pure parts
 * (parse*, offloadSummary, offloadEngineFindings), which the tests drive
 * with fixtures.
 *
 * Every source, and why purr trusts it:
 *
 * Strata (docs/ of the 0.2.30 release):
 *  - GET /v1/telemetry, schema_version 1 (docs/TERMINAL_TELEMETRY_FIELDS.md:1-3
 *    'Terminal telemetry field contract (schema v1)'; model.id / model.context
 *    :9-10, devices[] :36, ram :37). Read only when schema_version is 1; any
 *    other schema is unknown.
 *  - GET /metrics (JSON): 'Everything the Monitor tab shows'
 *    (docs/DETAILS.md:487). Not versioned: purr reads it only when its
 *    engine block names an engine version, and every field on its own (a
 *    missing or odd one is unknown). The fields used:
 *     - requests[] hit_rate, pcie_share, file_blobs, file_mb, drafts_offered,
 *       drafts_accepted, and totals since the start (DETAILS.md:363-368:
 *       '`hit_rate` is the VRAM share of the experts looked up; experts the
 *       GPU reads over PCIe (`--pcie-frac`) are not in it');
 *     - engine.vram_free_mib, the free VRAM the engine measured once at
 *       start with everything loaded (the same name as the VRAM endpoint's
 *       field, docs/VRAM_ELASTIC.md:44, :153; the start-up figure of
 *       DETAILS.md:458-465);
 *     - engine.expert_slots / engine.experts (the expert cache in slots, one
 *       slot per expert; VRAM_ELASTIC.md:44 names expert_slots), engine.drafting
 *       and engine.context.
 *    Not read: conversation_cache disk fields (seen to disagree with the
 *    engine log), PCIe generation (it drops when the card idles), and the
 *    engine log (free text with no format promise).
 *
 * Basalt (docs/ of the 0.8.0 release):
 *  - GET /metrics?format=prometheus (docs/running.md:195; docs/metrics.md:3-45):
 *    basalt_kv_refused_total{reason}, basalt_preemptions_total,
 *    basalt_kv_cache_capacity_tokens, basalt_kv_cache_used_tokens_peak
 *    (metrics.md:24-30, :57; added in 0.8.0, docs/changelog/0.8.0.md:15),
 *    basalt_experts and basalt_gpu_expert_slots (the HELP lines of the
 *    exposition: 'Total number of routed experts', 'routed expert slots
 *    currently held on the GPU'), basalt_draft_tokens_total and
 *    basalt_draft_tokens_accepted_total ('draft acceptance overall',
 *    running.md:195).
 *  - GET /metrics (JSON): engine.version; engine.spill ('`experts`, `total`,
 *    `bytes`; `null` when nothing spilled') and requests[].ssd_share, both
 *    from 0.3.1 (docs/changelog/0.3.1.md:30-33); engine.expert_slots
 *    (running.md:185), engine.expert_total from 0.3.2
 *    (docs/changelog/0.3.2.md:35); engine.spec (docs/configuration/index.md:191:
 *    '`0` or `1` turns it off'); requests[].hit_rate and decode_tok_s (the
 *    stats page's request rows, running.md:163-165; null when every expert is
 *    resident).
 *  - `basalt doctor --json` (configuration/doctor-json.md) is a process, not
 *    an endpoint, and says nothing about where the experts are: not read.
 *
 * Findings exist only where the engine docs give a recommendation; each step
 * carries its citation in step.source. A hit rate alone is never a finding
 * (Basalt configuration/adaptive.md:25: 'a higher `hit` is not always
 * faster. Compare `tg`'; Strata DETAILS.md:366-367 says the same of
 * --pcie-frac). Neither engine documents a draft acceptance threshold, so
 * acceptance is in the summary only. Neither documents huge pages for these
 * models: purr never suggests them.
 */
import type { EngineId, OptimizeFinding } from '../../../../shared/contracts/setup'
import { PROBE_TIMEOUT_MS } from '../../providers/pure'

/** One engine's offload state as it reported it. null = unknown. */
export interface OffloadSnapshot {
  engine: 'strata' | 'basalt'
  /** the version the engine reported (Strata: its engine build in /metrics
   *  engine.version; Basalt: /metrics engine.version) */
  version: string | null
  /** the model the engine serves, as it names it */
  model: string | null
  /** the context in tokens the engine runs with */
  context: number | null
  /** routed experts in all, and how many the GPU holds */
  experts: number | null
  expertsOnGpu: number | null
  /** the VRAM share of the expert lookups of the newest request (0..1) */
  hitRate: number | null
  /** the decode speed of the newest request, tok/s */
  decodeTokS: number | null
  /** drafting: 'off', or the drafter's name ('mtp', 'on' when unnamed) */
  drafting: string | null
  draftsOffered: number | null
  draftsAccepted: number | null
  /** Strata: MiB of VRAM free at start with everything loaded */
  vramFreeMib: number | null
  /** experts read from the model files on disk */
  ssd: {
    /** Basalt engine.spill: experts only the file holds (0 = none) */
    experts: number | null
    bytes: number | null
    /** Strata: recent answers that read experts from the files, of the
     *  answers the ring holds */
    answersWithFileReads: number | null
    answers: number | null
  }
  /** Basalt KV pool (0.8.0+) */
  kv: {
    capacityTokens: number | null
    usedPeakTokens: number | null
    refused: number | null
    preemptions: number | null
  }
  /** owner 2026-12-17 (the telemetry panel): the cards' memory as the
   *  engine reports it - Strata /v1/telemetry devices[].mem_used/mem_total
   *  (TERMINAL_TELEMETRY_FIELDS.md:36), Basalt basalt_gpu_memory_used_bytes /
   *  _total_bytes (docs/metrics.md:35), summed over the cards */
  vram: { usedBytes: number | null; totalBytes: number | null }
  /** Basalt basalt_kv_cache_used_tokens now (docs/metrics.md) */
  kvUsedTokens: number | null
  /** Strata /metrics engine: the KV format and the context tokens whose KV
   *  stays on the GPU (the rest streams from RAM, DETAILS.md:253) */
  kvFormat: string | null
  kvResidentTokens: number | null
  /** Strata /metrics conversation_cache: parked conversations in RAM */
  convCache: { bytes: number | null; budgetMib: number | null }
  /** plain words about what could not be read */
  note?: string
}

/* ---------------- small readers ---------------- */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  // Strata writes some engine figures as strings ("pcie_frac": "0.35")
  if (typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v.trim())) return Number(v)
  return null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

/** A 'MAJOR.MINOR.PATCH' version as numbers; null when it is not one. */
export function parseVersion(v: string | null): [number, number, number] | null {
  if (!v) return null
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
}

/** a >= b for two parsed versions */
function atLeast(a: [number, number, number] | null, b: [number, number, number]): boolean {
  if (!a) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

function emptySnapshot(engine: 'strata' | 'basalt'): OffloadSnapshot {
  return {
    engine,
    vram: { usedBytes: null, totalBytes: null },
    kvUsedTokens: null,
    kvFormat: null,
    kvResidentTokens: null,
    convCache: { bytes: null, budgetMib: null },
    version: null,
    model: null,
    context: null,
    experts: null,
    expertsOnGpu: null,
    hitRate: null,
    decodeTokS: null,
    drafting: null,
    draftsOffered: null,
    draftsAccepted: null,
    vramFreeMib: null,
    ssd: { experts: null, bytes: null, answersWithFileReads: null, answers: null },
    kv: { capacityTokens: null, usedPeakTokens: null, refused: null, preemptions: null },
  }
}

/** The newest entry of a requests[] ring (by its time field; the order of
 *  the ring is not promised), or null. */
function newestRequest(list: unknown): Record<string, unknown> | null {
  if (!Array.isArray(list)) return null
  let best: Record<string, unknown> | null = null
  let bestTime = -Infinity
  for (const r of list) {
    if (!isRecord(r)) continue
    const t = num(r.time) ?? -Infinity
    if (best === null || t > bestTime) {
      best = r
      bestTime = t
    }
  }
  return best
}

/** A share 0..1, else null. */
function share(v: unknown): number | null {
  const n = num(v)
  return n !== null && n >= 0 && n <= 1 ? n : null
}

/* ---------------- Strata (pure) ---------------- */

/**
 * Strata's snapshot from its /metrics JSON and /v1/telemetry (either may be
 * null: not answered). Without an engine version in /metrics, nothing of
 * /metrics is read (unknown shape); telemetry counts only at schema 1.
 */
export function parseStrataOffload(metrics: unknown, telemetry: unknown): OffloadSnapshot {
  const snap = emptySnapshot('strata')
  // TERMINAL_TELEMETRY_FIELDS.md:1 'schema v1': another schema is unknown
  const tel = isRecord(telemetry) && telemetry.schema_version === 1 ? telemetry : null
  if (tel) {
    const model = isRecord(tel.model) ? tel.model : null
    snap.model = str(model?.id)
    snap.context = num(model?.context)
    const devices = Array.isArray(tel.devices) ? tel.devices.filter(isRecord) : []
    const used = devices.map((d) => num(d.mem_used))
    const total = devices.map((d) => num(d.mem_total))
    if (devices.length && used.every((x) => x !== null)) snap.vram.usedBytes = used.reduce((a, b) => (a as number) + (b as number), 0)
    if (devices.length && total.every((x) => x !== null)) snap.vram.totalBytes = total.reduce((a, b) => (a as number) + (b as number), 0)
  }
  const engine = isRecord(metrics) && isRecord(metrics.engine) ? metrics.engine : null
  snap.version = str(engine?.version)
  if (!engine || !parseVersion(snap.version)) {
    snap.note = metrics === null
      ? 'Strata did not answer /metrics, so purr cannot see where the model\'s experts are'
      : 'Strata\'s /metrics did not name an engine version purr can read, so purr shows nothing from it'
    return snap
  }
  const m = metrics as Record<string, unknown>
  snap.model = snap.model ?? str(engine.model)
  snap.context = snap.context ?? num(engine.context)
  snap.kvFormat = str(engine.kv)
  snap.kvResidentTokens = num(engine.kv_resident)
  const cc = isRecord(metrics) && isRecord((metrics as Record<string, unknown>).conversation_cache) ? (metrics as Record<string, unknown>).conversation_cache as Record<string, unknown> : null
  if (cc) snap.convCache = { bytes: num(cc.bytes), budgetMib: num(cc.budget_mib) }
  const experts = num(engine.experts)
  const slots = num(engine.expert_slots)
  if (experts !== null && experts > 0 && slots !== null && slots >= 0) {
    snap.experts = experts
    snap.expertsOnGpu = Math.min(slots, experts)
  }
  const free = num(engine.vram_free_mib)
  if (free !== null && free >= 0) snap.vramFreeMib = free
  const drafting = str(engine.drafting)
  if (drafting) snap.drafting = drafting.toLowerCase()
  const newest = newestRequest(m.requests)
  if (newest) {
    snap.hitRate = share(newest.hit_rate)
    const tps = num(newest.decode_tok_s)
    if (tps !== null && tps > 0) snap.decodeTokS = tps
  }
  // DETAILS.md:365-366: drafts_offered / drafts_accepted, with totals since
  // the start
  const totals = isRecord(m.totals) ? m.totals : null
  const offered = num(totals?.drafts_offered)
  const accepted = num(totals?.drafts_accepted)
  if (offered !== null && accepted !== null && offered >= 0 && accepted >= 0 && accepted <= offered) {
    snap.draftsOffered = offered
    snap.draftsAccepted = accepted
  }
  // DETAILS.md:363-365: file_blobs / file_mb are the expert reads from the
  // model files (the mapped and RAM-budget low-RAM modes, DETAILS.md:259-268)
  if (Array.isArray(m.requests)) {
    let answers = 0
    let withFile = 0
    for (const r of m.requests as unknown[]) {
      if (!isRecord(r)) continue
      const blobs = num(r.file_blobs)
      if (blobs === null) continue
      answers++
      if (blobs > 0) withFile++
    }
    if (answers > 0) {
      snap.ssd.answers = answers
      snap.ssd.answersWithFileReads = withFile
    }
  }
  return snap
}

/* ---------------- Basalt (pure) ---------------- */

/** One Prometheus sample: name, labels, value. */
export interface PromSample {
  name: string
  labels: Record<string, string>
  value: number
}

/** The text exposition format (running.md:195: 'text/plain; version=0.0.4'),
 *  only what purr reads: '# ' lines skipped, a sample a line. */
export function parsePrometheus(text: string): PromSample[] {
  const out: PromSample[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)/.exec(line)
    if (!m) continue
    const value = Number(m[4])
    if (!Number.isFinite(value)) continue
    const labels: Record<string, string> = {}
    if (m[3]) {
      const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g
      let lm: RegExpExecArray | null
      while ((lm = re.exec(m[3])) !== null) labels[lm[1]] = lm[2].replace(/\\(.)/g, '$1')
    }
    out.push({ name: m[1], labels, value })
  }
  return out
}

/** The sum of a metric's samples, null when it has none. */
function promSum(samples: PromSample[], name: string): number | null {
  let found = false
  let sum = 0
  for (const s of samples) {
    if (s.name !== name) continue
    found = true
    sum += s.value
  }
  return found ? sum : null
}

/** The versions the Basalt fields appeared in (changelog citations above). */
const BASALT_SPILL_SINCE: [number, number, number] = [0, 3, 1]
const BASALT_EXPERT_TOTAL_SINCE: [number, number, number] = [0, 3, 2]
const BASALT_KV_METRICS_SINCE: [number, number, number] = [0, 8, 0]

/**
 * Basalt's snapshot from its /metrics JSON and the Prometheus text (either
 * may be null). Keyed on engine.version: without a version purr can read,
 * nothing is read; each field counts only from the release that documents
 * it.
 */
export function parseBasaltOffload(metrics: unknown, promText: string | null): OffloadSnapshot {
  const snap = emptySnapshot('basalt')
  // the cards' memory and the KV in use: documented Prometheus series
  // (docs/metrics.md:35 and the KV table), read whatever the JSON says
  if (promText !== null) {
    const early = parsePrometheus(promText)
    snap.vram.usedBytes = promSum(early, 'basalt_gpu_memory_used_bytes')
    snap.vram.totalBytes = promSum(early, 'basalt_gpu_memory_total_bytes')
    snap.kvUsedTokens = promSum(early, 'basalt_kv_cache_used_tokens')
  }
  const engine = isRecord(metrics) && isRecord(metrics.engine) ? metrics.engine : null
  snap.version = str(engine?.version)
  const v = parseVersion(snap.version)
  if (!engine || !v) {
    snap.note = metrics === null
      ? 'Basalt did not answer /metrics, so purr cannot see where the model\'s experts are'
      : 'Basalt\'s /metrics did not name a version purr can read, so purr shows nothing from it'
    return snap
  }
  const m = metrics as Record<string, unknown>
  snap.model = str(engine.model)
  snap.context = num(engine.context)
  const prom = promText !== null ? parsePrometheus(promText) : []
  // experts: the Prometheus pair first, else the JSON engine block
  const pExperts = promSum(prom, 'basalt_experts')
  const pSlots = promSum(prom, 'basalt_gpu_expert_slots')
  const jExperts = atLeast(v, BASALT_EXPERT_TOTAL_SINCE) ? num(engine.expert_total) : null
  const jSlots = num(engine.expert_slots)
  const experts = pExperts ?? jExperts
  const slots = pSlots ?? jSlots
  if (experts !== null && experts > 0 && slots !== null && slots >= 0) {
    snap.experts = experts
    snap.expertsOnGpu = Math.min(slots, experts)
  }
  // configuration/index.md:191: spec '`0` or `1` turns it off'
  const spec = num(engine.spec)
  if (spec !== null) snap.drafting = spec <= 1 ? 'off' : 'on'
  const offered = promSum(prom, 'basalt_draft_tokens_total')
  const accepted = promSum(prom, 'basalt_draft_tokens_accepted_total')
  if (offered !== null && accepted !== null && offered >= 0 && accepted >= 0 && accepted <= offered) {
    snap.draftsOffered = offered
    snap.draftsAccepted = accepted
  }
  const newest = newestRequest(m.requests)
  if (newest) {
    // null when every expert is resident: unknown, which is fine
    snap.hitRate = share(newest.hit_rate)
    const tps = num(newest.decode_tok_s)
    if (tps !== null && tps > 0) snap.decodeTokS = tps
  }
  if (atLeast(v, BASALT_SPILL_SINCE)) {
    // changelog/0.3.1.md:32: engine.spill is null when nothing spilled
    if (engine.spill === null) {
      snap.ssd.experts = 0
    } else if (isRecord(engine.spill)) {
      snap.ssd.experts = num(engine.spill.experts)
      snap.ssd.bytes = num(engine.spill.bytes)
    }
    if (Array.isArray(m.requests)) {
      let answers = 0
      let withSsd = 0
      for (const r of m.requests as unknown[]) {
        if (!isRecord(r)) continue
        const s = share(r.ssd_share)
        // null: every expert resident, or the field is not there
        if (r.ssd_share === null || r.ssd_share === undefined) continue
        if (s === null) continue
        answers++
        if (s > 0) withSsd++
      }
      if (answers > 0) {
        snap.ssd.answers = answers
        snap.ssd.answersWithFileReads = withSsd
      }
    }
  }
  if (atLeast(v, BASALT_KV_METRICS_SINCE) && prom.length > 0) {
    snap.kv.capacityTokens = promSum(prom, 'basalt_kv_cache_capacity_tokens')
    snap.kv.usedPeakTokens = promSum(prom, 'basalt_kv_cache_used_tokens_peak')
    snap.kv.refused = promSum(prom, 'basalt_kv_refused_total')
    snap.kv.preemptions = promSum(prom, 'basalt_preemptions_total')
  }
  if (promText === null) snap.note = 'Basalt did not answer /metrics?format=prometheus, so its KV figures are unknown'
  return snap
}

/* ---------------- the summary (pure) ---------------- */

const pct = (n: number): number => Math.round(n * 100)
const grouped = (n: number): string => Math.round(n).toLocaleString('en-US')

/**
 * One plain line of what the engine reported, e.g. '31% of experts on the
 * GPU, 90% found there · MTP on, 82% of drafts accepted · 116 tok/s'. Only
 * numbers the engine reported; null when it reported none of them.
 */
export function offloadSummary(s: OffloadSnapshot): string | null {
  const parts: string[] = []
  if (s.experts !== null && s.expertsOnGpu !== null) {
    const all = s.expertsOnGpu >= s.experts
    let p = all ? 'every expert on the GPU' : `${Math.floor((s.expertsOnGpu / s.experts) * 100)}% of experts on the GPU`
    if (!all && s.hitRate !== null) p += `, ${pct(s.hitRate)}% found there`
    parts.push(p)
  }
  if (s.ssd.experts !== null && s.ssd.experts > 0) {
    parts.push(`${grouped(s.ssd.experts)} experts read from the SSD`)
  } else if (s.ssd.answersWithFileReads !== null && s.ssd.answersWithFileReads > 0 && s.ssd.answers !== null) {
    parts.push(`experts read from disk in ${s.ssd.answersWithFileReads} of the last ${s.ssd.answers} answers`)
  }
  if (s.drafting !== null) {
    let p = s.drafting === 'off' ? 'drafting off' : s.drafting === 'mtp' ? 'MTP on' : s.drafting === 'on' ? 'drafting on' : `drafting on (${s.drafting})`
    if (s.drafting !== 'off' && s.draftsOffered !== null && s.draftsAccepted !== null && s.draftsOffered > 0) {
      p += `, ${pct(s.draftsAccepted / s.draftsOffered)}% of drafts accepted`
    }
    parts.push(p)
  }
  if (s.kv.capacityTokens !== null && s.kv.capacityTokens > 0 && s.kv.usedPeakTokens !== null) {
    parts.push(`KV peak ${pct(Math.min(1, s.kv.usedPeakTokens / s.kv.capacityTokens))}% of its room`)
  }
  if (s.vramFreeMib !== null) parts.push(`${grouped(s.vramFreeMib)} MiB of VRAM free after loading`)
  if (s.decodeTokS !== null) parts.push(`${Math.round(s.decodeTokS)} tok/s`)
  if (parts.length === 0) return null
  const line = parts.join(' · ')
  return line.charAt(0).toUpperCase() + line.slice(1)
}

/* ---------------- the findings (pure) ---------------- */

/** Strata DETAILS.md:458-459: 'Below about 256 MiB it adds `LOW: requests
 *  may stall; add --vram-reserve-mib N`'. */
export const STRATA_LOW_VRAM_MIB = 256

/** The smallest context purr's apply lowers to: twice the agent's 16k need
 *  (optimize.ts AGENT_MIN_CONTEXT_TOKENS), so a lower context never trades
 *  one finding for another. purr's choice, not an engine figure. */
export const OFFLOAD_MIN_CONTEXT_TOKENS = 32768

/** Half the context (purr's step: the docs say 'a smaller --max-context' /
 *  'a shorter context' and give no figure), null when that would go below
 *  OFFLOAD_MIN_CONTEXT_TOKENS. */
export function halvedContext(context: number | null): number | null {
  if (context === null || context <= 0) return null
  const half = Math.floor(context / 2)
  return half >= OFFLOAD_MIN_CONTEXT_TOKENS ? half : null
}

/** A model purr launches, whose saved launch settings purr can change
 *  (setup:tuning:set): the engine, the model id the settings are kept
 *  under (Strata: the catalog id or `strata:<id>`), and what is saved now. */
export interface OffloadTuneTarget {
  engine: Extract<EngineId, 'strata' | 'basalt'>
  modelId: string
  overrides: Record<string, string>
}

/** The tune of a context override: Strata keeps 'context' ('128k' or a
 *  token count, tuning.ts normalizeTuningOverrides), Basalt 'maxContext'. */
function contextTune(target: OffloadTuneTarget | null, context: number): OptimizeFinding['tune'] | undefined {
  if (!target) return undefined
  if (target.engine === 'strata') {
    const value = context % 1024 === 0 ? `${context / 1024}k` : String(context)
    return { engine: 'strata', modelId: target.modelId, overrides: { ...target.overrides, context: value } }
  }
  return { engine: 'basalt', modelId: target.modelId, overrides: { ...target.overrides, maxContext: String(context) } }
}

/**
 * The findings of one snapshot. target: the model purr launches on this
 * engine (then the context findings carry a tune, and Apply saves it and
 * restarts); null for an engine purr does not manage (the step with a copy
 * button only).
 */
export function offloadEngineFindings(s: OffloadSnapshot, target: OffloadTuneTarget | null = null): OptimizeFinding[] {
  const out: OptimizeFinding[] = []
  const smaller = halvedContext(s.context)

  if (s.engine === 'strata' && s.vramFreeMib !== null && s.vramFreeMib < STRATA_LOW_VRAM_MIB) {
    // DETAILS.md:458-465 (the fix: 'a larger --vram-reserve-mib, a smaller
    // --max-context or --batch'); DETAILS.md:1733-1742 measured 0 MiB free
    // at 13.7 tok/s against 102 with 217 MiB ('being at 0 MiB free is what
    // costs 7x')
    const tune = smaller !== null ? contextTune(target, smaller) : undefined
    out.push({
      kind: 'low-vram',
      text: `Only ${grouped(s.vramFreeMib)} MiB of VRAM were free after Strata loaded the model. Strata's docs: below about 256 MiB requests may stall, and a card at 0 MiB free decoded about 7x slower in their measurement`,
      step: {
        label: smaller !== null
          ? `Start Strata with a smaller context (${grouped(smaller)} tokens here), or raise --vram-reserve-mib to the value the start log's LOW line names`
          : 'Raise --vram-reserve-mib to the value the start log\'s LOW line names',
        copyText: smaller !== null ? `--max-context ${smaller}` : '--vram-reserve-mib',
        source: 'Strata docs/DETAILS.md:451-465 (The expert cache size is a budget) and :1733-1742',
      },
      ...(tune ? { apply: true, tune } : {}),
    })
  }

  if (s.engine === 'strata' && s.ssd.answersWithFileReads !== null && s.ssd.answersWithFileReads > 0 && s.ssd.answers !== null) {
    // DETAILS.md:259-268 (Low-RAM modes): mapped mode 'With a small GPU most
    // experts come from the SSD and it is much slower'; resident mode: 'When
    // the experts the GPU does not hold fit the RAM ... Nothing is read from
    // the SSD while it answers'. MODELS.md:81-84 says the same.
    out.push({
      kind: 'experts-on-ssd',
      text: `Strata read experts from the model files on disk in ${s.ssd.answersWithFileReads} of its last ${s.ssd.answers} answers. Strata's docs: with experts coming from the SSD it is much slower; when the experts the GPU does not hold fit in RAM, nothing is read from the SSD`,
      step: {
        label: 'Free RAM (or add RAM) so the experts the GPU does not hold fit in it, then start Strata with them in RAM',
        copyText: '--resident-experts',
        source: 'Strata docs/DETAILS.md:259-268 (Low-RAM modes) and docs/MODELS.md:81-84',
      },
    })
  }

  if (s.engine === 'basalt' && s.ssd.experts !== null && s.ssd.experts > 0) {
    // changelog/0.3.1.md:30-33 (engine.spill: 'Any expert only the file
    // holds'); running.md:363-364 (the 'N experts on SSD' warning);
    // models/hy4-flash.md:59-62 and models/deepseek41.md:37-38 (experts read
    // from the SSD read and decode slower); community.md:13 ('enough free RAM
    // that no expert is read from the SSD')
    const gib = s.ssd.bytes !== null ? ` (${(s.ssd.bytes / 1024 ** 3).toFixed(1)} GiB)` : ''
    out.push({
      kind: 'experts-on-ssd',
      text: `${grouped(s.ssd.experts)} experts${gib} are only on the SSD: Basalt reads them from the file when a token needs them. Basalt's docs: that reads and decodes slower than with every expert in RAM`,
      step: {
        label: 'Free RAM (close other programs, or add RAM) so every expert fits in it, then restart Basalt; basalt doctor shows the RAM it can get',
        copyText: 'basalt doctor',
        source: 'Basalt docs/changelog/0.3.1.md:30-33, docs/running.md:363-364, docs/models/hy4-flash.md:59-62, docs/configuration/doctor-json.md',
      },
    })
  }

  if (s.engine === 'basalt' && ((s.kv.refused ?? 0) > 0 || (s.kv.preemptions ?? 0) > 0)) {
    // metrics.md:116-117: 'KV refusals, preemptions or a KV fill near 1 at
    // the peaks: the KV cache is the limit. A shorter context, fewer slots or
    // more VRAM for the KV (fewer experts on the card) moves it.' The fill
    // alone is in the summary: 'near 1' is no threshold.
    const what: string[] = []
    if ((s.kv.refused ?? 0) > 0) what.push(`refused ${grouped(s.kv.refused as number)} request${s.kv.refused === 1 ? '' : 's'} for lack of KV room`)
    if ((s.kv.preemptions ?? 0) > 0) what.push(`preempted running requests ${grouped(s.kv.preemptions as number)} time${s.kv.preemptions === 1 ? '' : 's'}`)
    const tune = smaller !== null ? contextTune(target, smaller) : undefined
    out.push({
      kind: 'kv-limit',
      text: `Since it started, Basalt ${what.join(' and ')}. Basalt's docs: the KV cache is the limit; a shorter context, fewer slots or more VRAM for the KV moves it`,
      step: {
        label: smaller !== null
          ? `Start Basalt with a shorter context (${grouped(smaller)} tokens here), or fewer slots (max-running)`
          : 'Start Basalt with fewer slots (max-running)',
        copyText: smaller !== null ? `--max-context ${smaller}` : 'max-running',
        source: 'Basalt docs/metrics.md:112-118 (How to read them) and :24-30',
      },
      ...(tune ? { apply: true, tune } : {}),
    })
  }
  return out
}

/* ---------------- the reads (I/O) ---------------- */

/** The probe timeout of the other settings reads (engineSettings.ts tryGet:
 *  PROBE_TIMEOUT_MS + 1 s); a /metrics answer carries a minute of history,
 *  so one more second. */
export const OFFLOAD_TIMEOUT_MS = PROBE_TIMEOUT_MS + 2000

/** The outcome of one GET: the body, or why there is none. */
type Got<T> = { ok: true; body: T } | { ok: false; status: number | null }

async function get(url: string, apiKey: string | undefined, as: 'json' | 'text', timeoutMs: number): Promise<Got<unknown>> {
  try {
    const headers: Record<string, string> = {}
    // purr's own connection key (settings endpoints), as fetchJson sends it
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
    if (as === 'text') headers['Accept'] = 'text/plain'
    // the abort signal ends the request; the race is the same belt as
    // providers fetchJson's withTimeout (a body that never ends)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs + 500) })
    const read = (async () => {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return { ok: false as const, status: res.status }
      const body: unknown = as === 'json' ? await res.json() : await res.text()
      return { ok: true as const, body }
    })()
    try {
      return await Promise.race([read, late])
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return { ok: false, status: null }
  }
}

const keyNote = (engine: string): string =>
  `${engine} asked for an API key purr does not have for this server, so purr cannot read where the model's experts are`

/** Strata: GET /metrics and GET /v1/telemetry. null when neither answered
 *  (the server is down). */
export async function readStrataOffload(baseUrl: string, apiKey?: string, timeoutMs = OFFLOAD_TIMEOUT_MS): Promise<OffloadSnapshot | null> {
  const [metrics, telemetry] = await Promise.all([
    get(`${baseUrl}/metrics`, apiKey, 'json', timeoutMs),
    get(`${baseUrl}/v1/telemetry`, apiKey, 'json', timeoutMs),
  ])
  if (!metrics.ok && !telemetry.ok && metrics.status === null && telemetry.status === null) return null
  const snap = parseStrataOffload(metrics.ok ? metrics.body : null, telemetry.ok ? telemetry.body : null)
  if (!metrics.ok && (metrics.status === 401 || metrics.status === 403)) snap.note = keyNote('Strata')
  return snap
}

/** Basalt: GET /metrics (JSON) and GET /metrics?format=prometheus. null
 *  when neither answered (the server is down). */
export async function readBasaltOffload(baseUrl: string, apiKey?: string, timeoutMs = OFFLOAD_TIMEOUT_MS): Promise<OffloadSnapshot | null> {
  const [metrics, prom] = await Promise.all([
    get(`${baseUrl}/metrics`, apiKey, 'json', timeoutMs),
    get(`${baseUrl}/metrics?format=prometheus`, apiKey, 'text', timeoutMs),
  ])
  if (!metrics.ok && !prom.ok && metrics.status === null && prom.status === null) return null
  const snap = parseBasaltOffload(metrics.ok ? metrics.body : null, prom.ok && typeof prom.body === 'string' ? prom.body : null)
  if (!metrics.ok && (metrics.status === 401 || metrics.status === 403)) snap.note = keyNote('Basalt')
  return snap
}
