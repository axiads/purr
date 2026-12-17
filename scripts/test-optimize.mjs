#!/usr/bin/env node
/**
 * Row 76 (optimize-existing) unit tests: the findings, the row 70 / row 73 wiring and the
 * report assembly of the 'Optimize' panel (README row 76 part 4: "Unit tests
 * with fake engine endpoints for each finding").
 *
 * Every engine endpoint is a node:http fake on a loopback ephemeral port
 * (listen(0, '127.0.0.1')), answering exactly the documented shape; the
 * tests never touch the real network, the real engines or the default ports
 * 11434 / 1234 / 8080 / 8091. The fake answers are transcribed from the
 * engine docs cited in engineSettings.ts (Ollama docs/openapi.yaml + api.md, llama.cpp
 * tools/server/README.md, lmstudio-ai/docs 1_developer/2_rest/list.md, vLLM
 * serving.py + the OpenAI-compatible server docs).
 *
 * Pattern of scripts/test-setup.mjs / test-installer-recommend.mjs: the
 * resolve hook for extensionless relative .ts specifiers, dynamic imports,
 * a check() helper.
 * Run: node scripts/test-optimize.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* lasa eroarea originala sa propagate */
        }
      }
      throw e
    }
  },
})

const esMod = await import('../src/main/domains/setup/internal/engineSettings.ts')
const {
  readOllamaSettings, readLlamaCppSettings, readLmStudioSettings, readVllmSettings,
  identifyServer, isLoopbackUrl,
} = esMod
const optMod = await import('../src/main/domains/setup/internal/optimize.ts')
const {
  AGENT_MIN_CONTEXT_TOKENS, APPLY_TUNING_UNAVAILABLE,
  estimateSpeedFor, tunedLaunchFor,
  offloadFindings, contextFinding, flashAttentionFinding, fasterEngineFinding,
  buildOptimizeReport, applyOptimizeFor, DEFAULT_OPTIMIZE_PORTS,
} = optMod
const { loadCatalog } = await import('../src/main/domains/setup/internal/catalog.ts')
const { recommend } = await import('../src/main/domains/setup/internal/recommend.ts')
const { estimateSpeed } = await import('../src/main/domains/setup/internal/speedEstimate.ts')
const { tuningPreviewFor } = await import('../src/main/domains/setup/internal/tuning.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')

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

/* ================= the loopback fake engine endpoints ================= */

/**
 * Un server local node:http pe un port efemer; intoarce url-ul, cererile
 * vazute (metoda + URL + corp) si un close(). Fiecare fake de mai jos
 * raspunde EXACT forma documentata a motorului sau (citatii in
 * engineSettings.ts).
 */
function startFake(handler) {
  return new Promise((resolve, reject) => {
    const state = { requests: [], port: 0 }
    const srv = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        state.requests.push({ method: req.method, url: req.url, body })
        try {
          handler(req, res, state, body)
        } catch (e) {
          reject(e)
        }
      })
    })
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      state.port = srv.address().port
      state.url = `http://127.0.0.1:${state.port}`
      state.close = () =>
        new Promise((r) => {
          srv.closeAllConnections?.()
          srv.close(() => r())
        })
      resolve(state)
    })
  })
}

const json = (res, obj) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

/** Ollama: GET /api/ps and POST /api/show, shaped as docs/openapi.yaml
 *  documents them (schema Ps: name, model, size, digest, details,
 *  expires_at, size_vram, context_length; ShowRequest: {model} required;
 *  ShowResponse model_info '<general.architecture>.context_length', the
 *  example uses gemma4.context_length). Un model de 5.3 GB de care 3.2 GB
 *  stau in VRAM: 60% pe GPU, exact exemplul randului; contextul care
 *  ruleaza e 8192, maximul modelului 40960. withContext=false: un server mai
 *  vechi fara Ps.context_length (docs/api.md 'List Running Models'). */
