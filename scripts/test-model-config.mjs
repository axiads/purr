#!/usr/bin/env node
/**
 * Unit tests for row 13 (model-wire): the pure modelConfig module, the wire
 * builders (buildOpenAIBody / buildOllamaBody / ThinkSplitter) and both
 * provider adapters' streaming paths (MC1-MC10 of the row, plus extra checks
 * for everything else built). The provider layer imports no electron, so no
 * stub is needed; only the resolve hook for extensionless relative .ts
 * specifiers (pattern of scripts/test-provider-auth.mjs).
 *
 * Every network check runs against a tiny node:http server bound to port 0 on
 * this machine, fed by the synthetic fixture scripts/fixtures/openai-reasoning-stream.txt
 * (the shape of model controls design section 0); no check touches Basalt,
 * Strata or any real server, and the owner's real purr profile is never
 * touched. Every check has a positive control where an empty pass would be
 * possible. Zero external dependencies.
 * Run: node scripts/test-model-config.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

// hook-ul trebuie inregistrat INAINTE de orice import .ts (importurile statice
// sunt ridicate, deci modulele testate se importa dinamic, mai jos)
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

const mc = await import('../src/shared/modelConfig.ts')
const {
  REASONING_LEVELS,
  SAMPLING_PRESETS,
  MAX_MODEL_CONFIGS,
  modelKey,
  isReasoningLevel,
  normalizeModelConfig,
  normalizeModelConfigs,
  resolveParams,
  agentTurnTokens,
} = mc
const { DEFAULT_SETTINGS, defaultsCopy, normalizeSettings } = await import('../src/shared/settings.ts')
const { buildOpenAIBody, buildOllamaBody, carriesOpenAIExtras, ThinkSplitter } = await import('../src/main/domains/providers/internal/wire.ts')
const openai = await import('../src/main/domains/providers/internal/openaiProvider.ts')
const ollama = await import('../src/main/domains/providers/internal/ollamaProvider.ts')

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

const MESSAGES = [{ role: 'user', content: 'hi' }]

/* ================= MC1: normalizeModelConfig ================= */

await check('MC1: a valid config passes through unchanged (positive control)', () => {
  const valid = {
    key: 'p1::m1',
    contextWindow: 4096,
    maxOutputTokens: 2048,
    agentTurnTokens: 4096,
    reasoning: 'medium',
    sampling: { temperature: 0.7, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.2, seed: 7 },
  }
  assert.deepStrictEqual(normalizeModelConfig(valid), valid)
})

await check('MC1: every out-of-range or mistyped field is dropped, the rest kept', () => {
  const base = () => ({
    key: 'p1::m1',
    contextWindow: 4096,
    maxOutputTokens: 2048,
    agentTurnTokens: 4096,
    reasoning: 'low',
    sampling: { temperature: 0.7, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.2, seed: 7 },
  })
  const dropped = (mutate, gone) => {
    const raw = base()
    mutate(raw)
    const out = normalizeModelConfig(raw)
    assert.ok(out, 'the config itself must survive')
    gone(out)
    // positive control: the untouched base keeps everything
    assert.deepStrictEqual(normalizeModelConfig(base()), base())
  }
  dropped((r) => (r.sampling.temperature = 3), (o) => assert.ok(!('temperature' in o.sampling)))
  dropped((r) => (r.sampling.topP = 0), (o) => assert.ok(!('topP' in o.sampling)))
  dropped((r) => (r.sampling.topK = 1.5), (o) => assert.ok(!('topK' in o.sampling)))
  dropped((r) => (r.sampling.minP = 1.5), (o) => assert.ok(!('minP' in o.sampling)))
  dropped((r) => (r.sampling.repeatPenalty = 0.1), (o) => assert.ok(!('repeatPenalty' in o.sampling)))
  dropped((r) => (r.sampling.presencePenalty = 3), (o) => assert.ok(!('presencePenalty' in o.sampling)))
  dropped((r) => (r.sampling.seed = -1), (o) => assert.ok(!('seed' in o.sampling)))
  dropped((r) => (r.contextWindow = 100), (o) => assert.ok(!('contextWindow' in o)))
  dropped((r) => (r.maxOutputTokens = 10), (o) => assert.ok(!('maxOutputTokens' in o)))
  dropped((r) => (r.agentTurnTokens = 10), (o) => assert.ok(!('agentTurnTokens' in o)))
  dropped((r) => (r.reasoning = 'bogus'), (o) => assert.ok(!('reasoning' in o)))
  dropped((r) => (r.sampling = 'nope'), (o) => assert.ok(!('sampling' in o)))
  dropped((r) => (r.sampling = { temperature: 99 }), (o) => assert.ok(!('sampling' in o), 'an all-invalid sampling object leaves no sampling key'))
  // unknown keys are dropped
  const raw = base()
  raw.foo = 1
  assert.ok(!('foo' in normalizeModelConfig(raw)))
})

await check('MC1: the boundary values of every range are kept', () => {
  const edge = {
    key: 'k',
    contextWindow: 512,
    maxOutputTokens: 64,
    agentTurnTokens: 512,
    sampling: { temperature: 0, topP: 0.0001, topK: 0, minP: 0, repeatPenalty: 0.5, presencePenalty: -2, seed: 0 },
  }
  assert.deepStrictEqual(normalizeModelConfig(edge), edge)
  const edge2 = {
    key: 'k',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    agentTurnTokens: 65536,
    sampling: { temperature: 2, topP: 1, topK: 1000, minP: 1, repeatPenalty: 2, presencePenalty: 2, seed: 2147483647 },
  }
  assert.deepStrictEqual(normalizeModelConfig(edge2), edge2)
})

await check('MC1: non-objects and keyless entries become null', () => {
  for (const bad of [null, undefined, 42, 'str', [], true, {}, { key: '' }, { key: 7 }]) {
    assert.equal(normalizeModelConfig(bad), null, `expected null for ${JSON.stringify(bad)}`)
  }
  // positive control: a string key survives
  assert.deepStrictEqual(normalizeModelConfig({ key: 'p::m' }), { key: 'p::m' })
})

/* ================= MC2: normalizeModelConfigs ================= */

await check('MC2: garbage lists and entries are dropped, valid ones survive', () => {
  assert.deepStrictEqual(normalizeModelConfigs('nope'), [])
  assert.deepStrictEqual(normalizeModelConfigs(null), [])
  assert.deepStrictEqual(normalizeModelConfigs({}), [])
  assert.deepStrictEqual(normalizeModelConfigs([null, 'x', 42, {}, { key: '' }]), [])
  // positive control: one valid entry among the garbage survives
  const out = normalizeModelConfigs([null, { key: 'p::m', reasoning: 'low' }, 'x'])
  assert.deepStrictEqual(out, [{ key: 'p::m', reasoning: 'low' }])
})

