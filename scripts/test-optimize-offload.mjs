#!/usr/bin/env node
/**
 * Offload-aware Optimize for Strata and Basalt (setup/internal/offload.ts):
 * the pure parsers, the summary line, the doc-cited findings, the reads
 * against loopback fakes and the report assembly.
 *
 * Every engine endpoint is a node:http fake on a loopback ephemeral port
 * (listen(0, '127.0.0.1')); the tests never touch a real engine or a default
 * port. The fixtures are trimmed from real answers of Strata 0.2.30 (engine
 * 0.1.79: GET /metrics, /v1/telemetry, /health, /v1/models) and Basalt 0.8.0
 * (GET /metrics, /metrics?format=prometheus), with ids, paths and addresses
 * left out or made neutral.
 *
 * Covered: everything resident (no findings), low free VRAM, experts read
 * from the SSD, KV refusals and preemptions, an unknown version and missing
 * fields, a server that is down, the API key, GET only.
 *
 * Pattern of scripts/test-optimize.mjs: the resolve hook for extensionless
 * relative .ts specifiers, dynamic imports, a check() helper.
 * Run: node scripts/test-optimize-offload.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* the original error propagates */
        }
      }
      throw e
    }
  },
})

const {
  parseStrataOffload, parseBasaltOffload, parsePrometheus, parseVersion,
  offloadSummary, offloadEngineFindings, halvedContext,
  readStrataOffload, readBasaltOffload,
  STRATA_LOW_VRAM_MIB, OFFLOAD_MIN_CONTEXT_TOKENS,
} = await import('../src/main/domains/setup/internal/offload.ts')
const { buildOptimizeReport } = await import('../src/main/domains/setup/internal/optimize.ts')
const { loadCatalog } = await import('../src/main/domains/setup/internal/catalog.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const clone = (o) => JSON.parse(JSON.stringify(o))

/* ================= fixtures (trimmed real shapes) ================= */

/** Strata GET /metrics: the engine block, three of the recent requests,
 *  totals (newest request first in the real ring; the parser sorts by time). */
const STRATA_METRICS = {
  engine: {
    model: 'qwen4-35b-a3b-gsq-rco-iq3_s', max_context: 262144, version: '0.1.79', context: 262144, kv: 'int8',
    kv_resident: 16384, expert_slots: 3222, experts: 10240, expert_cache_mib: 3936, spec: 12, mtp_max: 3, lookup: 3,
    vram_free_mib: 671, arena_mib: 12512, pcie_frac: '0.35', drafting: 'mtp', drafting_note: '',
  },
  live: { state: 'idle', queued: 0 },
  requests: [
    { id: 'req-c', time: 1797503225.18, duration_s: 52.8, finish: 'stop', prompt_tokens: 1601, reused: 0, output_tokens: 6054, decode_tok_s: 116.9, hit_rate: 0.902, pcie_share: 0.032, ram_blobs: 0, file_blobs: 0, file_mb: 0, drafts_offered: 4421, drafts_accepted: 3801 },
    { id: 'req-b', time: 1797503211.73, duration_s: 4.3, finish: 'stop', prompt_tokens: 2908, reused: 0, output_tokens: 273, decode_tok_s: 102.6, hit_rate: 0.905, pcie_share: 0.03, ram_blobs: 0, file_blobs: 0, file_mb: 0, drafts_offered: 201, drafts_accepted: 140 },
    { id: 'req-a', time: 1797503210.98, duration_s: 0.7, finish: 'stop', prompt_tokens: 137, reused: 0, output_tokens: 39, decode_tok_s: 104.7, hit_rate: 0.845, pcie_share: 0.059, ram_blobs: 0, file_blobs: 0, file_mb: 0, drafts_offered: 25, drafts_accepted: 21 },
  ],
  // conversation_cache is present but never read (its disk fields were seen
  // to disagree with the engine log)
  conversation_cache: { enabled: true, disk_on: false, disk_files: 0 },
  totals: { requests: 9, prompt_tokens: 12999, output_tokens: 7520, drafts_offered: 5533, drafts_accepted: 4542 },
  hardware: { gpu_pcie_gen: 2, gpu_pcie_gen_max: 4 },
}

/** Strata GET /v1/telemetry, schema 1 (TERMINAL_TELEMETRY_FIELDS.md). */
const STRATA_TELEMETRY = {
  schema_version: 1,
  source: 'server-v1',
  instance: { server: 'strata', id: 'instance-0001', state: 'ready' },
  model: { id: 'qwen4-35b-a3b-gsq-rco-iq3_s', loaded: true, context: 262144 },
  devices: [{ index: 0, name: 'NVIDIA GeForce RTX 3060', mem_used: 12420841472, mem_total: 12884901888, pcie_gen: 2, pcie_gen_max: 4, pcie_width: 16 }],
  ram: { used: 52193636352, total: 67313283072 },
}

const STRATA_HEALTH = { status: 'ok', max_context: 262144, model: 'qwen4-35b-a3b-gsq-rco-iq3_s', family: 'qwen4', api_key: false, loaded: true, service: 'strata' }
const STRATA_MODELS = { object: 'list', data: [{ id: 'qwen4-35b-a3b-gsq-rco-iq3_s', object: 'model', owned_by: 'strata', max_model_len: 262144, context_length: 262144 }] }

/** Basalt GET /metrics: every expert in VRAM on a 32 GB card (hit_rate,
 *  pcie_share and ssd_share null, engine.spill null). */
const BASALT_METRICS = {
  engine: {
    model: 'qwen4', max_context: 262144, version: '0.8.0', context: 262144, spec: 8, mtp_max: 8, lookup: 3, batch_slots: 4,
    kv: 'int8', kv_resident: 0, expert_slots: 10240, expert_cache_mib: 17282, vram_free_mib: 10186, pcie_frac: '0.55',
    running: 0, preempted: 0, preemptions: 0, spill: null, expert_total: 10240,
  },
  live: { state: 'idle', kv: { used_tokens: 0, capacity_tokens: 1048576 } },
  requests: [
    { id: 'r_1863', path: '/v1/chat/completions', slot: 1, time: 1797502800.1, finish: 'stop', prompt_tokens: 900, output_tokens: 300, decode_tok_s: 350.2, hit_rate: null, pcie_share: null, ssd_share: null, drafts_offered: 400, drafts_accepted: 250 },
    { id: 'r_1864', path: '/v1/chat/completions', slot: 0, time: 1797502838.61, finish: 'stop', prompt_tokens: 1623, output_tokens: 72, decode_tok_s: 397.8, hit_rate: null, pcie_share: null, ssd_share: null, drafts_offered: 103, drafts_accepted: 31 },
  ],
  experts_map: { kind: 'experts', total: 10240, window_s: 1, tier: [0, 0, 0, 0] },
  conversation: { parked: 4, evictions: 17, refused: 0 },
  hardware: { gpus: [{ index: 0, mem_used: 28345303040, mem_total: 34190917632, pcie_gen: 1, pcie_gen_max: 5, expert_slots: 10240, vram_parts: { experts: 18123587584, kv: 5043650560, other: 5178064896 } }], ram_parts: { experts: 18827182080, page_cache: 4402462720, other: 32856838144 } },
}

/** Basalt GET /metrics?format=prometheus (metrics.md, running.md:195). */
function basaltProm({ refusedAdmit = 0, refusedGrow = 0, preemptions = 0, slots = 10240 } = {}) {
  return [
    '# HELP basalt_requests_preempted Number of running requests preempted now.',
    '# TYPE basalt_requests_preempted gauge',
    'basalt_requests_preempted{model_name="qwen4"} 0',
    '# TYPE basalt_preemptions_total counter',
    `basalt_preemptions_total{model_name="qwen4"} ${preemptions}`,
    '# TYPE basalt_kv_refused_total counter',
    `basalt_kv_refused_total{model_name="qwen4",reason="admit"} ${refusedAdmit}`,
    `basalt_kv_refused_total{model_name="qwen4",reason="grow"} ${refusedGrow}`,
    'basalt_kv_cache_used_tokens{model_name="qwen4"} 0',
    'basalt_kv_cache_capacity_tokens{model_name="qwen4"} 1048576',
    'basalt_kv_cache_used_tokens_peak{model_name="qwen4"} 561046',
    'basalt_draft_tokens_total{model_name="qwen4"} 2266359',
    'basalt_draft_tokens_accepted_total{model_name="qwen4"} 1400441',
    'basalt_max_context_tokens{model_name="qwen4"} 262144',
    '# HELP basalt_experts Total number of routed experts.',
    'basalt_experts{model_name="qwen4"} 10240',
    `basalt_gpu_expert_slots{model_name="qwen4",gpu="0",name="NVIDIA GeForce RTX 5090"} ${slots}`,
    'basalt_gpu_memory_part_bytes{model_name="qwen4",gpu="0",name="NVIDIA GeForce RTX 5090",part="experts"} 18123587584',
    'basalt_gpu_memory_part_bytes{model_name="qwen4",gpu="0",name="NVIDIA GeForce RTX 5090",part="kv"} 5043650560',
    'basalt_ram_part_bytes{part="experts"} 18827182080',
    '',
  ].join('\n')
}

/* ================= fakes ================= */

function startFake(handler) {
  return new Promise((resolve, reject) => {
    const state = { requests: [], port: 0 }
    const srv = createServer((req, res) => {
      state.requests.push({ method: req.method, url: req.url, auth: req.headers['authorization'] ?? null, accept: req.headers['accept'] ?? null })
      req.resume()
      req.on('end', () => handler(req, res, state))
    })
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      state.port = srv.address().port
      state.url = `http://127.0.0.1:${state.port}`
      state.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()) })
      resolve(state)
    })
  })
}
const sendJson = (res, obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
const notFound = (res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}') }

function strataFake(metrics = STRATA_METRICS, telemetry = STRATA_TELEMETRY) {
  return startFake((req, res) => {
    const path = req.url.split('?')[0]
    if (path === '/metrics') return metrics ? sendJson(res, metrics) : notFound(res)
    if (path === '/v1/telemetry') return telemetry ? sendJson(res, telemetry) : notFound(res)
    if (path === '/health') return sendJson(res, STRATA_HEALTH)
    if (path === '/v1/models') return sendJson(res, STRATA_MODELS)
    return notFound(res)
  })
}

/** Basalt with an API key (purr starts it with --api-key-file): /metrics
 *  answers 401 without the bearer token, as the real server does. */
function basaltFake({ key = 'test-key', metrics = BASALT_METRICS, prom = basaltProm() } = {}) {
  return startFake((req, res) => {
    if (key && req.headers['authorization'] !== `Bearer ${key}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"error":"unauthorized"}')
    }
    if (req.url === '/metrics?format=prometheus') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' })
      return res.end(prom)
    }
    if (req.url === '/metrics') return sendJson(res, metrics)
    if (req.url === '/health') return sendJson(res, { status: 'ok', model: 'qwen4', loaded: true, service: 'basalt' })
    return notFound(res)
  })
}

async function deadUrl() {
  const f = await startFake((req, res) => notFound(res))
  const url = f.url
  await f.close()
  return url
}

const HW_3060 = {
  platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 8, totalRamMiB: 65536, glibc: '2.35',
  modelsDir: '/tmp/purr-test-models', freeDiskMiB: 100000, notes: [],
  gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vramMiB: 12288, computeCap: '8.6', driver: '620.85.02' }],
}
const HW_5090 = { ...HW_3060, gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, computeCap: '12.0', driver: '580.65.02' }], glibc: '2.39' }
const CATALOG = loadCatalog()
const OFFLOAD_KINDS = ['low-vram', 'experts-on-ssd', 'kv-limit']

/* ================= pure: parsers and summary ================= */

await check('parseVersion reads MAJOR.MINOR(.PATCH), else null', () => {
  assert.deepEqual(parseVersion('0.8.0'), [0, 8, 0])
  assert.deepEqual(parseVersion('v0.3'), [0, 3, 0])
  assert.equal(parseVersion('dev'), null)
  assert.equal(parseVersion(null), null)
})

await check('parsePrometheus: comments skipped, labels and values read', () => {
  const s = parsePrometheus(basaltProm({ refusedAdmit: 2, refusedGrow: 1 }))
  const admit = s.find((x) => x.name === 'basalt_kv_refused_total' && x.labels.reason === 'admit')
  assert.equal(admit.value, 2)
  assert.equal(admit.labels.model_name, 'qwen4')
  assert.ok(!s.some((x) => x.name.startsWith('#')))
})

await check('Strata real shape: the summary names only reported numbers', () => {
  const snap = parseStrataOffload(STRATA_METRICS, STRATA_TELEMETRY)
  assert.equal(snap.version, '0.1.79')
  assert.equal(snap.experts, 10240)
  assert.equal(snap.expertsOnGpu, 3222)
  assert.equal(snap.hitRate, 0.902) // the newest request by time
  assert.equal(snap.decodeTokS, 116.9)
  assert.equal(snap.vramFreeMib, 671)
  assert.equal(snap.context, 262144)
  const line = offloadSummary(snap)
  assert.equal(line, '31% of experts on the GPU, 90% found there · MTP on, 82% of drafts accepted · 671 MiB of VRAM free after loading · 117 tok/s')
})

await check('Strata real shape: 671 MiB free, no file reads, no findings (PCIe gen 2 of 4 while idle is never a finding)', () => {
  const snap = parseStrataOffload(STRATA_METRICS, STRATA_TELEMETRY)
  assert.deepEqual(offloadEngineFindings(snap), [])
})

await check('Basalt everything resident (null hit/ssd, spill null): fine state, no findings', () => {
  const snap = parseBasaltOffload(BASALT_METRICS, basaltProm())
  assert.equal(snap.experts, 10240)
  assert.equal(snap.expertsOnGpu, 10240)
  assert.equal(snap.hitRate, null)
  assert.equal(snap.ssd.experts, 0)
  assert.equal(snap.kv.refused, 0)
  assert.equal(snap.kv.preemptions, 0)
  assert.deepEqual(offloadEngineFindings(snap), [])
  const line = offloadSummary(snap)
  assert.match(line, /^Every expert on the GPU · drafting on, 62% of drafts accepted · KV peak 54% of its room · 398 tok\/s$/)
})

await check('Strata low VRAM: below 256 MiB is a finding citing DETAILS.md, step = half the context', () => {
  const m = clone(STRATA_METRICS)
  m.engine.vram_free_mib = 120
  const snap = parseStrataOffload(m, STRATA_TELEMETRY)
  const f = offloadEngineFindings(snap)
  assert.equal(f.length, 1)
  assert.equal(f[0].kind, 'low-vram')
  assert.match(f[0].text, /120 MiB/)
  assert.equal(f[0].step.copyText, '--max-context 131072')
  assert.match(f[0].step.source, /DETAILS\.md:451-465/)
  assert.equal(f[0].apply, undefined, 'no Apply for an engine purr does not manage')
  // the threshold is the documented one
  assert.equal(STRATA_LOW_VRAM_MIB, 256)
  m.engine.vram_free_mib = 256
  assert.deepEqual(offloadEngineFindings(parseStrataOffload(m, STRATA_TELEMETRY)), [])
})

await check('Strata low VRAM on a model purr launches: Apply saves the context override plus the saved ones', () => {
  const m = clone(STRATA_METRICS)
  m.engine.vram_free_mib = 0
  const snap = parseStrataOffload(m, STRATA_TELEMETRY)
  const [f] = offloadEngineFindings(snap, { engine: 'strata', modelId: 'strata:qwen4-35b-a3b-gsq-rco-iq3_s', overrides: { kv: 'q4_0' } })
  assert.equal(f.apply, true)
  assert.deepEqual(f.tune, { engine: 'strata', modelId: 'strata:qwen4-35b-a3b-gsq-rco-iq3_s', overrides: { kv: 'q4_0', context: '128k' } })
})

await check('halvedContext never goes below the 32k floor', () => {
  assert.equal(OFFLOAD_MIN_CONTEXT_TOKENS, 32768)
  assert.equal(halvedContext(262144), 131072)
  assert.equal(halvedContext(65536), 32768)
  assert.equal(halvedContext(32768), null)
  assert.equal(halvedContext(null), null)
})

await check('Strata experts read from the model files: experts-on-ssd finding', () => {
  const m = clone(STRATA_METRICS)
  m.engine.expert_slots = 1500
  m.requests[0].file_blobs = 812
  m.requests[0].file_mb = 1730
  m.requests[2].file_blobs = 40
  const snap = parseStrataOffload(m, STRATA_TELEMETRY)
  const f = offloadEngineFindings(snap)
  assert.equal(f.length, 1)
  assert.equal(f[0].kind, 'experts-on-ssd')
  assert.match(f[0].text, /2 of its last 3 answers/)
  assert.match(f[0].step.source, /DETAILS\.md:259-268/)
  assert.match(offloadSummary(snap), /experts read from disk in 2 of the last 3 answers/)
})

await check('Basalt spilled experts: experts-on-ssd finding with the GiB', () => {
  const m = clone(BASALT_METRICS)
  m.engine.spill = { experts: 2048, total: 10240, bytes: 5 * 1024 ** 3 }
  m.requests[1].ssd_share = 0.12
  m.requests[1].hit_rate = 0.71
  const snap = parseBasaltOffload(m, basaltProm({ slots: 4096 }))
  const f = offloadEngineFindings(snap)
  assert.deepEqual(f.map((x) => x.kind), ['experts-on-ssd'])
  assert.match(f[0].text, /2,048 experts \(5\.0 GiB\)/)
  assert.match(f[0].step.source, /changelog\/0\.3\.1\.md:30-33/)
  const line = offloadSummary(snap)
  assert.match(line, /^40% of experts on the GPU, 71% found there · 2,048 experts read from the SSD/)
})

await check('Basalt KV refusals and preemptions: kv-limit finding citing metrics.md, Apply halves maxContext', () => {
  const snap = parseBasaltOffload(BASALT_METRICS, basaltProm({ refusedAdmit: 3, refusedGrow: 1, preemptions: 7 }))
  assert.equal(snap.kv.refused, 4)
  const plain = offloadEngineFindings(snap)
  assert.deepEqual(plain.map((x) => x.kind), ['kv-limit'])
  assert.match(plain[0].text, /refused 4 requests for lack of KV room and preempted running requests 7 times/)
  assert.equal(plain[0].step.copyText, '--max-context 131072')
  assert.match(plain[0].step.source, /metrics\.md:112-118/)
  const [managed] = offloadEngineFindings(snap, { engine: 'basalt', modelId: 'basalt-qwen4', overrides: { kv: 'int8' } })
  assert.deepEqual(managed.tune, { engine: 'basalt', modelId: 'basalt-qwen4', overrides: { kv: 'int8', maxContext: '131072' } })
})

await check('Basalt: a high KV fill alone is summary, not a finding (metrics.md gives no threshold)', () => {
  const prom = basaltProm().replace('basalt_kv_cache_used_tokens_peak{model_name="qwen4"} 561046', 'basalt_kv_cache_used_tokens_peak{model_name="qwen4"} 1048000')
  const snap = parseBasaltOffload(BASALT_METRICS, prom)
  assert.deepEqual(offloadEngineFindings(snap), [])
  assert.match(offloadSummary(snap), /KV peak 100% of its room/)
})

await check('Basalt before 0.8.0: the KV metrics are not read even when present', () => {
  const m = clone(BASALT_METRICS)
  m.engine.version = '0.7.3'
  const snap = parseBasaltOffload(m, basaltProm({ refusedAdmit: 9 }))
  assert.equal(snap.kv.refused, null)
  assert.deepEqual(offloadEngineFindings(snap), [])
})

await check('Unknown version: Basalt without engine.version reads nothing, with a note', () => {
  const m = clone(BASALT_METRICS)
  delete m.engine.version
  m.engine.spill = { experts: 99, bytes: 1 }
  const snap = parseBasaltOffload(m, basaltProm({ refusedAdmit: 5 }))
  assert.equal(snap.experts, null)
  assert.equal(offloadSummary(snap), null)
  assert.deepEqual(offloadEngineFindings(snap), [])
  assert.match(snap.note, /version/)
})

await check('Unknown version: Strata /metrics without an engine version is not read; telemetry schema 2 is ignored', () => {
  const m = clone(STRATA_METRICS)
  m.engine.version = 'dev'
  m.engine.vram_free_mib = 0
  const snap = parseStrataOffload(m, { ...STRATA_TELEMETRY, schema_version: 2 })
  assert.equal(snap.model, null)
  assert.equal(snap.vramFreeMib, null)
  assert.deepEqual(offloadEngineFindings(snap), [])
  assert.match(snap.note, /version/)
})

await check('Missing and odd fields are unknown, never an error', () => {
  const s1 = parseStrataOffload({ engine: { version: '0.1.79', experts: 'many', expert_slots: null }, requests: [null, 3, { time: 'x' }], totals: { drafts_offered: 5, drafts_accepted: 9 } }, null)
  assert.equal(s1.experts, null)
  assert.equal(s1.draftsOffered, null) // accepted > offered is not a reading
  assert.equal(s1.hitRate, null)
  assert.equal(offloadSummary(s1), null)
  assert.deepEqual(offloadEngineFindings(s1), [])
  const s2 = parseBasaltOffload({ engine: { version: '0.8.0' }, requests: 'nope' }, 'garbage line\nbasalt_experts{model_name="q"} NaN\n')
  assert.equal(s2.experts, null)
  assert.deepEqual(offloadEngineFindings(s2), [])
  assert.equal(parseStrataOffload(null, null).version, null)
  assert.equal(parseBasaltOffload('text', null).version, null)
})

/* ================= I/O against the fakes ================= */

await check('readStrataOffload: GET /metrics and /v1/telemetry only', async () => {
  const f = await strataFake()
  try {
    const snap = await readStrataOffload(f.url)
    assert.equal(snap.expertsOnGpu, 3222)
    assert.ok(f.requests.every((r) => r.method === 'GET'))
    assert.deepEqual(f.requests.map((r) => r.url).sort(), ['/metrics', '/v1/telemetry'])
  } finally {
    await f.close()
  }
})

await check('readBasaltOffload: sends purr\'s key, GET only, Prometheus asked as text', async () => {
  const f = await basaltFake()
  try {
    const snap = await readBasaltOffload(f.url, 'test-key')
    assert.equal(snap.version, '0.8.0')
    assert.equal(snap.kv.capacityTokens, 1048576)
    assert.ok(f.requests.every((r) => r.method === 'GET' && r.auth === 'Bearer test-key'))
    assert.deepEqual(f.requests.map((r) => r.url).sort(), ['/metrics', '/metrics?format=prometheus'])
    assert.equal(f.requests.find((r) => r.url === '/metrics?format=prometheus').accept, 'text/plain')
  } finally {
    await f.close()
  }
})

await check('readBasaltOffload without the key: a note about the key, no findings', async () => {
  const f = await basaltFake()
  try {
    const snap = await readBasaltOffload(f.url)
    assert.match(snap.note, /API key/)
    assert.deepEqual(offloadEngineFindings(snap), [])
  } finally {
    await f.close()
  }
})

await check('server down: both readers answer null, never throw', async () => {
  const url = await deadUrl()
  assert.equal(await readStrataOffload(url, undefined, 800), null)
  assert.equal(await readBasaltOffload(url, undefined, 800), null)
})

/* ================= the report assembly ================= */

await check('report: a Strata purr launched shows the summary; low VRAM gets a tune for its model', async () => {
  const m = clone(STRATA_METRICS)
  m.engine.vram_free_mib = 90
  const f = await strataFake(m)
  try {
    const report = await buildOptimizeReport({
      engines: [{ id: 'strata', installed: 'system', running: true, baseUrl: f.url, startedByPurr: true, supported: true }],
      hardware: HW_3060,
      catalog: CATALOG,
      defaultPorts: [],
      managedInfo: { strata: { catalogId: 'strata:qwen4-35b-a3b-gsq-rco-iq3_s', overrides: {} } },
    })
    const e = report.engines.find((x) => x.id === 'strata')
    assert.ok(e, 'the Strata entry exists')
    assert.match(e.offloadSummary, /^31% of experts on the GPU, 90% found there/)
    const low = e.findings.find((x) => x.kind === 'low-vram')
    assert.ok(low, 'low-vram finding')
    assert.equal(low.apply, true)
    assert.deepEqual(low.tune, { engine: 'strata', modelId: 'strata:qwen4-35b-a3b-gsq-rco-iq3_s', overrides: { context: '128k' } })
    assert.ok(f.requests.every((r) => r.method === 'GET'))
  } finally {
    await f.close()
  }
})

await check('report: Basalt purr started, everything resident: a summary and no offload finding', async () => {
  const f = await basaltFake()
  try {
    const report = await buildOptimizeReport({
      engines: [{ id: 'basalt', installed: 'purr', running: true, baseUrl: f.url, startedByPurr: true, supported: true }],
      hardware: HW_5090,
      catalog: CATALOG,
      defaultPorts: [],
      apiKeyFor: (u) => (u === f.url ? 'test-key' : undefined),
    })
    const e = report.engines.find((x) => x.id === 'basalt')
    assert.match(e.offloadSummary, /^Every expert on the GPU/)
    assert.ok(!e.findings.some((x) => OFFLOAD_KINDS.includes(x.kind)))
  } finally {
    await f.close()
  }
})

await check('report: a Basalt purr does not manage gets the step, no tune', async () => {
  const f = await basaltFake({ key: null, prom: basaltProm({ refusedAdmit: 2 }) })
  try {
    const report = await buildOptimizeReport({
      engines: [{ id: 'basalt', installed: 'system', running: true, baseUrl: f.url, supported: true }],
      hardware: HW_5090,
      catalog: CATALOG,
      defaultPorts: [],
    })
    const kv = report.engines.find((x) => x.id === 'basalt').findings.find((x) => x.kind === 'kv-limit')
    assert.ok(kv)
    assert.equal(kv.tune, undefined)
    assert.equal(kv.apply, undefined)
    assert.equal(kv.step.copyText, '--max-context 131072')
  } finally {
    await f.close()
  }
})

await check('report: a Basalt that is down gets a note, never a crash', async () => {
  const url = await deadUrl()
  const report = await buildOptimizeReport({
    engines: [{ id: 'basalt', installed: 'system', running: true, baseUrl: url, supported: true }],
    hardware: HW_5090,
    catalog: CATALOG,
    defaultPorts: [],
  })
  const e = report.engines.find((x) => x.id === 'basalt')
  assert.equal(e.offloadSummary, undefined)
  assert.ok(!e.findings.some((x) => OFFLOAD_KINDS.includes(x.kind)))
  assert.ok(e.note)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