const ollamaPs = (withContext = true) => ({
  models: [
    {
      name: 'qwen3:8b',
      model: 'qwen3:8b',
      size: 5_300_000_000,
      digest: 'abc123',
      details: { parent_model: '', format: 'gguf', family: 'qwen3', families: ['qwen3'], parameter_size: '8.2B', quantization_level: 'Q4_K_M' },
      expires_at: '2026-12-16T12:00:00Z',
      size_vram: 3_200_000_000,
      ...(withContext ? { context_length: 8192 } : {}),
    },
  ],
})
const ollamaFake = (withContext = true, maxCtx = 40960) =>
  startFake((req, res, state, body) => {
    if (req.url === '/api/ps' && req.method === 'GET') return json(res, ollamaPs(withContext))
    if (req.url === '/api/show' && req.method === 'POST') {
      const parsed = JSON.parse(body || '{}')
      // ShowRequest: 'model' is the required field; a body without it fails
      if (parsed.model === 'qwen3:8b') {
        return json(res, {
          parameters: 'num_ctx                        4096\nstop                           "<|im_end|>"',
          details: { format: 'gguf', family: 'qwen3' },
          model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': maxCtx },
        })
      }
      res.writeHead(400)
      return res.end('{"error":"model is required"}')
    }
    if (req.url === '/api/tags') return json(res, { models: [] })
    res.writeHead(404)
    res.end('{}')
  })

/** llama.cpp: GET /props (tools/server/README.md: default_generation_settings
 *  .n_ctx, model_path, total_slots) + GET /slots (the slots array with a
 *  per-slot n_ctx). */
const llamaFake = (props, slots) =>
  startFake((req, res) => {
    if (req.url === '/props') return json(res, props)
    if (req.url === '/slots') return json(res, slots ?? [])
    if (req.url === '/v1/models') {
      return json(res, { object: 'list', data: [{ id: 'llama', object: 'model' }] })
    }
    res.writeHead(404)
    res.end('{}')
  })
const LLAMA_PROPS = {
  model_path: '../models/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
  total_slots: 1,
  default_generation_settings: { n_ctx: 2048, model: '../models/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf' },
}

/** LM Studio: GET /api/v1/models (lmstudio-ai/docs 1_developer/2_rest/list.md:
 *  models[] with type, key, display_name, max_context_length,
 *  loaded_instances[].config.{context_length, flash_attention}). */
const lmstudioFake = (instance = { context_length: 4096, flash_attention: false, offload_kv_cache_to_gpu: true }) =>
  startFake((req, res) => {
    if (req.url === '/api/v1/models') {
      return json(res, {
        object: 'list',
        data: [],
        models: [
          {
            type: 'llm',
            key: 'qwen3-8b',
            display_name: 'Qwen3 8B',
            max_context_length: 40960,
            loaded_instances: [instance ? { id: 'inst-1', config: instance } : {}],
          },
        ],
      })
    }
    res.writeHead(404)
    res.end('{}')
  })

/** vLLM: GET /v1/models, cu max_model_len pe cardul modelului (serving.py). */
const vllmFake = (maxModelLen = 8192) =>
  startFake((req, res) => {
    if (req.url === '/v1/models') {
      return json(res, { object: 'list', data: [{ id: 'Qwen/Qwen3-8B', object: 'model', max_model_len: maxModelLen }] })
    }
    res.writeHead(404)
    res.end('{}')
  })

/** Un server OpenAI-compatible simplu (fara max_model_len):Identification
 *  'openai', nu un motor cunoscut. */
const openaiFake = () =>
  startFake((req, res) => {
    if (req.url === '/v1/models') {
      return json(res, { object: 'list', data: [{ id: 'gpt-test', object: 'model' }] })
    }
    res.writeHead(404)
    res.end('{}')
  })

/* ================= hardware fixtures (forma din test-installer-recommend) ================= */

function hw(overrides = {}) {
  return {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'Test CPU',
    cpuCores: 8,
    totalRamMiB: 16384,
    gpus: [],
    glibc: '2.35',
    modelsDir: '/tmp/purr-test-models',
    freeDiskMiB: 100000,
    notes: [],
    ...overrides,
  }
}
const nvidia = (name, vramMiB, computeCap, driver = '620.85.02') =>
  hw({ gpus: [{ vendor: 'nvidia', name, vramMiB, computeCap, driver }] })