await check('MC2: duplicates collapse by key, last wins', () => {
  const out = normalizeModelConfigs([
    { key: 'a', reasoning: 'low' },
    { key: 'b', reasoning: 'high' },
    { key: 'a', reasoning: 'medium' },
  ])
  assert.deepStrictEqual(out, [
    { key: 'a', reasoning: 'medium' },
    { key: 'b', reasoning: 'high' },
  ])
})

await check(`MC2: more than ${MAX_MODEL_CONFIGS} entries keep the first ${MAX_MODEL_CONFIGS}`, () => {
  const many = Array.from({ length: MAX_MODEL_CONFIGS + 5 }, (_, i) => ({ key: `p::m${i}` }))
  const out = normalizeModelConfigs(many)
  assert.equal(out.length, MAX_MODEL_CONFIGS)
  assert.equal(out[0].key, 'p::m0')
  assert.equal(out[MAX_MODEL_CONFIGS - 1].key, `p::m${MAX_MODEL_CONFIGS - 1}`)
  // positive control: a list of exactly the cap keeps everything
  assert.equal(normalizeModelConfigs(many.slice(0, MAX_MODEL_CONFIGS)).length, MAX_MODEL_CONFIGS)
})

/* ================= MC3: modelKey + presets ================= */

await check('MC3: modelKey is providerId::modelName', () => {
  assert.equal(modelKey('p1', 'qwen4'), 'p1::qwen4')
  assert.equal(modelKey('manual:http://127.0.0.1:11434', 'llama3:8b'), 'manual:http://127.0.0.1:11434::llama3:8b')
})

await check('MC3: REASONING_LEVELS and isReasoningLevel', () => {
  assert.deepStrictEqual([...REASONING_LEVELS], ['off', 'low', 'medium', 'high'])
  for (const l of REASONING_LEVELS) assert.ok(isReasoningLevel(l))
  for (const bad of ['bogus', 'OFF', 'Off', '', null, undefined, 42, {}]) assert.ok(!isReasoningLevel(bad), `expected false for ${JSON.stringify(bad)}`)
})

await check('MC3: the four presets carry the documented values, server is {}', () => {
  assert.equal(SAMPLING_PRESETS.length, 4)
  assert.deepStrictEqual(
    SAMPLING_PRESETS.map((p) => p.id),
    ['server', 'precise', 'balanced', 'creative'],
  )
  const byId = Object.fromEntries(SAMPLING_PRESETS.map((p) => [p.id, p]))
  assert.deepStrictEqual(byId.server.params, {})
  assert.deepStrictEqual(byId.precise.params, { temperature: 0.2, topP: 0.9 })
  assert.deepStrictEqual(byId.balanced.params, { temperature: 0.7, topP: 0.9 })
  assert.deepStrictEqual(byId.creative.params, { temperature: 1.0, topP: 0.95 })
  for (const p of SAMPLING_PRESETS) assert.ok(typeof p.label === 'string' && p.label.length > 0, 'every preset has a label')
})

/* ================= MC4: resolveParams ================= */

await check('MC4: session choice beats the model default, which beats Auto', () => {
  const cfg = { key: 'k', reasoning: 'low' }
  assert.equal(resolveParams(cfg, undefined, 8192, 'chat').reasoning, 'low', 'no session choice: the model default')
  assert.equal(resolveParams(cfg, 'high', 8192, 'chat').reasoning, 'high', 'the session choice wins')
  assert.equal(resolveParams(cfg, null, 8192, 'chat').reasoning, 'low', 'null session = Auto = the model default')
  assert.equal(resolveParams(cfg, 'bogus', 8192, 'chat').reasoning, 'low', 'an invalid session value is Auto')
  assert.equal(resolveParams(undefined, undefined, 8192, 'chat').reasoning, undefined, 'no config, no session: Auto')
  assert.equal(resolveParams(undefined, 'high', 8192, 'chat').reasoning, 'high')
  assert.equal(resolveParams({ key: 'k', reasoning: 'bogus' }, undefined, 8192, 'chat').reasoning, undefined, 'an invalid model default is Auto')
})

await check('MC4: chat uses maxOutputTokens, agent turns use agentTurnTokens', () => {
  const cfg = { key: 'k', maxOutputTokens: 500, agentTurnTokens: 1500, reasoning: 'low' }
  assert.equal(resolveParams(cfg, undefined, 8192, 'chat').maxTokens, 500)
  assert.equal(resolveParams(cfg, undefined, 8192, 'agent').maxTokens, 1500)
  // positive control: without the explicit fields the defaults apply
  assert.equal(resolveParams({ key: 'k' }, undefined, 8192, 'chat').maxTokens, undefined)
  assert.equal(resolveParams({ key: 'k' }, 'off', 8192, 'agent').maxTokens, 2048)
})

await check('MC4: contextWindow is the override, else the probed window', () => {
  const cfg = { key: 'k', contextWindow: 4096 }
  assert.equal(resolveParams(cfg, undefined, 8192, 'chat').contextWindow, 4096)
  assert.equal(resolveParams(undefined, undefined, 8192, 'chat').contextWindow, 8192)
  assert.equal(resolveParams(undefined, undefined, undefined, 'chat').contextWindow, undefined)
  // sampling comes from the config
  assert.deepStrictEqual(resolveParams({ key: 'k', sampling: { temperature: 0.3 } }, undefined, 8192, 'chat').sampling, { temperature: 0.3 })
  assert.deepStrictEqual(resolveParams(undefined, undefined, 8192, 'chat').sampling, {})
})

/* ================= MC5: agentTurnTokens ================= */

await check('MC5: off -> 2048, Auto and every level -> 8192, explicit config wins', () => {
  assert.equal(agentTurnTokens(undefined, 'off'), 2048)
  assert.equal(agentTurnTokens(undefined, undefined), 8192)
  for (const l of ['low', 'medium', 'high']) assert.equal(agentTurnTokens(undefined, l), 8192)
  const cfg = { key: 'k', agentTurnTokens: 12345 }
  assert.equal(agentTurnTokens(cfg, 'off'), 12345)
  assert.equal(agentTurnTokens(cfg, undefined), 12345)
  assert.equal(agentTurnTokens(cfg, 'high'), 12345)
})

/* ================= MC6: buildOpenAIBody ================= */

const todayOpenAiBody = (req, messages) => ({
  model: req.model,
  messages,
  stream: true,
  ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
  ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
})

await check('MC6: with no config and Auto the body is byte-identical to today (positive control)', () => {
  const reqs = [
    { model: 'qwen4', messages: MESSAGES },
    { model: 'qwen4', messages: MESSAGES, maxTokens: 100 },
    { model: 'qwen4', messages: MESSAGES, temperature: 0.7 },
    { model: 'qwen4', messages: MESSAGES, maxTokens: 100, temperature: 0.7 },
  ]
  for (const req of reqs) {
    const built = buildOpenAIBody(req, MESSAGES, { extras: true })
    const today = todayOpenAiBody(req, MESSAGES)
    assert.deepStrictEqual(built, today)
    // "byte-identical", not just deep-equal: the serialized form matches too
    assert.equal(JSON.stringify(built), JSON.stringify(today))
    assert.ok(!('stream_options' in built), 'stream_options is never added (clarification (d))')
  }
})