const HW_3060 = { ...nvidia('NVIDIA GeForce RTX 3060', 12288, '8.6'), totalRamMiB: 32768 }
// Blackwell: driver 580+ si glibc 2.38+ (isBasaltSupported), ca in testele row 71
const HW_5090 = hw({ totalRamMiB: 65536, glibc: '2.39', gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, computeCap: '12.0', driver: '580.65.02' }] })
const HW_CPU16 = hw({})
const CATALOG = loadCatalog()

/* ================= 1. detection: the documented endpoints, read as documented ================= */

await check('row 76 (1): Ollama /api/ps + /api/show are read exactly as docs/openapi.yaml documents', async () => {
  const f = await ollamaFake()
  try {
    const snap = await readOllamaSettings(f.url)
    assert.equal(snap.models.length, 1)
    const m = snap.models[0]
    assert.equal(m.name, 'qwen3:8b')
    assert.equal(m.sizeBytes, 5_300_000_000)
    assert.equal(m.sizeVramBytes, 3_200_000_000)
    // the running context is Ps.context_length, not the model's maximum
    assert.equal(m.contextTokens, 8192)
    // the maximum is model_info['<general.architecture>.context_length']
    assert.equal(m.maxContextTokens, 40960)
    // purr a citit doar endpoint-urile documentate, in ordinea lor, cu {model}
    assert.deepEqual(f.requests.map((r) => `${r.method} ${r.url}`), ['GET /api/ps', 'POST /api/show'])
    assert.deepEqual(JSON.parse(f.requests[1].body), { model: 'qwen3:8b' })
  } finally {
    await f.close()
  }
})

await check('row 76 (1): an older Ollama without Ps.context_length falls back to the num_ctx parameter', async () => {
  const f = await ollamaFake(false)
  try {
    const snap = await readOllamaSettings(f.url)
    assert.equal(snap.models[0].contextTokens, 4096)
    assert.equal(snap.models[0].maxContextTokens, 40960)
  } finally {
    await f.close()
  }
})

await check('row 76 (1): llama.cpp /props gives n_ctx + model_path, /slots is the fallback', async () => {
  const f1 = await llamaFake(LLAMA_PROPS)
  try {
    const snap = await readLlamaCppSettings(f1.url)
    assert.equal(snap.contextTokens, 2048)
    assert.equal(snap.modelName, 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf')
  } finally {
    await f1.close()
  }
  // un /props fara n_ctx: /slots (README 'GET /slots') ofera n_ctx pe slot
  const f2 = await llamaFake({ model_path: '/models/x.gguf', total_slots: 2 }, [{ id: 0, id_task: -1, n_ctx: 512, is_processing: false }, { id: 1, id_task: -1, n_ctx: 512, is_processing: false }])
  try {
    const snap = await readLlamaCppSettings(f2.url)
    assert.equal(snap.contextTokens, 512)
    assert.ok(f2.requests.some((r) => r.url === '/slots'))
  } finally {
    await f2.close()
  }
})

await check('row 76 (1): LM Studio /api/v1/models loaded_instances config (context_length, flash_attention)', async () => {
  const f = await lmstudioFake()
  try {
    const snap = await readLmStudioSettings(f.url)
    assert.equal(snap.models.length, 1)
    assert.equal(snap.models[0].name, 'Qwen3 8B')
    assert.equal(snap.models[0].contextTokens, 4096)
    assert.equal(snap.models[0].flashAttention, false)
  } finally {
    await f.close()
  }
})

await check('row 76 (1): vLLM /v1/models max_model_len is the context figure', async () => {
  const f = await vllmFake(8192)
  try {
    const snap = await readVllmSettings(f.url)
    assert.equal(snap.models.length, 1)
    assert.equal(snap.models[0].name, 'Qwen/Qwen3-8B')
    assert.equal(snap.models[0].contextTokens, 8192)
  } finally {
    await f.close()
  }
})

await check('row 76 (1): identifyServer tells the engines apart by their documented shapes', async () => {
  const ollama = await ollamaFake()
  const lms = await lmstudioFake()
  const llama = await llamaFake(LLAMA_PROPS)
  const vllm = await vllmFake()
  const openai = await openaiFake()
  try {
    assert.equal(await identifyServer(ollama.url), 'ollama')
    assert.equal(await identifyServer(lms.url), 'lmstudio')
    assert.equal(await identifyServer(llama.url), 'llamacpp')
    assert.equal(await identifyServer(vllm.url), 'vllm')
    assert.equal(await identifyServer(openai.url), 'openai')
  } finally {
    await Promise.all([ollama.close(), lms.close(), llama.close(), vllm.close(), openai.close()])
  }
  // un port mort nu e niciun server (null, nu o eroare)
  const dead = await startFake(() => {})
  const deadUrl = dead.url
  await dead.close()
  assert.equal(await identifyServer(deadUrl), null)
})

await check('row 76: only loopback URLs are read (isLoopbackUrl)', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:1234'), true)
  assert.equal(isLoopbackUrl('http://localhost:1234'), true)
  assert.equal(isLoopbackUrl('http://[::1]:1234'), true)
  assert.equal(isLoopbackUrl('http://198.51.100.7:1234'), false)
  assert.equal(isLoopbackUrl('https://api.example.com'), false)
  assert.equal(isLoopbackUrl('nu e un url'), false)
})

/* ================= 2. the findings ================= */

await check('row 76 (2): a partly offloaded model is the partial-offload finding with the measured GPU share', async () => {
  const f = await ollamaFake()
  let findings
  try {
    const snap = await readOllamaSettings(f.url)
    findings = offloadFindings(snap.models)
  } finally {
    await f.close()
  }
  assert.equal(findings.length, 1)
  assert.equal(findings[0].kind, 'partial-offload')
  // 3.2 / 5.3 GB = 60% pe GPU (examples din row: '60% on GPU')
  assert.match(findings[0].text, /split between GPU and RAM/)
  assert.match(findings[0].text, /60% on GPU/)
  assert.match(findings[0].text, /qwen3:8b/)
})

await check('row 76 (2): no partial-offload finding when the model fully fits (positive control)', () => {
  // control pozitiv: aceeasi functie gaseste defectul cand el exista
  const split = [{ name: 'm', sizeBytes: 100, sizeVramBytes: 60, contextTokens: null, flashAttention: null }]
  assert.equal(offloadFindings(split).length, 1)
  // integral pe GPU / fara VRAM raportat: nimic
  assert.deepEqual(offloadFindings([{ name: 'm', sizeBytes: 100, sizeVramBytes: 100, contextTokens: null, flashAttention: null }]), [])
  assert.deepEqual(offloadFindings([{ name: 'm', sizeBytes: 100, sizeVramBytes: 0, contextTokens: null, flashAttention: null }]), [])
  assert.deepEqual(offloadFindings([]), [])
  // without a sourced figure for the suggestion the sentence names no number
  assert.doesNotMatch(offloadFindings(split)[0].text, /tok\/s|\d+x/)
})

await check('row 76 (2): a context below the agent need is a finding with the exact step of the engine', () => {
  assert.equal(AGENT_MIN_CONTEXT_TOKENS, 16384)
  const f = contextFinding('ollama', 2048, false)
  assert.equal(f.kind, 'small-context')
  assert.match(f.text, /2048 tokens/)
  assert.match(f.text, /16k/)
  // exemplul din row: 'Context is 2048 tokens: purr\'s agent needs at least 16k, raise it'
  assert.equal(f.step.copyText, 'OLLAMA_CONTEXT_LENGTH=16384 ollama serve')
  assert.match(f.step.source, /OLLAMA_CONTEXT_LENGTH/)
  assert.equal(f.apply, undefined) // un motor pe care purr nu il gestiona nu prinde Apply
  // pragul: exact 16k nu e sub nevoie
  assert.equal(contextFinding('ollama', 16384, false), null)
  assert.equal(contextFinding('ollama', null, false), null)
  // pasul exact al celorlalte motoare (flag-urile din documentatiile lor)
  assert.equal(contextFinding('llamacpp', 4096, false).step.copyText, '--ctx-size 16384')
  assert.equal(contextFinding('lmstudio', 4096, false).step.copyText, 'Context Length: 16384')
  assert.equal(contextFinding('vllm', 8192, false).step.copyText, '--max-model-len 16384')
  // un motor gestionat poarta apply: true (Apply din panel il rezolva) si
  // niciun pas: purr il porneste el insusi cu contextul tunat (row 70)
  assert.equal(contextFinding('ollama', 2048, true).apply, true)
  assert.equal(contextFinding('ollama', 2048, true).step, undefined)
  // un model al carui maxim e sub nevoie: nu un setting, deci niciun pas
  const capped = contextFinding('ollama', 4096, false, 8192)
  assert.match(capped.text, /supports at most 8192/)
  assert.equal(capped.step, undefined)
  // control: un maxim peste nevoie pastreaza pasul
  assert.ok(contextFinding('ollama', 4096, false, 40960).step)
})