await check('MC6: reasoning levels map to reasoning_effort + chat_template_kwargs', () => {
  const req = { model: 'm', messages: MESSAGES }
  const off = buildOpenAIBody({ ...req, reasoning: 'off' }, MESSAGES, { extras: true })
  assert.equal(off.reasoning_effort, 'none')
  assert.deepStrictEqual(off.chat_template_kwargs, { enable_thinking: false })
  for (const level of ['low', 'medium', 'high']) {
    const b = buildOpenAIBody({ ...req, reasoning: level }, MESSAGES, { extras: true })
    assert.equal(b.reasoning_effort, level)
    assert.deepStrictEqual(b.chat_template_kwargs, { enable_thinking: true })
  }
  // Auto sends neither field
  const auto = buildOpenAIBody(req, MESSAGES, { extras: true })
  assert.ok(!('reasoning_effort' in auto))
  assert.ok(!('chat_template_kwargs' in auto))
})

await check('MC6: sampling fields use the OpenAI names, repeat penalty under both names', () => {
  const b = buildOpenAIBody(
    { model: 'm', messages: MESSAGES, sampling: { temperature: 0.3, topP: 0.8, topK: 40, minP: 0.05, repeatPenalty: 1.2, presencePenalty: 0.5, seed: 42 } },
    MESSAGES,
    { extras: true },
  )
  assert.equal(b.temperature, 0.3)
  assert.equal(b.top_p, 0.8)
  assert.equal(b.top_k, 40)
  assert.equal(b.min_p, 0.05)
  assert.equal(b.presence_penalty, 0.5)
  assert.equal(b.seed, 42)
  assert.equal(b.repetition_penalty, 1.2)
  assert.equal(b.repeat_penalty, 1.2)
})

await check('MC6: extras false strips every M5D field and keeps the base body', () => {
  const req = { model: 'm', messages: MESSAGES, maxTokens: 100, temperature: 0.5, reasoning: 'high', sampling: { temperature: 0.9, topK: 40, seed: 7 } }
  const withExtras = buildOpenAIBody(req, MESSAGES, { extras: true })
  assert.ok(carriesOpenAIExtras(withExtras), 'positive control: the extras body carries extras')
  const bare = buildOpenAIBody(req, MESSAGES, { extras: false })
  assert.deepStrictEqual(bare, { model: 'm', messages: MESSAGES, stream: true, max_tokens: 100, temperature: 0.5 })
  assert.ok(!carriesOpenAIExtras(bare))
  for (const key of ['reasoning_effort', 'chat_template_kwargs', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'seed', 'repetition_penalty', 'repeat_penalty']) {
    assert.ok(!(key in bare), `${key} must not be sent with extras: false`)
  }
})

await check('MC6 (clarification (c)): untrusted reasoning and sampling values are validated', () => {
  const req = { model: 'm', messages: MESSAGES }
  // an invalid reasoning level is Auto: no field sent
  const bogus = buildOpenAIBody({ ...req, reasoning: 'bogus' }, MESSAGES, { extras: true })
  assert.ok(!('reasoning_effort' in bogus))
  assert.ok(!('chat_template_kwargs' in bogus))
  assert.ok(!carriesOpenAIExtras(bogus), 'a request carrying no valid extra carries no extra at all')
  // out-of-range sampling values are dropped, in-range ones kept
  const bad = buildOpenAIBody(
    { ...req, sampling: { temperature: 3, topP: 0, topK: 1.5, seed: -1, minP: 2, repeatPenalty: 9, presencePenalty: -5 } },
    MESSAGES,
    { extras: true },
  )
  assert.ok(!carriesOpenAIExtras(bad), 'every sampling value was out of range, so no extra is carried')
  const mixed = buildOpenAIBody({ ...req, sampling: { temperature: 3, topK: 40 } }, MESSAGES, { extras: true })
  assert.ok(!('temperature' in mixed), 'the out-of-range temperature is dropped')
  assert.equal(mixed.top_k, 40, 'the valid topK is kept')
  // the legacy temperature gets the same 0..2 validation (it is mapped into sampling.temperature)
  assert.ok(!('temperature' in buildOpenAIBody({ ...req, temperature: 5 }, MESSAGES, { extras: true })))
  assert.equal(buildOpenAIBody({ ...req, temperature: 2 }, MESSAGES, { extras: true }).temperature, 2)
})

await check('MC6 (clarification (e)): sampling.temperature wins over the legacy field', () => {
  const req = { model: 'm', messages: MESSAGES }
  assert.equal(buildOpenAIBody({ ...req, temperature: 0.5, sampling: { temperature: 0.9 } }, MESSAGES, { extras: true }).temperature, 0.9)
  assert.equal(buildOpenAIBody({ ...req, sampling: { temperature: 0.9 } }, MESSAGES, { extras: true }).temperature, 0.9)
  assert.equal(buildOpenAIBody({ ...req, temperature: 0.5 }, MESSAGES, { extras: true }).temperature, 0.5)
  // with extras: false the sampling fields are not sent, the legacy one stands
  assert.equal(buildOpenAIBody({ ...req, temperature: 0.5, sampling: { temperature: 0.9 } }, MESSAGES, { extras: false }).temperature, 0.5)
  assert.equal(buildOpenAIBody({ ...req, sampling: { temperature: 0.9 } }, MESSAGES, { extras: false }).temperature, undefined)
})

/* ================= MC7: buildOllamaBody ================= */

await check('MC7: one options object per request (the old two-spread bug is gone)', () => {
  // the old code spread options twice: the second replaced the first and
  // num_predict was lost whenever a temperature was set
  const b = buildOllamaBody({ model: 'm', messages: MESSAGES, maxTokens: 100, temperature: 0.7 }, MESSAGES, undefined)
  assert.deepStrictEqual(b.options, { num_predict: 100, temperature: 0.7 })
  // and with sampling on top of everything
  const b2 = buildOllamaBody({ model: 'm', messages: MESSAGES, maxTokens: 100, temperature: 0.7, sampling: { topK: 40 } }, MESSAGES, undefined)
  assert.deepStrictEqual(b2.options, { num_predict: 100, temperature: 0.7, top_k: 40 })
})

await check('MC7: num_ctx from a valid contextWindow, dropped when invalid', () => {
  assert.equal(buildOllamaBody({ model: 'm', messages: MESSAGES, contextWindow: 4096 }, MESSAGES, undefined).options.num_ctx, 4096)
  const bad = buildOllamaBody({ model: 'm', messages: MESSAGES, contextWindow: 100 }, MESSAGES, undefined)
  assert.ok(!('options' in bad), 'an invalid contextWindow leaves no options at all')
  // positive control: a valid window next to an invalid one keeps the valid one
  const ok = buildOllamaBody({ model: 'm', messages: MESSAGES, contextWindow: 512, maxTokens: 10 }, MESSAGES, undefined)
  assert.deepStrictEqual(ok.options, { num_predict: 10, num_ctx: 512 })
})

await check('MC7: think mapping Auto/off/level, with and without metadata', () => {
  const req = (reasoning) => ({ model: 'm', messages: MESSAGES, ...(reasoning ? { reasoning } : {}) })
  // Auto: the field is not sent
  assert.ok(!('think' in buildOllamaBody(req(undefined), MESSAGES, undefined)))
  assert.ok(!('think' in buildOllamaBody(req(undefined), MESSAGES, { values: ['low', 'high'] })))
  // no metadata at all (clarification (b)): off = false, a level = true
  assert.equal(buildOllamaBody(req('off'), MESSAGES, undefined).think, false)
  assert.equal(buildOllamaBody(req('high'), MESSAGES, undefined).think, true)
  // metadata: the level string when values contain it, true otherwise
  const values = { values: ['low', 'high'] }
  assert.equal(buildOllamaBody(req('low'), MESSAGES, values).think, 'low')
  assert.equal(buildOllamaBody(req('high'), MESSAGES, values).think, 'high')
  assert.equal(buildOllamaBody(req('medium'), MESSAGES, values).think, true)
  assert.equal(buildOllamaBody(req('off'), MESSAGES, values).think, false)
  // values with false plus levels: off still sends false
  assert.equal(buildOllamaBody(req('off'), MESSAGES, { values: [false, 'low'] }).think, false)
})

await check('MC7 (clarification (a)): values exactly [false] never gets think, at any level', () => {
  const noSupport = { values: [false] }
  for (const level of ['off', 'low', 'medium', 'high', undefined]) {
    const req = { model: 'm', messages: MESSAGES, ...(level ? { reasoning: level } : {}) }
    const b = buildOllamaBody(req, MESSAGES, noSupport)
    assert.ok(!('think' in b), `think must never be sent for values [false], got ${JSON.stringify(b.think)} at level ${level}`)
  }
  // positive control: values [false, 'low'] is NOT "exactly [false]", so off sends false
  assert.equal(buildOllamaBody({ model: 'm', messages: MESSAGES, reasoning: 'off' }, MESSAGES, { values: [false, 'low'] }).think, false)
})

await check('MC7: sampling fields and the untrusted-value validation', () => {
  const b = buildOllamaBody(
    { model: 'm', messages: MESSAGES, sampling: { temperature: 0.4, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.3, seed: 9 } },
    MESSAGES,
    undefined,
  )
  assert.deepStrictEqual(b.options, { temperature: 0.4, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, presence_penalty: 0.3, seed: 9 })
  // clarification (c): invalid values are dropped, an invalid reasoning level is Auto
  const bad = buildOllamaBody({ model: 'm', messages: MESSAGES, reasoning: 'bogus', sampling: { temperature: 3, topK: 1.5 } }, MESSAGES, undefined)
  assert.ok(!('think' in bad))
  assert.ok(!('options' in bad))
})

await check('MC7: with nothing set the body is byte-identical to today (positive control)', () => {
  const req = { model: 'm', messages: MESSAGES }
  const built = buildOllamaBody(req, MESSAGES, undefined)
  const today = { model: 'm', messages: MESSAGES, stream: true }
  assert.deepStrictEqual(built, today)
  assert.equal(JSON.stringify(built), JSON.stringify(today))
})

/* ================= MC8: ThinkSplitter ================= */

await check('MC8: text without tags is all content', () => {
  const s = new ThinkSplitter()
  assert.deepStrictEqual(s.push('hello world'), { content: 'hello world', reasoning: '' })
  assert.deepStrictEqual(s.flush(), { content: '', reasoning: '' })
})

await check('MC8: a whole tag in one chunk splits content and reasoning', () => {
  const s = new ThinkSplitter()
  const out = s.push('before <think>inner</think> after')
  assert.equal(out.reasoning, 'inner')
  assert.equal(out.content, 'before  after')
  assert.deepStrictEqual(s.flush(), { content: '', reasoning: '' })
})

await check('MC8: tags split across chunks are held until they complete', () => {
  const s = new ThinkSplitter()
  assert.deepStrictEqual(s.push('a<thi'), { content: 'a', reasoning: '' })
  assert.deepStrictEqual(s.push('nk>reason</th'), { content: '', reasoning: 'reason' })
  assert.deepStrictEqual(s.push('ink>tail'), { content: 'tail', reasoning: '' })
  assert.deepStrictEqual(s.flush(), { content: '', reasoning: '' })
})

await check('MC8: an unclosed <think> keeps its remainder as reasoning (flush)', () => {
  const s = new ThinkSplitter()
  const out = s.push('<think>only reasoning')
  assert.deepStrictEqual(out, { content: '', reasoning: 'only reasoning' })
  assert.deepStrictEqual(s.flush(), { content: '', reasoning: '' })
  // a partial closing tag held at the end stays reasoning too (plan §7)
  const s2 = new ThinkSplitter()
  const out2 = s2.push('<think>partial</th')
  assert.equal(out2.reasoning, 'partial')
  assert.deepStrictEqual(s2.flush(), { content: '', reasoning: '</th' })
})

await check('MC8: text before <think> remains content', () => {
  const s = new ThinkSplitter()
  const out = s.push('x<think>y</think>')
  assert.equal(out.content, 'x')
  assert.equal(out.reasoning, 'y')
})

await check('MC8: stray and partial tags that never complete are plain content', () => {
  const s1 = new ThinkSplitter()
  assert.deepStrictEqual(s1.push('</think>x'), { content: '</think>x', reasoning: '' })
  const s2 = new ThinkSplitter()
  assert.deepStrictEqual(s2.push('a < b < c'), { content: 'a < b < c', reasoning: '' })
  const s3 = new ThinkSplitter()
  assert.deepStrictEqual(s3.push('x<think'), { content: 'x', reasoning: '' })
  assert.deepStrictEqual(s3.push('y'), { content: '<thinky', reasoning: '' })
  // a held partial opening tag at end of stream is content
  const s4 = new ThinkSplitter()
  assert.deepStrictEqual(s4.push('end<'), { content: 'end', reasoning: '' })
  assert.deepStrictEqual(s4.flush(), { content: '<', reasoning: '' })
})

await check('MC8: several blocks and a nested <think> inside reasoning', () => {
  const s1 = new ThinkSplitter()
  assert.deepStrictEqual(s1.push('<think>a</think>mid<think>b</think>'), { content: 'mid', reasoning: 'ab' })
  const s2 = new ThinkSplitter()
  const out = s2.push('<think>a<think>b</think>c')
  assert.equal(out.reasoning, 'a<think>b')
  assert.equal(out.content, 'c')
})