await check('row 76 (2): flash attention off is a finding only when the engine reports it', () => {
  const off = [{ name: 'm', sizeBytes: 0, sizeVramBytes: 0, contextTokens: null, flashAttention: false }]
  const f = flashAttentionFinding(off, false)
  assert.equal(f.kind, 'flash-attention')
  assert.match(f.text, /Flash attention is off/)
  assert.equal(f.step.copyText, 'flash_attention: true')
  assert.match(f.step.source, /flash_attention/)
  // control: pe true / nelucrat (Ollama, llama.cpp) purr nu afirma nimic
  assert.equal(flashAttentionFinding([{ ...off[0], flashAttention: true }], false), null)
  assert.equal(flashAttentionFinding([{ ...off[0], flashAttention: null }], false), null)
  assert.equal(flashAttentionFinding([], false), null)
})

await check('row 76 (2): a faster engine exists for RTX 30 (Strata) and Blackwell (Basalt), never for the target itself', () => {
  const rtx = fasterEngineFinding('ollama', HW_3060)
  assert.equal(rtx.kind, 'faster-engine')
  assert.match(rtx.text, /A faster engine exists for your GPU/)
  assert.match(rtx.text, /Strata/)
  // tinta ea insasi: nimic
  assert.equal(fasterEngineFinding('strata', HW_3060), null)
  const bw = fasterEngineFinding('ollama', HW_5090)
  assert.match(bw.text, /Basalt/)
  assert.equal(fasterEngineFinding('basalt', HW_5090), null)
  // alt hardware: regula owner nu se aplica
  assert.equal(fasterEngineFinding('ollama', HW_CPU16), null)
})