/* ================= MC9: the OpenAI adapter over the fixture ================= */

const FIXTURE = readFileSync(join(scriptDir, 'fixtures/openai-reasoning-stream.txt'), 'utf8')

// The synthetic OpenAI server (127.0.0.1, port 0) always answers the fixed
// path /v1/chat/completions (the adapter appends it to the baseUrl), so the
// scenario is selected by the request's model field:
//   fixture  the file above, written as SSE
//   alt      delta.reasoning (the alternate name) + finish_reason length
//   inline   content with <think> split across chunks
//   unclosed content with an unclosed <think>, then [DONE]
//   usage    a usage chunk WITHOUT reasoning_tokens (it must not be invented)
//   no-done  content + finish_reason, then the stream ends without [DONE]
const sse = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
const openaiServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const scenario = JSON.parse(body).model
    const sendSse = (text) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(text)
    }
    if (scenario === 'fixture') {
      sendSse(FIXTURE)
      return
    }
    if (scenario === 'alt') {
      sendSse(
        sse([
          { choices: [{ delta: { reasoning: 'alt reasoning' }, finish_reason: null }] },
          { choices: [{ delta: { content: 'done' }, finish_reason: 'length' }] },
        ]),
      )
      return
    }
    if (scenario === 'inline') {
      sendSse(
        sse([
          { choices: [{ delta: { content: '<thi' }, finish_reason: null }] },
          { choices: [{ delta: { content: 'nk>hidden</th' }, finish_reason: null }] },
          { choices: [{ delta: { content: 'ink>visible' }, finish_reason: 'stop' }] },
        ]),
      )
      return
    }
    if (scenario === 'unclosed') {
      sendSse(sse([{ choices: [{ delta: { content: '<think>never closed' }, finish_reason: 'stop' }] }]))
      return
    }
    if (scenario === 'usage') {
      sendSse(
        sse([
          { choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } },
        ]),
      )
      return
    }
    if (scenario === 'no-done') {
      // some servers signal the end here, without [DONE]: the stream just ends
      sendSse(`data: ${JSON.stringify({ choices: [{ delta: { content: 'end' }, finish_reason: 'stop' }] })}\n\n`)
      return
    }
    res.writeHead(404)
    res.end()
  })
})
await new Promise((r) => openaiServer.listen(0, '127.0.0.1', r))
const openaiBase = `http://127.0.0.1:${openaiServer.address().port}`

let rid = 0
async function streamOpenAi(scenario, providerId, extra = {}) {
  const chunks = []
  await openai.streamChat(
    openaiBase,
    { requestId: `r-${++rid}`, providerId, model: scenario, messages: MESSAGES, ...extra },
    (c) => chunks.push(c),
  )
  return chunks
}
const textOf = (chunks, field) =>
  chunks
    .filter((c) => typeof c[field] === 'string')
    .map((c) => c[field])
    .join('')

await check('MC9: the fixture stream yields reasoning, then content, reasoningTokens, finishReason', async () => {
  const chunks = await streamOpenAi('fixture', 'mc9')
  // reasoning chunks first, then content (the row's fixture shape)
  assert.equal(textOf(chunks, 'reasoning'), 'Let me think about the answer.')
  assert.equal(textOf(chunks, 'content'), 'The answer is 42.')
  // the reasoning chunks really come before the content chunks
  const firstReasoning = chunks.findIndex((c) => typeof c.reasoning === 'string')
  const firstContent = chunks.findIndex((c) => typeof c.content === 'string')
  assert.ok(firstReasoning >= 0 && firstContent > firstReasoning, 'reasoning must precede content')
  // reasoning reported, never estimated
  const rt = chunks.find((c) => typeof c.reasoningTokens === 'number')
  assert.ok(rt, 'a reasoningTokens chunk is expected: the usage carries it')
  assert.equal(rt.reasoningTokens, 40)
  // finishReason from finish_reason
  const fr = chunks.find((c) => c.finishReason)
  assert.ok(fr, 'a finishReason chunk is expected')
  assert.equal(fr.finishReason, 'stop')
  // stats from usage.completion_tokens
  const done = chunks.find((c) => c.done)
  assert.ok(done)
  assert.equal(done.stats.evalCount, 57)
  // the ": keep-alive" lines produced no chunk of their own: the chunk list is
  // exactly the expected sequence (positive control against a parser that
  // emitted the comments or dropped data lines)
  const shape = chunks.map((c) => (c.done ? 'done' : c.reasoningTokens !== undefined ? 'rt' : c.finishReason ? 'fr' : c.reasoning !== undefined ? 'r' : c.content !== undefined ? 'c' : '?'))
  assert.deepStrictEqual(shape, ['r', 'r', 'c', 'c', 'fr', 'rt', 'done'])
})

await check('MC9 (clarification (d)): the usage chunk AFTER finish_reason is not lost', async () => {
  // the fixture's usage chunk sits behind the finish_reason chunk; a parser
  // that stopped at finish_reason would miss it (the old code did break there)
  const chunks = await streamOpenAi('fixture', 'mc9b')
  assert.ok(chunks.some((c) => c.reasoningTokens === 40), 'the trailing usage chunk was lost')
  // positive control: a server whose usage carries NO reasoning_tokens yields none
  const plain = await streamOpenAi('usage', 'mc9c')
  assert.ok(!plain.some((c) => c.reasoningTokens !== undefined), 'reasoningTokens must only be reported when the server carries them')
  assert.equal(plain.find((c) => c.done).stats.evalCount, 2)
})

await check('MC9: delta.reasoning is accepted, finish_reason length maps to length', async () => {
  const chunks = await streamOpenAi('alt', 'mc9d')
  assert.equal(textOf(chunks, 'reasoning'), 'alt reasoning')
  assert.equal(chunks.find((c) => c.finishReason).finishReason, 'length')
  assert.equal(textOf(chunks, 'content'), 'done')
})

await check('MC9: inline <think> in content is split out as reasoning', async () => {
  const chunks = await streamOpenAi('inline', 'mc9e')
  assert.equal(textOf(chunks, 'reasoning'), 'hidden')
  assert.equal(textOf(chunks, 'content'), 'visible')
})

await check('MC9: an unclosed <think> at stream end stays reasoning', async () => {
  const chunks = await streamOpenAi('unclosed', 'mc9f')
  assert.equal(textOf(chunks, 'reasoning'), 'never closed')
  assert.equal(textOf(chunks, 'content'), '')
  assert.ok(chunks.some((c) => c.done), 'the done chunk still arrives')
})