await check('row 76 (2): speed numbers come from the row 73 estimator only, with their source', () => {
  // estimateSpeedFor is the shipped estimator over a catalog model
  const strataModel = CATALOG.find((m) => m.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.ok(strataModel, 'the catalog Strata model exists')
  const est = estimateSpeed(HW_3060, 'strata', strataModel)
  assert.ok(est, 'positive control: the table has a basis for a 3060 + Strata')
  assert.deepEqual(estimateSpeedFor(HW_3060, 'strata', strataModel), est)
  assert.equal(estimateSpeedFor(HW_3060, 'strata', null), undefined)
  // the faster-engine finding carries the row 71 pick's figure + its source
  const recs = recommend({ hardware: HW_3060, engines: [], catalog: CATALOG })
  const rec = recs.find((r) => r.engine === 'strata')
  assert.ok(rec?.speed, 'the 3060 Strata recommendation carries a speed')
  const f = fasterEngineFinding('ollama', HW_3060, recs)
  assert.ok(f.text.includes(`about ${rec.speed.low}-${rec.speed.high} tok/s`), f.text)
  assert.ok(f.text.includes(rec.speed.source.split(' | ')[0]), f.text)
  assert.ok(f.text.includes(rec.model.label), f.text)
  // no recommendation with a basis: no number
  assert.doesNotMatch(fasterEngineFinding('ollama', HW_3060, []).text, /tok\/s/)
  // the offload finding names the suggestion's sourced figure when it fits the GPU
  const split = [{ name: 'm', sizeBytes: 100, sizeVramBytes: 60, contextTokens: null, flashAttention: null }]
  const withSugg = offloadFindings(split, { modelId: rec.model.id, label: rec.model.label, engine: 'strata', reason: '', fit: 'gpu', speed: rec.speed })
  assert.ok(withSugg[0].text.includes(`about ${rec.speed.low}-${rec.speed.high} tok/s on your GPU`), withSugg[0].text)
  const cpuSugg = offloadFindings(split, { modelId: 'x', label: 'X', engine: 'ollama', reason: '', fit: 'cpu', speed: rec.speed })
  assert.doesNotMatch(cpuSugg[0].text, /tok\/s/)
})

await check('row 76 (3): tunedLaunchFor is the row 70 tuning preview (vLLM: nothing to tune)', () => {
  const model = CATALOG.find((m) => m.source.kind === 'ollama')
  assert.ok(model, 'the catalog has an Ollama model')
  const t = tunedLaunchFor('ollama', HW_3060, model)
  assert.ok(t)
  assert.equal(t.summary, tuningPreviewFor('ollama', HW_3060, model, {}).line)
  assert.match(t.summary, /^Tuned for /)
  // the saved overrides travel to the line (the same preview the Advanced panel shows)
  const o = tunedLaunchFor('ollama', HW_3060, model, { contextLength: '32768' })
  assert.equal(o.summary, tuningPreviewFor('ollama', HW_3060, model, { contextLength: '32768' }).line)
  assert.equal(tunedLaunchFor('vllm', HW_3060, null), undefined)
})

/* ================= 3. the actions ================= */

await check('row 76 (3): Apply on an engine purr does not manage is refused; the step is what it shows', async () => {
  const calls = []
  const res = await applyOptimizeFor(
    'llamacpp',
    {
      hardware: HW_CPU16,
      running: true,
      managed: false,
      tuningFor: () => ({ summary: 'tuned' }),
      restart: async (engine, mid) => { calls.push([engine, mid]); return { applied: true, taskId: 't' } },
    },
    'x.gguf',
  )
  assert.equal(res.applied, false)
  assert.match(res.reason ?? '', /does not manage/)
  // purr nu atinge configuratia motorului strain: restart-ul nu a pornit
  assert.deepEqual(calls, [])
})

await check('row 76 (3): Apply with nothing to tune (vLLM) says so and never restarts', async () => {
  const res = await applyOptimizeFor(
    'vllm',
    { hardware: HW_3060, running: true, managed: true, tuningFor: (e, h) => tunedLaunchFor(e, h, null), restart: async () => { throw new Error('must not restart') } },
  )
  assert.deepEqual(res, { applied: false, reason: APPLY_TUNING_UNAVAILABLE })
})

await check('row 76 (3): Apply with the row 70 tuning restarts through the existing path (taskId = progress)', async () => {
  const calls = []
  const res = await applyOptimizeFor(
    'ollama',
    {
      hardware: HW_CPU16,
      running: true,
      managed: true,
      tuningFor: () => ({ summary: '64k context, flash attention on' }),
      restart: async (engine, mid) => { calls.push([engine, mid]); return { applied: true, taskId: 'task-9' } },
    },
    'qwen3:8b',
  )
  assert.equal(res.applied, true)
  assert.equal(res.taskId, 'task-9')
  // the tuned line travels back for the toast
  assert.equal(res.summary, '64k context, flash attention on')
  assert.deepEqual(calls, [['ollama', 'qwen3:8b']])
  // un motor oprit: restart-ul nu e offered, se spune pe ce e vina
  const stopped = await applyOptimizeFor(
    'ollama',
    { hardware: HW_CPU16, running: false, managed: true, tuningFor: () => ({ summary: 'x' }), restart: async () => { throw new Error('must not restart') } },
  )
  assert.equal(stopped.applied, false)
  assert.match(stopped.reason ?? '', /not running/)
})

await check('row 76 (3): the manager refuses an unknown engine and an engine purr does not manage', async () => {
  const home = mkdtempSync(join(tmpdir(), 'purr-opt-test-'))
  const enginesDir = mkdtempSync(join(tmpdir(), 'purr-opt-engines-'))
  try {
    const mgr = new SetupManager({
      enginesDir,
      modelsDir: () => join(home, 'models'),
      getSettings: () => ({ endpoints: [], managedEngine: null }),
      setSettings: async (s) => s,
      hardware: async () => HW_CPU16,
      // detectia nu sondeaza porturi reale: nimic nu ruleaza, nimic instalat
      probePort: async () => null,
      probeStrataSignal: async () => false,
      portInUse: async () => false,
      homeDir: home,
      pathEnv: '/nonexistent-purr-test-path',
      localAppData: join(home, 'LocalAppData'),
    })
    await assert.rejects(() => mgr.applyOptimize('nope'), /unknown engine/)
    // ollama nu e instalat de purr (enginesDir gol, PATH gol, home gol):
    // Apply e refuzat cu regula randului, nu cu tuning-ul
    const res = await mgr.applyOptimize('ollama')
    assert.equal(res.applied, false)
    assert.match(res.reason ?? '', /does not manage/)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

/* ================= 4. the report assembly ================= */

await check('row 76 (3): the manager never restarts a server purr did not start (installed by purr, started elsewhere)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'purr-opt-test-'))
  const enginesDir = mkdtempSync(join(tmpdir(), 'purr-opt-engines-'))
  try {
    // a purr-installed Ollama (<engines>/ollama/<v>/ollama, the layout of
    // test-setup 'a purr engine folder is found') that answers on its port
    // but was not started by this purr: managed, yet not purr's to stop
    const dir = join(enginesDir, 'ollama', '0.1.2')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ollama'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(dir, 'ollama'), 0o755)
    let tuned = 0
    const mgr = new SetupManager({
      enginesDir,
      modelsDir: () => join(home, 'models'),
      getSettings: () => ({ endpoints: [], managedEngine: null }),
      setSettings: async (s) => s,
      hardware: async () => HW_CPU16,
      // only the stubbed probe answers: no real port is reached
      probePort: async (url) => (url.includes(':11434') ? 'ollama' : null),
      probeStrataSignal: async () => false,
      portInUse: async () => false,
      homeDir: home,
      pathEnv: '/nonexistent-purr-test-path',
      localAppData: join(home, 'LocalAppData'),
      tuningFor: () => { tuned++; return { summary: 'Tuned for test' } },
    })
    const statuses = await mgr.engineStatuses()
    const o = statuses.find((x) => x.id === 'ollama')
    assert.equal(o.installed, 'purr', 'positive control: the purr layout is detected')
    assert.equal(o.running, true)
    assert.notEqual(o.startedByPurr, true)
    const res = await mgr.applyOptimize('ollama')
    assert.equal(tuned, 1)
    assert.equal(res.applied, false)
    assert.match(res.reason ?? '', /did not start this server/)
    assert.equal(res.taskId, undefined)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 76 (1)+(2): the report assembles detection, the external servers and the recommendation', async () => {
  const ollama = await ollamaFake()
  const lms = await lmstudioFake()
  try {
    const engines = [
      { id: 'ollama', installed: 'purr', running: true, baseUrl: ollama.url, startedByPurr: true, supported: true },
      { id: 'llamacpp', installed: 'system', running: false, supported: true },
    ]
    const report = await buildOptimizeReport({
      engines,
      hardware: HW_CPU16,
      catalog: CATALOG,
      defaultPorts: [],
      extraBaseUrls: [lms.url],
    })
    const ollamaEntry = report.engines.find((x) => x.id === 'ollama')
    assert.ok(ollamaEntry)
    assert.equal(ollamaEntry.managed, true)
    assert.equal(ollamaEntry.running, true)
    const kinds = ollamaEntry.findings.map((f) => f.kind)
    assert.ok(kinds.includes('partial-offload'), `findings: ${kinds.join(', ')}`)
    assert.ok(kinds.includes('small-context'), `findings: ${kinds.join(', ')}`)
    const llamaEntry = report.engines.find((x) => x.id === 'llamacpp')
    assert.ok(llamaEntry)
    assert.equal(llamaEntry.running, false)
    assert.match(llamaEntry.note ?? '', /Not running/)
    // LM Studio: rand extern, purr nu il gestiona
    const ext = report.engines.find((x) => x.id.startsWith('lmstudio@'))
    assert.ok(ext, 'no external LM Studio entry')
    assert.equal(ext.managed, false)
    assert.equal(ext.label, 'LM Studio')
    const extKinds = ext.findings.map((f) => f.kind)
    assert.ok(extKinds.includes('small-context'), `external findings: ${extKinds.join(', ')}`)
    assert.ok(extKinds.includes('flash-attention'), `external findings: ${extKinds.join(', ')}`)
    // row 76 (3): 'Switch model' ofera recomandarea row 71 pentru masina asta;
    // row 82 part 2: never the model the engine already serves (the fake
    // Ollama has qwen3:8b loaded, the first recommendation here), so the
    // offer is the next one
    const recs = recommend({ hardware: HW_CPU16, engines, catalog: CATALOG })
    assert.ok(recs.length > 0)
    assert.equal(recs[0].model.id, 'ollama-qwen3-8b', 'positive control: the loaded model is the first recommendation')
    const expected = recs.find((r) => r.model.id !== 'ollama-qwen3-8b')
    assert.ok(ollamaEntry.suggestion)
    assert.notEqual(ollamaEntry.suggestion.modelId, 'ollama-qwen3-8b')
    assert.equal(ollamaEntry.suggestion.modelId, expected.model.id)
    assert.equal(ollamaEntry.suggestion.label, expected.model.label)
    assert.equal(ollamaEntry.suggestion.engine, expected.engine)
  } finally {
    await Promise.all([ollama.close(), lms.close()])
  }
})

await check('row 76 (1): an endpoint that does not answer becomes a note, never a crash', async () => {
  const dead = await startFake(() => {})
  const deadUrl = dead.url
  await dead.close() // portul mort: niciun raspuns
  const report = await buildOptimizeReport({
    engines: [{ id: 'ollama', installed: 'purr', running: true, baseUrl: deadUrl, startedByPurr: true, supported: true }],
    hardware: HW_CPU16,
    catalog: CATALOG,
    defaultPorts: [],
  })
  const entry = report.engines.find((x) => x.id === 'ollama')
  assert.ok(entry)
  assert.deepEqual(entry.findings, [])
  assert.match(entry.note ?? '', /did not answer/)
})

await check('row 76: the hidden test mode probes only the mapped ports (never a real default port)', async () => {
  const lms = await lmstudioFake()
  const prevHidden = process.env['PURR_TEST_HIDDEN']
  const prevPorts = process.env['PURR_TEST_PROBE_PORTS']
  try {
    // modul hidden, portul 1234 mapat pe fake: portul e sondat (control pozitiv)
    process.env['PURR_TEST_HIDDEN'] = '1'
    process.env['PURR_TEST_PROBE_PORTS'] = `1234=${lms.port}`
    let report = await buildOptimizeReport({ engines: [], hardware: HW_CPU16, catalog: CATALOG, defaultPorts: [1234] })
    assert.ok(report.engines.some((x) => x.id.startsWith('lmstudio@')), 'the mapped port was not probed')
    // 8000 nemapat: nici macar nu e sondat (raportul nu are intrare pentru el)
    report = await buildOptimizeReport({ engines: [], hardware: HW_CPU16, catalog: CATALOG, defaultPorts: [8000] })
    assert.deepEqual(report.engines, [])
    // producerea (fara PURR_TEST_HIDDEN): porturile default sunt sondate;
    // testam mecanismul cu portul fake ca 'default', ca sa nu atingem 8000 real
    delete process.env['PURR_TEST_HIDDEN']
    report = await buildOptimizeReport({ engines: [], hardware: HW_CPU16, catalog: CATALOG, defaultPorts: [lms.port] })
    assert.ok(report.engines.some((x) => x.id.startsWith('lmstudio@')), 'production mode did not probe the port')
  } finally {
    if (prevHidden === undefined) delete process.env['PURR_TEST_HIDDEN']
    else process.env['PURR_TEST_HIDDEN'] = prevHidden
    if (prevPorts === undefined) delete process.env['PURR_TEST_PROBE_PORTS']
    else process.env['PURR_TEST_PROBE_PORTS'] = prevPorts
    await lms.close()
  }
})

await check('row 76: the default ports are the documented ones (1234 LM Studio, 8000 vLLM, 8080 llama.cpp/Strata)', () => {
  // citatiile stau in engineSettings.ts; lista e fixa ca sa nu apara porturi
  // inventate in testele de runtime
  assert.deepEqual(DEFAULT_OPTIMIZE_PORTS, [1234, 8000, 8080])
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)