await check('MC9: a server that ends without [DONE] still completes', async () => {
  const chunks = await streamOpenAi('no-done', 'mc9g')
  assert.equal(textOf(chunks, 'content'), 'end')
  const done = chunks.find((c) => c.done)
  assert.ok(done, 'the done chunk must arrive even without the sentinel')
  assert.ok(!done.error)
})

/* ================= MC10: the 400 fallback ================= */

// three synthetic servers, each with its own recorded bodies:
//   R  400 when the body carries reasoning_effort or top_k, SSE success else
//   A  400 on everything (the retry must fail too, exactly once)
//   O  SSE success on everything (records the bodies: the positive control)
const recorded = { R: [], A: [], O: [] }
const successSse = sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
const rejectingServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const parsed = JSON.parse(body)
    recorded.R.push(parsed)
    if ('reasoning_effort' in parsed || 'top_k' in parsed || (parsed.model === 'temp-only' && 'temperature' in parsed)) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unknown parameter' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(successSse)
  })
})
const always400Server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    recorded.A.push(JSON.parse(body))
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'no' } }))
  })
})
const okServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    recorded.O.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(successSse)
  })
})
await Promise.all([rejectingServer, always400Server, okServer].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))))
const rBase = `http://127.0.0.1:${rejectingServer.address().port}`
const aBase = `http://127.0.0.1:${always400Server.address().port}`
const oBase = `http://127.0.0.1:${okServer.address().port}`

async function streamAt(baseUrl, providerId, extra = {}) {
  const chunks = []
  await openai.streamChat(
    baseUrl,
    { requestId: `r-${++rid}`, providerId, model: 'm', messages: MESSAGES, ...extra },
    (c) => chunks.push(c),
  )
  return chunks
}
const hasError = (chunks) => chunks.some((c) => typeof c.error === 'string')
const gotContent = (chunks) => textOf(chunks, 'content') === 'ok'

await check('MC10: a 400 on a request carrying extras gets exactly one retry without them', async () => {
  const chunks = await streamAt(rBase, 'mc10-reject', { reasoning: 'low' })
  assert.ok(gotContent(chunks), 'the retry must succeed')
  assert.ok(!hasError(chunks))
  assert.equal(recorded.R.length, 2, 'exactly two requests: the original and one retry')
  assert.equal(recorded.R[0].reasoning_effort, 'low')
  assert.deepStrictEqual(recorded.R[0].chat_template_kwargs, { enable_thinking: true })
  assert.ok(!('reasoning_effort' in recorded.R[1]), 'the retry carries no reasoning extras')
  assert.ok(!('chat_template_kwargs' in recorded.R[1]))
})

await check('MC10: the provider is remembered, the next request goes without extras at once', async () => {
  await streamAt(rBase, 'mc10-reject', { reasoning: 'low' })
  assert.equal(recorded.R.length, 3, 'no retry this time: one request only')
  assert.ok(!('reasoning_effort' in recorded.R[2]), 'the remembered provider sends no extras even when the session asks for a level')
})

await check('MC10: sampling-only extras trigger the same fallback', async () => {
  const chunks = await streamAt(rBase, 'mc10-reject2', { sampling: { topK: 40 } })
  assert.ok(gotContent(chunks))
  assert.ok(!hasError(chunks))
  assert.equal(recorded.R.length, 5, 'two requests: original with top_k, retry without')
  assert.equal(recorded.R[3].top_k, 40)
  assert.ok(!('top_k' in recorded.R[4]))
})

await check('review-1: sampling.temperature alone is an extra too, so its 400 gets the retry', async () => {
  const before = recorded.R.length
  const chunks = []
  await openai.streamChat(
    rBase,
    { requestId: `r-${++rid}`, providerId: 'mc10-temp-only', model: 'temp-only', messages: MESSAGES, sampling: { temperature: 0.3 } },
    (c) => chunks.push(c),
  )
  assert.ok(gotContent(chunks), 'the retry without the sampling temperature must succeed')
  assert.equal(recorded.R.length - before, 2, 'the original and exactly one retry')
  assert.equal(recorded.R[before].temperature, 0.3)
  assert.ok(!('temperature' in recorded.R[before + 1]))
})

await check('MC10: when the retry also fails the error surfaces once, with no loop', async () => {
  const chunks = await streamAt(aBase, 'mc10-always', { reasoning: 'low' })
  assert.ok(hasError(chunks), 'the error of the failed retry must surface')
  assert.ok(!gotContent(chunks))
  assert.equal(recorded.A.length, 2, 'exactly one retry, then the error')
  assert.equal(recorded.A[0].reasoning_effort, 'low')
  assert.ok(!('reasoning_effort' in recorded.A[1]))
})

await check('MC10 (clarification (f)): a 400 on a request with no extras is not retried', async () => {
  const chunks = await streamAt(aBase, 'mc10-plain', {})
  assert.ok(hasError(chunks))
  assert.equal(recorded.A.length, 3, 'only one request: nothing to strip, so no retry')
})

await check('MC10 (clarification (c)+(f)): an invalid reasoning level carries no extra, so no retry', async () => {
  const chunks = await streamAt(aBase, 'mc10-bogus', { reasoning: 'bogus' })
  assert.ok(hasError(chunks))
  assert.equal(recorded.A.length, 4, 'only one request')
  assert.ok(!('reasoning_effort' in recorded.A[3]), 'the invalid level was validated away to Auto')
})

await check('MC10: a remembered provider skips the extras from the start', async () => {
  // mc10-always was poisoned above: a later request with a level goes bare at once
  const chunks = await streamAt(aBase, 'mc10-always', { reasoning: 'medium' })
  assert.ok(hasError(chunks), 'the server still 400s, but there is no retry to do')
  assert.equal(recorded.A.length, 5, 'one request only')
  assert.ok(!('reasoning_effort' in recorded.A[4]))
})

await check('MC10: positive control, a server that accepts the extras receives them', async () => {
  const chunks = await streamAt(oBase, 'mc10-ok', { reasoning: 'high', sampling: { temperature: 0.4, topP: 0.9 } })
  assert.ok(gotContent(chunks))
  assert.ok(!hasError(chunks))
  assert.equal(recorded.O.length, 1, 'one request, no fallback needed')
  assert.equal(recorded.O[0].reasoning_effort, 'high')
  assert.deepStrictEqual(recorded.O[0].chat_template_kwargs, { enable_thinking: true })
  assert.equal(recorded.O[0].temperature, 0.4)
  assert.equal(recorded.O[0].top_p, 0.9)
})

/* ================= extra: the Ollama adapter (probe cache, thinking, stream) ================= */

// a synthetic Ollama server: /api/tags, /api/ps, /api/show and /api/chat.
// The tags list is mutable so the cache-pruning check can re-probe.
let ollamaTags = [
  { name: 'thinker:7b', size: 100, details: { family: 'qwen4', parameter_size: '7B', quantization_level: 'Q4' } },
  { name: 'plain:7b', size: 200, details: { family: 'llama', parameter_size: '7B', quantization_level: 'Q4' } },
  { name: 'notink:7b', size: 300, details: { family: 'gemma', parameter_size: '7B', quantization_level: 'Q4' } },
  { name: 'big:7b', size: 400, details: { family: 'qwen4', parameter_size: '7B', quantization_level: 'Q4' } },
]
const ollamaShow = {
  'thinker:7b': { model_info: { 'qwen4.context_length': 32768 }, thinking: { values: ['low', 'medium', 'high'], default: 'high' } },
  'plain:7b': { model_info: { 'llama.context_length': 8192 } },
  'notink:7b': { thinking: { values: [false] } },
  // row 56 part 8: a model whose /api/show reports a big window
  'big:7b': { model_info: { 'qwen4.context_length': 131072 } },
}
const recordedChat = []
const ollamaServer = http.createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ models: ollamaTags }))
    return
  }
  if (path === '/api/ps') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ models: [] }))
    return
  }
  if (path === '/api/show') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const { name } = JSON.parse(body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(ollamaShow[name] ?? {}))
    })
    return
  }
  if (path === '/api/chat') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const parsedChat = JSON.parse(body)
      recordedChat.push(parsedChat)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (parsedChat.model === 'tail:7b') {
        // review-1: the answer ends with a character the splitter holds back
        // (a possible '<think>' prefix), then the done line
        res.end(
          [
            JSON.stringify({ message: { role: 'assistant', content: 'a <' }, done: false }),
            JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 2, eval_duration: 1000 }),
            '',
          ].join('\n'),
        )
        return
      }
      res.end(
        [
          JSON.stringify({ message: { role: 'assistant', thinking: 'hmm' }, done: false }),
          JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: false }),
          JSON.stringify({ done: true, done_reason: 'length', eval_count: 5, eval_duration: 1000000000 }),
          '',
        ].join('\n'),
      )
    })
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r))
const ollamaBase = `http://127.0.0.1:${ollamaServer.address().port}`

async function streamOllama(providerId, model, extra = {}) {
  const chunks = []
  await ollama.streamChat(
    ollamaBase,
    { requestId: `r-${++rid}`, providerId, model, messages: MESSAGES, ...extra },
    (c) => chunks.push(c),
  )
  return chunks
}
const lastChatBody = () => recordedChat[recordedChat.length - 1]

await check('extra: listModels reads thinking from /api/show into ModelMeta (clarification (b))', async () => {
  const metas = await ollama.listModels(ollamaBase, 'mc11')
  const byName = Object.fromEntries(metas.map((m) => [m.name, m]))
  assert.deepStrictEqual(byName['thinker:7b'].thinking, { values: ['low', 'medium', 'high'], default: 'high' })
  assert.equal(byName['thinker:7b'].contextLength, 32768)
  assert.equal(byName['plain:7b'].thinking, undefined, 'a model without thinking metadata gets none')
  assert.deepStrictEqual(byName['notink:7b'].thinking, { values: [false] })
  // positive control: the probe really ran (three /api/show calls recorded by the server)
  assert.ok(metas.length >= 3)
})

await check('extra: streamChat reads the cache filled by listModels (think mapping)', async () => {
  await ollama.listModels(ollamaBase, 'mc11')
  await streamOllama('mc11', 'thinker:7b', { reasoning: 'medium' })
  assert.equal(lastChatBody().think, 'medium', 'the cached values contain medium, so the level string is sent')
  await streamOllama('mc11', 'thinker:7b', { reasoning: 'low' })
  assert.equal(lastChatBody().think, 'low')
  await streamOllama('mc11', 'thinker:7b', { reasoning: 'off' })
  assert.equal(lastChatBody().think, false)
  await streamOllama('mc11', 'thinker:7b')
  assert.ok(!('think' in lastChatBody()), 'Auto sends nothing')
})

await check('extra (clarification (a) end to end): values [false] never gets think', async () => {
  await ollama.listModels(ollamaBase, 'mc11')
  await streamOllama('mc11', 'notink:7b', { reasoning: 'high' })
  assert.ok(!('think' in lastChatBody()))
  await streamOllama('mc11', 'notink:7b', { reasoning: 'off' })
  assert.ok(!('think' in lastChatBody()))
})

await check('extra (clarification (b)): a model never probed maps off=false, a level=true', async () => {
  await streamOllama('mc11', 'ghost:7b', { reasoning: 'high' })
  assert.equal(lastChatBody().think, true, 'no metadata: a level sends true')
  await streamOllama('mc11', 'ghost:7b', { reasoning: 'off' })
  assert.equal(lastChatBody().think, false)
})

await check('extra: message.thinking streams as reasoning, done_reason length as finishReason', async () => {
  const chunks = await streamOllama('mc11', 'thinker:7b', { reasoning: 'low' })
  assert.equal(textOf(chunks, 'reasoning'), 'hmm')
  assert.equal(textOf(chunks, 'content'), 'hi')
  const done = chunks.find((c) => c.done)
  assert.ok(done)
  assert.equal(done.finishReason, 'length')
  assert.equal(done.stats.evalCount, 5)
})

await check('review-1: a held tail reaches the consumer BEFORE the done chunk (no chunk after done)', async () => {
  const chunks = await streamOllama('mc11', 'tail:7b')
  const doneAt = chunks.findIndex((c) => c.done)
  assert.ok(doneAt >= 0, 'a done chunk is sent')
  assert.equal(doneAt, chunks.length - 1, 'done is the last chunk')
  // what a consumer that stops at done (renderer, agent loop) actually keeps
  const seen = textOf(chunks.slice(0, doneAt + 1), 'content')
  assert.equal(seen, 'a <', 'the trailing < is part of the answer')
})

await check('extra: the single-options fix holds end to end (num_predict + temperature + sampling)', async () => {
  await streamOllama('mc11', 'plain:7b', { maxTokens: 100, temperature: 0.7, sampling: { topK: 40 }, contextWindow: 4096 })
  assert.deepStrictEqual(lastChatBody().options, { num_predict: 100, temperature: 0.7, top_k: 40, num_ctx: 4096 })
})

/* ================= row 56 part 8: the Ollama num_ctx and the loop budget ================= */

const { ollamaContextWindow, budgetContextWindow, effectiveModelContext, OLLAMA_AUTO_CONTEXT_CAP } = mc
const { contextBudget } = await import('../src/main/domains/agent-runtime/internal/context.ts')

/** the loop's budget window for an Ollama model, the way loop.ts computes it */
function loopWindow(meta, override) {
  return contextBudget(budgetContextWindow(override, meta.contextLength, meta.contextMax), 0, 0).windowTokens
}

await check('row 56 part 8: the shared rule (auto cap, unknown, override capped at the max)', () => {
  assert.equal(OLLAMA_AUTO_CONTEXT_CAP, 32768)
  assert.deepStrictEqual(ollamaContextWindow(undefined, 131072), { numCtx: 32768, source: 'auto' })
  assert.deepStrictEqual(ollamaContextWindow(undefined, 8192), { numCtx: 8192, source: 'auto' })
  assert.deepStrictEqual(ollamaContextWindow(65536, 131072), { numCtx: 65536, source: 'set' })
  assert.deepStrictEqual(ollamaContextWindow(65536, 32768), { numCtx: 32768, source: 'set' }, 'an override is capped at the model max')
  assert.deepStrictEqual(ollamaContextWindow(65536, undefined), { numCtx: 65536, source: 'set' })
  assert.deepStrictEqual(ollamaContextWindow(undefined, undefined), { numCtx: 8192, source: 'auto' })
  assert.deepStrictEqual(ollamaContextWindow(100, 131072), { numCtx: 32768, source: 'auto' }, 'an invalid override is ignored')
  // OpenAI-compatible servers unchanged: no contextMax, override ?? probed
  assert.equal(budgetContextWindow(undefined, 262144, undefined), 262144)
  assert.equal(budgetContextWindow(4096, 262144, undefined), 4096)
  assert.equal(budgetContextWindow(undefined, undefined, undefined), undefined)
})

await check('row 56 part 8: /api/show 131072, no override -> num_ctx 32768 and budget 32768', async () => {
  const metas = await ollama.listModels(ollamaBase, 'mc56')
  const big = metas.find((m) => m.name === 'big:7b')
  assert.ok(big, 'positive control: the probe listed big:7b')
  assert.equal(big.contextMax, 131072)
  assert.equal(big.contextLength, 32768)
  assert.equal(big.contextSource, 'server')
  await streamOllama('mc56', 'big:7b')
  assert.equal(lastChatBody().options.num_ctx, 32768)
  assert.equal(loopWindow(big, undefined), 32768)
  assert.deepStrictEqual(effectiveModelContext(true, undefined, big.contextLength, big.contextMax), { tokens: 32768, source: 'auto' })
})

await check('row 56 part 8: /api/show 8192 -> num_ctx 8192 and budget 8192', async () => {
  const metas = await ollama.listModels(ollamaBase, 'mc56')
  const plain = metas.find((m) => m.name === 'plain:7b')
  assert.equal(plain.contextLength, 8192)
  await streamOllama('mc56', 'plain:7b')
  assert.equal(lastChatBody().options.num_ctx, 8192)
  assert.equal(loopWindow(plain, undefined), 8192)
})

await check('row 56 part 8: override 65536 -> num_ctx 65536 and budget 65536', async () => {
  const metas = await ollama.listModels(ollamaBase, 'mc56')
  const big = metas.find((m) => m.name === 'big:7b')
  await streamOllama('mc56', 'big:7b', { contextWindow: 65536 })
  assert.equal(lastChatBody().options.num_ctx, 65536)
  assert.equal(loopWindow(big, 65536), 65536)
  assert.deepStrictEqual(effectiveModelContext(true, 65536, big.contextLength, big.contextMax), { tokens: 65536, source: 'set' })
  // the override is capped at the model's own maximum (8192 here)
  const plain = metas.find((m) => m.name === 'plain:7b')
  await streamOllama('mc56', 'plain:7b', { contextWindow: 65536 })
  assert.equal(lastChatBody().options.num_ctx, 8192)
  assert.equal(loopWindow(plain, 65536), 8192)
})

await check('row 56 part 8: a model never listed still gets num_ctx (streamChat asks /api/show once)', async () => {
  await streamOllama('mc56-fresh', 'big:7b')
  assert.equal(lastChatBody().options.num_ctx, 32768)
  // a model /api/show knows nothing about: the 8192 the budget falls back to
  await streamOllama('mc56-fresh', 'ghost:7b')
  assert.equal(lastChatBody().options.num_ctx, 8192)
  assert.equal(contextBudget(budgetContextWindow(undefined, undefined, undefined), 0, 0).windowTokens, 8192)
})

await check('row 56 part 8: the Connections label of a non-Ollama model is unchanged in meaning', () => {
  assert.deepStrictEqual(effectiveModelContext(false, undefined, 262144, undefined), { tokens: 262144, source: 'auto' })
  assert.deepStrictEqual(effectiveModelContext(false, 65536, 262144, undefined), { tokens: 65536, source: 'set' })
  assert.equal(effectiveModelContext(false, undefined, undefined, undefined), undefined)
})

await check('extra: re-probing prunes the cache of removed models', async () => {
  // thinker:7b disappears from the tags; its cached thinking must not survive
  ollamaTags = [{ name: 'plain:7b', size: 200, details: {} }]
  await ollama.listModels(ollamaBase, 'mc11')
  await streamOllama('mc11', 'thinker:7b', { reasoning: 'low' })
  assert.equal(lastChatBody().think, true, 'cache pruned: no metadata anymore, a level sends true')
  ollamaTags = [
    { name: 'thinker:7b', size: 100, details: { family: 'qwen4', parameter_size: '7B', quantization_level: 'Q4' } },
    { name: 'plain:7b', size: 200, details: { family: 'llama', parameter_size: '7B', quantization_level: 'Q4' } },
    { name: 'notink:7b', size: 300, details: { family: 'gemma', parameter_size: '7B', quantization_level: 'Q4' } },
  ]
})

/* ================= extra: Settings.modelConfigs (row 13, plan §1.1) ================= */

await check('extra: Settings.modelConfigs defaults to [] and normalizes granularly', () => {
  assert.deepStrictEqual(DEFAULT_SETTINGS.modelConfigs, [])
  assert.deepStrictEqual(defaultsCopy().modelConfigs, [])
  // a v2 file without the field falls on []
  assert.deepStrictEqual(normalizeSettings({ endpoints: [] }).modelConfigs, [])
  // garbage falls on []
  assert.deepStrictEqual(normalizeSettings({ modelConfigs: 'nope' }).modelConfigs, [])
  assert.deepStrictEqual(normalizeSettings({ modelConfigs: [null, 'x', {}] }).modelConfigs, [])
  // a valid list survives, with the per-entry normalization applied
  const settings = normalizeSettings({
    modelConfigs: [{ key: 'p::m', reasoning: 'bogus', sampling: { temperature: 9 } }, { key: 'p::m2', contextWindow: 4096 }],
  })
  assert.deepStrictEqual(settings.modelConfigs, [{ key: 'p::m' }, { key: 'p::m2', contextWindow: 4096 }])
  // round-trip stability
  const once = normalizeSettings(settings)
  assert.deepStrictEqual(normalizeSettings(once).modelConfigs, once.modelConfigs)
})

openaiServer.close()
rejectingServer.close()
always400Server.close()
okServer.close()
ollamaServer.close()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('MODEL_CONFIG_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_MODEL_CONFIG_TESTS_PASSED')
process.exit(0)