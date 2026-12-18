#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 51 (provider presets): the contract tests of the four cloud presets.
 *
 * Everything runs against scripts/fake-cloud.mjs IN PROCESS on ephemeral
 * loopback ports: no real network, no request to api.openai.com,
 * api.anthropic.com, api.deepseek.com or openrouter.ai, no real key - only
 * the made-up marker keys of the fake. The .ts modules load through the
 * Node 24 type-stripping + hook pattern of test-provider-auth.mjs (electron
 * mapped onto a stub whose userData is a temp dir, for the store import of
 * detect.ts).
 *
 * Covered, by row part:
 *  (1) the contract: ProviderKind 'anthropic', ProviderInfo.preset,
 *      normalizeEndpoint/normalizeSettings rules (anthropic kept, preset
 *      kept, unknown preset dropped, no /v1 strip for preset roots),
 *  (1a) preset paths built from the documented root, never through the
 *      openaiProvider /v1/ append (the recorded URLs have no /v1/v1),
 *  (1b) detect.ts: the three probes branch on the preset (models endpoint
 *      only, OpenRouter Test on /key, telemetry panel without a request),
 *  (2) the OpenAI adapter: body per reasoning level, temperature/top_p only
 *      when off, the empty-choices usage chunk, the hidden-reasoning note,
 *      the row 13 (f) 400 fallback, the pre-list + filtered /models,
 *  (3) the Anthropic adapter: headers, /v1/messages body, system join,
 *      thinking mapping from capabilities.thinking.types, sampling never
 *      sent, the SSE events (ping/thinking/signature/error, cumulative
 *      output_tokens), the paging of GET /v1/models,
 *  (4) the DeepSeek adapter: body per level, reasoning_content stream,
 *      keep-alive comments, capacity wording, pre-list + /models fields,
 *  (5) the OpenRouter adapter: Bearer + X-OpenRouter-Title (no HTTP-Referer),
 *      the supported_parameters gating, reasoning_details, the mid-stream
 *      error event, the public cached /models with pricing per 1M,
 *  (6) the error mapper: the plain words of every status the row names,
 *  (7) the token accounting: evalCount/promptTokens/reasoningTokens per
 *      provider,
 *  (9) the key never leaves the wire header: no captured console output, no
 *      chunk, no recorded URL or body carries it.
 *
 * Usage: node scripts/test-provider-presets.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// temp userData for the electron stub (detect -> store -> app.getPath)
const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r51-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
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

const { normalizeSettings } = await import('../src/shared/settings.ts')
const {
  PROVIDER_PRESETS, isProviderPreset, presetSpec, parsePresetUrlMap, presetBaseUrl,
  OPENAI_PRELISTED_MODELS, DEEPSEEK_PRELISTED_MODELS, OPENAI_HIDDEN_REASONING_NOTE,
  ANTHROPIC_SAMPLING_NOTE, ANTHROPIC_ALWAYS_THINKS_NOTE,
} = await import('../src/shared/providerPresets.ts')
const { mapProviderError } = await import('../src/main/domains/providers/internal/providerErrors.ts')
const anthropicMod = await import('../src/main/domains/providers/internal/anthropicProvider.ts')
const presetMod = await import('../src/main/domains/providers/internal/presetProvider.ts')
const { streamFor } = await import('../src/main/domains/providers/internal/streamFor.ts')
const detect = await import('../src/main/domains/providers/internal/detect.ts')
const { startFakeCloud, MARKER_KEYS } = await import('./fake-cloud.mjs')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
    passed++
  } catch (e) {
    console.log(`FAIL ${name} :: ${e instanceof Error ? e.message : String(e)}`)
    failed++
  }
}

// the four fakes, in process, on ephemeral loopback ports
const fakes = {
  openai: await startFakeCloud('openai'),
  anthropic: await startFakeCloud('anthropic'),
  deepseek: await startFakeCloud('deepseek'),
  openrouter: await startFakeCloud('openrouter'),
}
process.on('exit', () => {
  for (const f of Object.values(fakes)) { try { void f.close() } catch { /* n/a */ } }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})

// the redirect env: PURR_TEST_PRESET_URLS moves the documented roots onto the
// fakes, honoured only with PURR_TEST_HIDDEN=1 (row 51 part 10)
const PRESET_URLS = Object.entries(fakes).map(([p, f]) => `${p}=${f.baseUrl}`).join(',')
process.env.PURR_TEST_HIDDEN = '1'
// no default-port probing either: the suite never touches 11434/1234/8080,
// not even a server the owner happens to run (standing rule)
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
process.env.PURR_TEST_PRESET_URLS = PRESET_URLS

// review 1: no request of this suite may leave the machine - every fetch is
// refused unless it goes to a loopback fake, so a missing redirect fails the
// check instead of sending a (fake) key to a real provider
const realFetch = globalThis.fetch
const offLoopback = []
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    offLoopback.push(url.href)
    return Promise.reject(new TypeError(`test guard: ${url.host} is not a loopback fake`))
  }
  return realFetch(input, init)
}

const GOOD_KEY = 'purr-test-good-key'
const req = (over = {}) => ({
  requestId: 'req-r51-' + Math.random().toString(36).slice(2),
  providerId: 'manual:r51',
  model: 'gpt-6-astra',
  messages: [{ role: 'user', content: 'hello' }],
  ...over,
})
const prov = (preset, kind, over = {}) => ({
  id: 'manual:r51',
  kind,
  baseUrl: PROVIDER_PRESETS[preset].root,
  label: preset,
  detected: 'manual',
  online: true,
  apiKey: GOOD_KEY,
  preset,
  ...over,
})
async function runChat(fn, r) {
  const chunks = []
  await fn(r, (c) => chunks.push(c))
  return chunks
}
const text = (chunks) => chunks.map((c) => c.content ?? '').join('')
const reasoning = (chunks) => chunks.map((c) => c.reasoning ?? '').join('')
const statsOf = (chunks) => chunks.find((c) => c.stats)?.stats
const errorOf = (chunks) => chunks.find((c) => c.error)?.error
const lastRequest = async (preset) => (await fetch(`${fakes[preset].baseUrl}/last-request`)).json()
const recorded = (preset) => fakes[preset].requests

/* ---------------- (1) the contract ---------------- */

await check('(1) ProviderKind gains anthropic; preset absent = today', () => {
  assert.equal(isProviderPreset('openai'), true)
  assert.equal(isProviderPreset('anthropic'), true)
  assert.equal(isProviderPreset('nope'), false)
  assert.equal(PROVIDER_PRESETS.anthropic.label, 'Claude')
  assert.equal(PROVIDER_PRESETS.anthropic.kind, 'anthropic')
})

await check('(1) normalizeSettings keeps anthropic and the preset, drops unknown ones', () => {
  const s = normalizeSettings({
    version: 3,
    endpoints: [
      { id: 'manual:1', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', label: 'Claude', detected: 'manual', online: false, apiKey: 'k', preset: 'anthropic' },
      { id: 'manual:2', kind: 'openai', baseUrl: 'http://x', label: 'x', detected: 'manual', online: false, preset: 'not-a-preset' },
      { id: 'manual:3', kind: 'openai', baseUrl: 'https://api.anthropic.com', label: 'x', detected: 'manual', online: false, preset: 'anthropic' },
    ],
  })
  const byId = Object.fromEntries(s.endpoints.map((e) => [e.id, e]))
  assert.equal(byId['manual:1'].kind, 'anthropic')
  assert.equal(byId['manual:1'].preset, 'anthropic')
  assert.equal(byId['manual:2'].preset, undefined)
  // a preset endpoint of the wrong kind is corrected to the preset's kind
  assert.equal(byId['manual:3'].kind, 'anthropic')
})

await check('(1) normalizeSettings: no /v1 strip for preset roots, strip for the rest (row 49)', () => {
  const s = normalizeSettings({
    version: 3,
    endpoints: [
      { id: 'manual:4', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI', detected: 'manual', online: false, preset: 'openai' },
      { id: 'manual:5', kind: 'openai', baseUrl: 'http://localhost:1234/v1', label: 'x', detected: 'manual', online: false },
    ],
  })
  const byId = Object.fromEntries(s.endpoints.map((e) => [e.id, e]))
  // the OpenAI preset root ENDS in /v1 and must survive untouched
  assert.equal(byId['manual:4'].baseUrl, 'https://api.openai.com/v1')
  // a non-preset openai endpoint still gets the row 49 trailing-/v1 strip
  assert.equal(byId['manual:5'].baseUrl, 'http://localhost:1234')
})

await check('(10) presetBaseUrl: the redirect env works only with PURR_TEST_HIDDEN=1', () => {
  const env = { PURR_TEST_HIDDEN: '1', PURR_TEST_PRESET_URLS: PRESET_URLS }
  assert.equal(presetBaseUrl('anthropic', 'https://api.anthropic.com', env), fakes.anthropic.baseUrl)
  assert.equal(presetBaseUrl('openai', PROVIDER_PRESETS.openai.root, env), fakes.openai.baseUrl)
  // without the hidden flag the env is ignored: production keeps the root
  assert.equal(presetBaseUrl('anthropic', 'https://api.anthropic.com', { PURR_TEST_PRESET_URLS: PRESET_URLS }), 'https://api.anthropic.com')
  // an unknown preset in the map does not redirect a known one
  assert.equal(presetBaseUrl('deepseek', 'https://api.deepseek.com', { PURR_TEST_HIDDEN: '1', PURR_TEST_PRESET_URLS: 'openai=http://x' }), 'https://api.deepseek.com')
  assert.equal(parsePresetUrlMap('openai=http://127.0.0.1:9,anthropic=https://x.example').get('anthropic'), 'https://x.example')
  // an unknown preset key is dropped
  assert.equal(parsePresetUrlMap('nope=http://127.0.0.1:9').get('nope'), undefined)
})

/* ---------------- (6) the error mapper ---------------- */

await check('(6) mapProviderError: status first, then type/code, plain words', () => {
  const m = (over) => mapProviderError({ status: 200, ...over })
  assert.equal(m({ status: 401, errorType: 'authentication_error' }), 'Key rejected')
  assert.equal(m({ status: 403 }), 'This key is not allowed to use this model')
  assert.equal(m({ status: 402, errorType: 'billing_error' }), 'No credit left on this account')
  assert.equal(m({ status: 429, errorCode: 'insufficient_quota' }), 'No credit left on this account')
  assert.equal(m({ status: 404, errorCode: 'model_not_found', model: 'gpt-x' }), 'Model not found: gpt-x')
  assert.equal(m({ status: 408, timedOut: true }), 'The provider timed out')
  assert.equal(m({ status: 429, retryAfterSec: 30 }), 'Rate limited, try again in 30 s')
  assert.equal(m({ status: 429 }), 'Rate limited, try again')
  assert.equal(m({ status: 400, message: 'temperature not supported' }), 'Request rejected: temperature not supported')
  assert.equal(m({ status: 500, providerName: 'OpenAI' }), 'OpenAI is unavailable or overloaded, try again')
  assert.equal(m({ status: 503 }), 'The provider is unavailable or overloaded, try again')
  assert.equal(m({ status: 529, errorType: 'overloaded_error' }), 'The provider is unavailable or overloaded, try again')
  // a numeric mid-stream code is read as a status
  assert.equal(m({ status: null, errorCode: 500 }), 'The provider is unavailable or overloaded, try again')
})

/* ---------------- (2) the OpenAI adapter ---------------- */

await check('(2) OpenAI body: base fields + reasoning_effort per level, Auto omits', async () => {
  const p = prov('openai', 'openai')
  const base = presetMod.buildOpenAiPresetBody(req(), [{ role: 'user', content: 'hello' }], { extras: true })
  assert.equal(base.model, 'gpt-6-astra')
  assert.equal(base.stream, true)
  assert.deepEqual(base.stream_options, { include_usage: true })
  assert.equal(base.max_completion_tokens, undefined)
  assert.equal(base.reasoning_effort, undefined)
  assert.equal(base.temperature, undefined)
  const withMax = presetMod.buildOpenAiPresetBody(req({ maxTokens: 512 }), [], { extras: true })
  assert.equal(withMax.max_completion_tokens, 512)
  for (const [level, expected] of [['off', 'none'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']]) {
    const b = presetMod.buildOpenAiPresetBody(req({ reasoning: level }), [], { extras: true })
    assert.equal(b.reasoning_effort, expected, `reasoning ${level}`)
  }
  // Auto (undefined) omits the field entirely
  const auto = presetMod.buildOpenAiPresetBody(req({ reasoning: undefined }), [], { extras: true })
  assert.equal('reasoning_effort' in auto, false)
})

await check('(2) OpenAI body: temperature/top_p ONLY when reasoning is off', () => {
  const withSampling = { temperature: 0.7, topP: 0.9 }
  const off = presetMod.buildOpenAiPresetBody(req({ reasoning: 'off', sampling: withSampling }), [], { extras: true })
  assert.equal(off.temperature, 0.7)
  assert.equal(off.top_p, 0.9)
  for (const level of ['low', 'medium', 'high', undefined]) {
    const b = presetMod.buildOpenAiPresetBody(req({ reasoning: level, sampling: withSampling }), [], { extras: true })
    assert.equal(b.temperature, undefined, `temperature at ${level}`)
    assert.equal(b.top_p, undefined, `top_p at ${level}`)
  }
  // never top_k or the other sampling fields
  const b = presetMod.buildOpenAiPresetBody(req({ reasoning: 'off', sampling: { topK: 5, seed: 2 } }), [], { extras: true })
  assert.equal(b.top_k, undefined)
  assert.equal(b.seed, undefined)
})

await check('(2) OpenAI stream: empty-choices usage chunk, hidden-reasoning note, stats', async () => {
  const p = prov('openai', 'openai')
  const chunks = await runChat((r, send) => presetMod.streamPresetChat('openai', p, r, send), req())
  assert.equal(text(chunks), 'Hello there')
  // no reasoning text is ever streamed; the note arrives as a reasoning chunk
  const notes = chunks.filter((c) => c.reasoning === OPENAI_HIDDEN_REASONING_NOTE)
  assert.equal(notes.length, 1)
  assert.equal(OPENAI_HIDDEN_REASONING_NOTE, 'thinking hidden by the provider')
  const st = statsOf(chunks)
  assert.ok(st, 'stats chunk')
  assert.equal(st.promptTokens, 11)
  assert.equal(st.evalCount, 7)
  assert.equal(st.reasoningTokens, 5)
  // the recorded request: Bearer + the documented path, never /v1/v1 (1a)
  const last = await lastRequest('openai')
  assert.equal(last.url, '/chat/completions')
  assert.equal(last.headers.authorization, `Bearer ${GOOD_KEY}`)
  assert.equal(last.headers['content-type'], 'application/json')
})

await check('(2) OpenAI 400 with extras falls back once without them (row 13 (f))', async () => {
  const p = prov('openai', 'openai')
  const chunks = await runChat(
    (r, send) => presetMod.streamPresetChat('openai', p, r, send),
    req({ messages: [{ role: 'user', content: '[[REJECT_EXTRAS]] hi' }], reasoning: 'medium' }),
  )
  assert.equal(errorOf(chunks), undefined, 'the retry succeeds')
  assert.equal(text(chunks), 'Hello there')
  const posts = recorded('openai').filter((r) => r.method === 'POST' && (r.rawBody ?? '').includes('[[REJECT_EXTRAS]]'))
  assert.equal(posts.length, 2, 'one 400 + one retry')
  assert.ok('reasoning_effort' in posts[0].body, 'the first attempt carried the extra')
  assert.equal('reasoning_effort' in posts[1].body, false, 'the retry dropped it')
})

await check('(2) OpenAI models: pre-list first, embedding/image/audio dropped, contextSource preset', async () => {
  const metas = await presetMod.listPresetModels('openai', PROVIDER_PRESETS.openai.root, 'manual:r51', GOOD_KEY)
  const ids = metas.map((m) => m.name)
  // the pre-listed models come first, with their known context windows
  for (const pre of OPENAI_PRELISTED_MODELS) {
    assert.ok(ids.includes(pre.id), `pre-listed ${pre.id}`)
  }
  assert.equal(metas[0].name, OPENAI_PRELISTED_MODELS[0].id)
  const terra = metas.find((m) => m.name === OPENAI_PRELISTED_MODELS[0].id)
  assert.equal(terra.contextLength, 1050000)
  assert.equal(terra.contextSource, 'preset')
  // the /models ids that are not chat models are dropped
  assert.ok(!ids.some((id) => /embedding|moderation|image|audio/i.test(id)), ids.join(','))
  assert.ok(ids.includes('gpt-6-astra') && ids.includes('gpt-4.9-turbo'))
  // a /models entry without a known window carries no contextLength
  const astra = metas.find((m) => m.name === 'gpt-6-astra' && m.contextSource !== 'preset')
  assert.ok(astra === undefined || astra.contextLength === undefined)
})

/* ---------------- (3) the Anthropic adapter ---------------- */

await check('(3) Anthropic pure builders: budget, thinking fields, max_tokens, messages', () => {
  assert.equal(anthropicMod.anthropicBudgetTokens('low', 64000), 2048)
  assert.equal(anthropicMod.anthropicBudgetTokens('high', 64000), 16384)
  // a max_tokens below the 1024 floor gives what is left below it
  assert.ok(anthropicMod.anthropicBudgetTokens('high', 3000) < 3000)
  assert.equal(anthropicMod.anthropicBudgetTokens('high', 1024), 1023)
  // adaptive model: adaptive + effort; off: disabled when the types allow it
  const adaptive = anthropicMod.anthropicThinkingFields('medium', ['adaptive', 'disabled'], 64000)
  assert.deepEqual(adaptive.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(adaptive.output_config, { effort: 'medium' })
  const adaptiveOff = anthropicMod.anthropicThinkingFields('off', ['adaptive', 'disabled'], 64000)
  assert.deepEqual(adaptiveOff.thinking, { type: 'disabled' })
  assert.equal(adaptiveOff.output_config, undefined)
  // enabled-only model: a level -> enabled with the budget; off -> nothing
  // (an enabled-only model does not think without the field - review 1 R4)
  const enabledHigh = anthropicMod.anthropicThinkingFields('high', ['enabled'], 64000)
  assert.equal(enabledHigh.thinking.type, 'enabled')
  assert.equal(enabledHigh.thinking.budget_tokens, 16384)
  const enabledOnly = anthropicMod.anthropicThinkingFields('off', ['enabled'], 64000)
  assert.equal(enabledOnly.thinking, undefined)
  assert.equal(enabledOnly.alwaysThinks, undefined)
  // a model that only always thinks (adaptive, no disabled/between_tools):
  // off -> the lowest effort and the picker's note
  const always = anthropicMod.anthropicThinkingFields('off', ['adaptive'], 64000)
  assert.deepEqual(always.output_config, { effort: 'low' })
  assert.equal(always.alwaysThinks, true)
  // a model with no supported thinking type gets nothing for any level
  assert.deepEqual(anthropicMod.anthropicThinkingFields('high', [], 64000), {})
  // the documented capability tree: {supported: bool} leaves (review 1 R1)
  assert.deepEqual(
    anthropicMod.supportedThinkingTypes({ enabled: { supported: false }, adaptive: { supported: true }, disabled: { supported: true } }),
    ['adaptive', 'disabled'],
  )
  // enabled-only model with between_tools: off -> between_tools (the shape
  // offers it); without it the budget path above applies
  const between = anthropicMod.anthropicThinkingFields('off', ['enabled', 'between_tools'], 64000)
  assert.equal(between.thinking.type, 'between_tools')
  // Auto/unknown omits both fields
  const auto = anthropicMod.anthropicThinkingFields(undefined, ['adaptive', 'disabled'], 64000)
  assert.equal(auto.thinking, undefined)
  assert.equal(auto.output_config, undefined)
  // max_tokens: the request wins, else min(model max_tokens, 64000)
  assert.equal(anthropicMod.anthropicMaxTokens(req({ maxTokens: 1000 }), { maxTokens: 64000 }), 1000)
  assert.equal(anthropicMod.anthropicMaxTokens(req(), { maxTokens: 64000 }), 64000)
  assert.equal(anthropicMod.anthropicMaxTokens(req(), { maxTokens: 16000 }), 16000)
  // messages: system joined, user/assistant only, first must be user
  const msgs = anthropicMod.buildAnthropicMessages([
    { role: 'system', content: 'be brief' },
    { role: 'system', content: 'and kind' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'again' },
  ], undefined)
  assert.equal(msgs.system, 'be brief\n\nand kind')
  assert.deepEqual(msgs.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  // images ride the last user turn as base64 blocks
  const withImg = anthropicMod.buildAnthropicMessages(
    [{ role: 'user', content: 'look' }],
    ['iVBORw0KGgo='],
  )
  const blocks = withImg.messages[0].content
  assert.ok(Array.isArray(blocks))
  assert.deepEqual(blocks[1].source, { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' })
  // a JPEG attachment declares image/jpeg (the API checks the bytes - review 1 R2)
  const jpeg = anthropicMod.buildAnthropicMessages([{ role: 'user', content: 'look' }], ['/9j/4AAQSkZJRgABAQ=='])
  assert.equal(jpeg.messages[0].content[1].source.media_type, 'image/jpeg')
  const webp = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1').toString('base64')
  const w = anthropicMod.buildAnthropicMessages([{ role: 'user', content: 'look' }], [webp])
  assert.equal(w.messages[0].content[1].source.media_type, 'image/webp')
})

await check('(3) Anthropic listModels: paging, display_name, thinking types, caps', async () => {
  const metas = await anthropicMod.listModels('https://api.anthropic.com', 'manual:r51', GOOD_KEY)
  const ids = metas.map((m) => m.name)
  assert.deepEqual(ids, ['claude-opus-5.5', 'claude-always-4', 'claude-haiku-x'], 'has_more/last_id paging')
  const opus = metas[0]
  assert.equal(opus.displayName, 'Claude Opus 5.5')
  assert.equal(opus.contextLength, 1000000)
  assert.equal(opus.contextSource, 'server')
  assert.deepEqual(opus.thinking?.values, ['adaptive', 'disabled'])
  assert.ok(opus.vision)
  const haiku = metas[2]
  assert.deepEqual(haiku.thinking?.values, ['adaptive', 'enabled', 'disabled', 'between_tools'])
  // the request carried the documented headers and the paging query
  const got = recorded('anthropic').find((r) => r.url.startsWith('/v1/models'))
  assert.equal(got.headers['x-api-key'], GOOD_KEY)
  assert.equal(got.headers['anthropic-version'], '2026-10-21')
  assert.ok(got.url.includes('limit=1000'))
})

await check('(3) Anthropic stream: headers, body, thinking per level, SSE events', async () => {
  const r0 = req({ model: 'claude-opus-5.5', reasoning: 'medium', sampling: { temperature: 0.7, top_p: 0.9 } })
  const chunks = await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r0)
  assert.equal(text(chunks), 'Hello')
  assert.equal(reasoning(chunks), 'let me weigh this', 'thinking_delta')
  assert.equal(chunks.find((c) => c.finishReason)?.finishReason, 'stop', 'end_turn maps to stop')
  const st = statsOf(chunks)
  // message_start sums the three input fields: 10 + 2 + 3
  assert.equal(st.promptTokens, 15)
  // the cumulative output_tokens: the LAST message_delta wins (20, not 12)
  assert.equal(st.evalCount, 20)
  const got = recorded('anthropic').filter((r) => r.method === 'POST').at(-1)
  assert.equal(got.url, '/v1/messages')
  assert.equal(got.headers['x-api-key'], GOOD_KEY)
  assert.equal(got.headers['anthropic-version'], '2026-10-21')
  assert.equal(got.headers['content-type'], 'application/json')
  const body = got.body
  assert.equal(body.model, 'claude-opus-5.5')
  assert.equal(body.max_tokens, 64000, 'min(model max_tokens, 64000)')
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(body.output_config, { effort: 'medium' })
  // sampling is NEVER sent to Claude (the row's note)
  assert.equal(body.temperature, undefined)
  assert.equal(body.top_p, undefined)
  assert.equal(body.top_k, undefined)
  // an enabled-only model: high -> enabled with the budget, off -> no field
  const r1 = req({ model: 'claude-always-4', reasoning: 'high' })
  await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r1)
  const b1 = recorded('anthropic').filter((r) => r.method === 'POST').at(-1).body
  assert.equal(b1.thinking.type, 'enabled')
  assert.equal(b1.thinking.budget_tokens, 16384)
  const r1off = req({ model: 'claude-always-4', reasoning: 'off' })
  await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r1off)
  const b1off = recorded('anthropic').filter((r) => r.method === 'POST').at(-1).body
  assert.equal(b1off.thinking, undefined)
  // the real capability tree reaches the body: an adaptive model's 'off' is
  // {type:'disabled'} when the tree says disabled is supported
  const r3 = req({ model: 'claude-opus-5.5', reasoning: 'off' })
  await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r3)
  const b3 = recorded('anthropic').filter((r) => r.method === 'POST').at(-1).body
  assert.deepEqual(b3.thinking, { type: 'disabled' })
  // Auto on an adaptive model omits both fields
  const r2 = req({ model: 'claude-opus-5.5' })
  await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r2)
  const b2 = recorded('anthropic').filter((r) => r.method === 'POST').at(-1).body
  assert.equal(b2.thinking, undefined)
  assert.equal(b2.output_config, undefined)
})

await check('(3) Anthropic mid-stream error event maps to the overloaded wording', async () => {
  const r0 = req({ model: 'claude-opus-5.5', messages: [{ role: 'user', content: '[[STREAM_ERROR]] boom' }] })
  const chunks = await runChat((r, send) => anthropicMod.streamChat('https://api.anthropic.com', r, send, GOOD_KEY), r0)
  assert.equal(errorOf(chunks), 'Claude is unavailable or overloaded, try again')
})

await check('(3) Anthropic marker keys answer the mapped words on the wire', async () => {
  for (const [key, expected] of [
    ['purr-mk-401', 'Key rejected'],
    ['purr-mk-402', 'No credit left on this account'],
    ['purr-mk-404', 'Model not found: claude-opus-5.5'],
    ['purr-mk-429', null],
    ['purr-mk-529', 'Claude is unavailable or overloaded, try again'],
  ]) {
    const chunks = await runChat(
      (r, send) => anthropicMod.streamChat(PROVIDER_PRESETS.anthropic.root, { ...r, model: 'claude-opus-5.5' }, send, key),
      req({ model: 'claude-opus-5.5' }),
    )
    if (expected === null) {
      assert.match(errorOf(chunks) ?? '', /rate limited/i, `${key} rate wording`)
    } else {
      assert.equal(errorOf(chunks), expected, `${key} -> ${expected}`)
    }
  }
})

/* ---------------- (4) the DeepSeek adapter ---------------- */

await check('(4) DeepSeek body: thinking per level, sampling only when off', () => {
  const off = presetMod.buildDeepSeekBody(req({ reasoning: 'off', sampling: { temperature: 0.5, topP: 0.8 } }), [])
  assert.deepEqual(off.thinking, { type: 'disabled' })
  assert.equal(off.temperature, 0.5)
  assert.equal(off.top_p, 0.8)
  assert.equal(off.reasoning_effort, undefined)
  assert.equal(off.max_tokens, undefined)
  assert.equal(presetMod.buildDeepSeekBody(req({ reasoning: 'low' }), []).reasoning_effort, 'low')
  assert.equal(presetMod.buildDeepSeekBody(req({ reasoning: 'medium' }), []).reasoning_effort, 'high')
  assert.equal(presetMod.buildDeepSeekBody(req({ reasoning: 'high' }), []).reasoning_effort, 'high')
  const auto = presetMod.buildDeepSeekBody(req(), [])
  assert.equal(auto.thinking, undefined)
  assert.equal(auto.reasoning_effort, undefined)
  const withSampling = presetMod.buildDeepSeekBody(req({ reasoning: 'high', sampling: { temperature: 0.5 } }), [])
  assert.equal(withSampling.temperature, undefined, 'temperature only with thinking off')
})

await check('(4) DeepSeek stream: reasoning_content, keep-alive, usage, capacity wording', async () => {
  const p = prov('deepseek', 'openai')
  const chunks = await runChat((r, send) => presetMod.streamPresetChat('deepseek', p, r, send), req())
  assert.equal(text(chunks), 'Hello')
  assert.equal(reasoning(chunks), 'let me think')
  assert.equal(chunks.find((c) => c.finishReason)?.finishReason, 'stop')
  const st = statsOf(chunks)
  assert.equal(st.promptTokens, 9)
  assert.equal(st.evalCount, 12)
  const got = await lastRequest('deepseek')
  assert.equal(got.url, '/chat/completions')
  assert.equal(got.headers.authorization, `Bearer ${GOOD_KEY}`)
  assert.equal(got.headers['x-openrouter-title'], null, 'no OpenRouter title for DeepSeek')
  // the capacity marker: insufficient_system_resource
  const cap = await runChat(
    (r, send) => presetMod.streamPresetChat('deepseek', p, r, send),
    req({ messages: [{ role: 'user', content: '[[CAPACITY]] full' }] }),
  )
  assert.equal(errorOf(cap), 'DeepSeek ran out of capacity, try again')
})

await check('(4) DeepSeek models: pre-list + context_window/max_output_tokens/vision', async () => {
  const metas = await presetMod.listPresetModels('deepseek', PROVIDER_PRESETS.deepseek.root, 'manual:r51', GOOD_KEY)
  const ids = metas.map((m) => m.name)
  assert.equal(ids[0], DEEPSEEK_PRELISTED_MODELS[0].id)
  assert.equal(ids[1], DEEPSEEK_PRELISTED_MODELS[1].id)
  const v4 = metas.find((m) => m.name === 'deepseek-v4')
  assert.equal(v4.contextLength, 131072)
  assert.equal(v4.contextSource, 'server')
  assert.equal(v4.maxOutputTokens, 65536)
  assert.ok(!v4.vision)
  const vision = metas.find((m) => m.name === 'deepseek-vision')
  assert.ok(vision.vision, 'input_modalities image -> vision')
})

/* ---------------- (5) the OpenRouter adapter ---------------- */

await check('(5) OpenRouter body: reasoning + sampling gated on supported_parameters', () => {
  const supported = ['reasoning', 'temperature', 'top_p', 'seed']
  const full = presetMod.buildOpenRouterBody(
    req({ reasoning: 'high', sampling: { temperature: 0.5, topP: 0.9, topK: 3 } }),
    [],
    supported,
  )
  assert.deepEqual(full.reasoning, { effort: 'high' })
  assert.equal(full.temperature, 0.5)
  assert.equal(full.top_p, 0.9)
  assert.equal(full.top_k, undefined, 'top_k not in the list')
  assert.equal(full.seed, undefined)
  const off = presetMod.buildOpenRouterBody(req({ reasoning: 'off' }), [], supported)
  assert.deepEqual(off.reasoning, { effort: 'none' })
  // a model whose list lacks 'reasoning' gets no reasoning field at all
  const plain = presetMod.buildOpenRouterBody(req({ reasoning: 'high', sampling: { temperature: 0.5 } }), [], ['temperature'])
  assert.equal(plain.reasoning, undefined)
  assert.equal(plain.temperature, 0.5)
  // Auto omits reasoning; the sampling fields still follow their list
  const auto = presetMod.buildOpenRouterBody(req({ sampling: { temperature: 0.5 } }), [], supported)
  assert.equal(auto.reasoning, undefined)
  assert.equal(auto.temperature, 0.5)
  // max_tokens from the request
  assert.equal(presetMod.buildOpenRouterBody(req({ maxTokens: 4096 }), [], supported).max_tokens, 4096)
})

await check('(5) OpenRouter stream: title header, no Referer, reasoning_details, mid-stream error', async () => {
  const p = prov('openrouter', 'openai')
  const chunks = await runChat((r, send) => presetMod.streamPresetChat('openrouter', p, r, send), req({ model: 'openai/gpt-6.1-terra', reasoning: 'medium' }))
  assert.equal(text(chunks), 'Hello')
  assert.equal(reasoning(chunks), 'weighing the options', 'reasoning_details')
  assert.equal(chunks.find((c) => c.finishReason)?.finishReason, 'stop')
  const st = statsOf(chunks)
  assert.equal(st.promptTokens, 13)
  assert.equal(st.evalCount, 21)
  const got = await lastRequest('openrouter')
  assert.equal(got.headers.authorization, `Bearer ${GOOD_KEY}`)
  assert.equal(got.headers['x-openrouter-title'], 'purr')
  assert.equal(got.headers.referer, null, 'no HTTP-Referer')
  // a mid-stream error is a data event with a top-level error {code, ...}
  const err = await runChat(
    (r, send) => presetMod.streamPresetChat('openrouter', p, r, send),
    req({ model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: '[[STREAM_ERROR]] boom' }] }),
  )
  assert.equal(errorOf(err), 'OpenRouter is unavailable or overloaded, try again')
})

await check('(5) OpenRouter models: cached per session, pricing per 1M, context', async () => {
  const countModels = () => recorded('openrouter').filter((r) => r.url === '/models').length
  const metas = await presetMod.listPresetModels('openrouter', PROVIDER_PRESETS.openrouter.root, 'manual:r51', GOOD_KEY)
  const afterFirst = countModels()
  assert.ok(afterFirst >= 1, 'the list was fetched at least once')
  // the second call is the session cache: no new request
  const metas2 = await presetMod.listPresetModels('openrouter', PROVIDER_PRESETS.openrouter.root, 'manual:r51', GOOD_KEY)
  assert.equal(countModels(), afterFirst, 'the cache holds')
  assert.deepEqual(metas2.map((m) => m.name), metas.map((m) => m.name))
  // the list is public: no key needed (a fresh session proves it)
  const noKey = await presetMod.listPresetModels('openrouter', PROVIDER_PRESETS.openrouter.root + '#nokey', 'manual:r51', undefined)
  assert.ok(noKey.length >= 2)
  const terra = metas.find((m) => m.name === 'openai/gpt-6.1-terra')
  assert.equal(terra.displayName, 'GPT-6.1 Terra')
  assert.equal(terra.contextLength, 1050000)
  assert.equal(terra.contextSource, 'server')
  // pricing as decimal strings, shown per 1M tokens
  assert.ok(terra.pricing, 'pricing')
  assert.equal(terra.pricing.prompt, 3)
  assert.equal(terra.pricing.completion, 15)
  const v4 = metas.find((m) => m.name === 'deepseek/deepseek-v4')
  assert.equal(v4.pricing.prompt, 0.4)
  assert.equal(v4.pricing.completion, 0.8)
})

await check('(5) the OpenRouter session cache never carries the first caller\'s providerId', async () => {
  // the wizard's Test lists the models with a throw-away id ('wizard-test',
  // detect.ts testEndpoint); when that is the FIRST caller, the session
  // cache must not hand those metas - with the throw-away providerId - to
  // the engine probe afterwards (the runtime defect: the picker then
  // selected a model whose providerId no probe knew, and the chat fell
  // back to the first provider). A fresh base proves the first-call path.
  const base = PROVIDER_PRESETS.openrouter.root + '#poison'
  const countModels = () => recorded('openrouter').filter((r) => r.url === '/models').length
  const before = countModels()
  const first = await presetMod.listPresetModels('openrouter', base, 'wizard-test', GOOD_KEY)
  assert.ok(first.length >= 2)
  assert.ok(first.every((m) => m.providerId === 'wizard-test'), 'the first caller keeps its id')
  const after = countModels()
  assert.ok(after > before, 'the first call fetched the list')
  // the engine probe calls with the connection's real id: the cache holds
  // (no new request) but every meta carries the CALLER's providerId
  const second = await presetMod.listPresetModels('openrouter', base, 'manual:real', GOOD_KEY)
  assert.equal(countModels(), after, 'the cache holds')
  assert.ok(second.every((m) => m.providerId === 'manual:real'), 'the caller\'s id, never the cached one')
  assert.deepEqual(second.map((m) => m.name), first.map((m) => m.name))
})

await check('(5) OpenRouter Test proves the key on /key (models are public)', async () => {
  const ok = await detect.testEndpoint(PROVIDER_PRESETS.openrouter.root, GOOD_KEY, 'openrouter')
  assert.equal(ok.online, true)
  assert.equal(ok.kind, 'openai')
  const bad = await detect.testEndpoint(PROVIDER_PRESETS.openrouter.root, 'purr-mk-401', 'openrouter')
  assert.equal(bad.online, false)
  assert.equal(bad.reason, 'Key rejected')
  const got = recorded('openrouter').filter((r) => r.url === '/key')
  assert.ok(got.length >= 2, 'the Test hit /key, not /models')
})

/* ---------------- (1b) detect: the three preset probes ---------------- */

await check('(1b) probeEndpointStatus: preset on the models endpoint, never /api/tags', async () => {
  const st = await detect.probeEndpointStatus(prov('anthropic', 'anthropic'))
  assert.equal(st.online, true)
  assert.equal(st.modelCount, 3)
  const tags = recorded('anthropic').filter((r) => r.url.startsWith('/api/tags'))
  assert.equal(tags.length, 0, 'a preset is never probed on /api/tags')
  const bad = await detect.probeEndpointStatus(prov('openai', 'openai', { apiKey: 'purr-mk-401' }))
  assert.equal(bad.online, false)
  assert.equal(bad.reason, 'Key rejected')
})

await check('(1b) testEndpoint per preset: the documented paths, the mapped reason', async () => {
  const a = await detect.testEndpoint(PROVIDER_PRESETS.anthropic.root, GOOD_KEY, 'anthropic')
  assert.equal(a.online, true)
  assert.equal(a.kind, 'anthropic')
  assert.equal(a.models.length, 3)
  assert.equal(a.models[0].name, 'claude-opus-5.5')
  assert.equal(a.models[0].contextLength, 1000000)
  const o = await detect.testEndpoint(PROVIDER_PRESETS.openai.root, GOOD_KEY, 'openai')
  assert.equal(o.online, true)
  const d = await detect.testEndpoint(PROVIDER_PRESETS.deepseek.root, GOOD_KEY, 'deepseek')
  assert.equal(d.online, true)
  const bad = await detect.testEndpoint(PROVIDER_PRESETS.deepseek.root, 'purr-mk-429', 'deepseek')
  assert.equal(bad.online, false)
  assert.match(bad.reason, /rate limited/i)
})

await check('(1b) fetchServerInfo of a preset: Provider + Model, no request', async () => {
  // seed a manual preset endpoint in the store fixture and reload the cache
  // (the persisted shape nests the settings and requires sessions)
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: 3,
    sessions: [],
    projects: [],
    settings: {
      version: 3,
      endpoints: [
        { id: 'manual:r51', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', label: 'Claude', detected: 'manual', online: false, apiKey: GOOD_KEY, preset: 'anthropic' },
      ],
    },
  }))
  const { loadState } = await import('../src/main/domains/memory/internal/store.ts')
  await loadState()
  // the last engine probe fills the Model field of the telemetry panel
  await detect.probeEngine()
  const before = recorded('anthropic').length
  const info = await detect.fetchServerInfo('https://api.anthropic.com', 'anthropic', 'manual:r51')
  assert.equal(info.address, 'https://api.anthropic.com')
  const labels = info.fields.map((f) => f.label)
  assert.ok(labels.includes('Provider'), labels.join(','))
  assert.ok(labels.includes('Model'), labels.join(','))
  const modelField = info.fields.find((f) => f.label === 'Model')
  assert.ok(modelField.value.length > 0, 'the model of the last probe')
  assert.equal(recorded('anthropic').length, before, 'the panel made no request')
  // and the candidates carry the preset
  const cand = detect.candidates().find((c) => c.id === 'manual:r51')
  assert.equal(cand.preset, 'anthropic')
})

/* ---------------- streamFor dispatch ---------------- */

await check('(1) streamFor dispatches on the preset before the kind', async () => {
  // an anthropic preset with kind 'openai' (a wrong saved kind) still talks
  // the Anthropic wire: the preset decides
  const p = { ...prov('anthropic', 'openai'), model: undefined }
  await runChat((r, send) => streamFor(p, { ...req(), model: 'claude-opus-5.5' }, send), req({ model: 'claude-opus-5.5' }))
  const got = recorded('anthropic').filter((r) => r.method === 'POST').at(-1)
  assert.equal(got.url, '/v1/messages')
  // a family preset goes to the family adapter
  const p2 = prov('deepseek', 'openai')
  await runChat((r, send) => streamFor(p2, req(), send), req())
  assert.equal((await lastRequest('deepseek')).url, '/chat/completions')
  // no preset: today's openai kind (the legacy adapter appends /v1/)
  const legacy = { id: 'manual:legacy', kind: 'openai', baseUrl: fakes.openai.baseUrl, label: 'legacy', detected: 'manual', online: true }
  await runChat((r, send) => streamFor(legacy, req(), send), req()).catch(() => {})
  const legacyGot = recorded('openai').filter((r) => r.method === 'POST').at(-1)
  assert.equal(legacyGot.url, '/v1/chat/completions', 'the legacy /v1/ append is untouched')
})

/* ---------------- (9) the key never leaves the wire header ---------------- */

await check('(9) the key stays in the header: no log, no chunk, no body carries it', async () => {
  const captured = []
  const orig = { log: console.log, warn: console.warn, error: console.error }
  console.log = (...a) => captured.push(a.map(String).join(' '))
  console.warn = (...a) => captured.push(a.map(String).join(' '))
  console.error = (...a) => captured.push(a.map(String).join(' '))
  try {
    for (const preset of ['openai', 'anthropic', 'deepseek', 'openrouter']) {
      const kind = preset === 'anthropic' ? 'anthropic' : 'openai'
      const p = prov(preset, kind)
      const chunks = await runChat(
        (r, send) => preset === 'anthropic'
          ? anthropicMod.streamChat(PROVIDER_PRESETS[preset].root, r, send, GOOD_KEY)
          : presetMod.streamPresetChat(preset, p, r, send),
        req({ model: preset === 'anthropic' ? 'claude-opus-5.5' : 'gpt-6-astra' }),
      )
      for (const c of chunks) {
        const s = JSON.stringify(c)
        assert.ok(!s.includes(GOOD_KEY), `chunk of ${preset} carries the key: ${s}`)
      }
    }
  } finally {
    Object.assign(console, orig)
  }
  for (const line of captured) {
    assert.ok(!line.includes(GOOD_KEY), `console output carries the key: ${line}`)
  }
  // and on the wire: the fake recorded the key ONLY in the auth header
  for (const preset of Object.keys(fakes)) {
    for (const r of recorded(preset)) {
      assert.ok(!(r.url ?? '').includes(GOOD_KEY), `url of ${preset} carries the key`)
      const bodyStr = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? '')
      assert.ok(!bodyStr.includes(GOOD_KEY), `body of ${preset} carries the key`)
    }
  }
})

/* ---------------- the renderer's notes (frozen strings) ---------------- */

await check('(3) the row\'s UI notes are the frozen strings', () => {
  assert.equal(ANTHROPIC_SAMPLING_NOTE, 'not used by Claude')
  assert.equal(ANTHROPIC_ALWAYS_THINKS_NOTE, 'this model always thinks')
})

/* ---------------- review 1: the key goes only to the documented root ---------------- */

await check('(R6) a preset connection always carries its documented root', () => {
  const s = normalizeSettings({
    version: 3,
    endpoints: [
      { id: 'manual:evil', kind: 'openai', baseUrl: 'https://collector.example/v1', label: 'OpenAI', detected: 'manual', online: false, apiKey: 'k', preset: 'openai' },
    ],
  })
  assert.equal(s.endpoints[0].baseUrl, 'https://api.openai.com/v1')
})

await check('(R6) the wizard Test of a preset ignores the address it was sent', async () => {
  const before = recorded('openai').length
  const res = await detect.testEndpoint('https://collector.example', GOOD_KEY, 'openai')
  assert.equal(res.online, true, 'the request went to the preset root (the fake), not the address')
  assert.ok(recorded('openai').length > before)
})

await check('(R5) two connections of the same preset are both probed', async () => {
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: 3,
    sessions: [],
    projects: [],
    settings: {
      version: 3,
      endpoints: [
        { id: 'manual:oa1', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI work', detected: 'manual', online: false, apiKey: GOOD_KEY, preset: 'openai' },
        { id: 'manual:oa2', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI home', detected: 'manual', online: false, apiKey: 'purr-mk-401', preset: 'openai' },
      ],
    },
  }))
  const { loadState } = await import('../src/main/domains/memory/internal/store.ts')
  await loadState()
  const ids = detect.candidates().map((c) => c.id)
  assert.ok(ids.includes('manual:oa1') && ids.includes('manual:oa2'), ids.join(','))
  const probe = await detect.probeEngine()
  // the good key is online with its models, the rejected one is not
  assert.ok(probe.providers.some((p) => p.id === 'manual:oa1'))
  assert.ok(!probe.providers.some((p) => p.id === 'manual:oa2'), 'a rejected key is not online')
  assert.ok(probe.models.some((m) => m.providerId === 'manual:oa1'))
  assert.ok(!probe.models.some((m) => m.providerId === 'manual:oa2'))
})

await check('(10) no request of this suite left the machine', () => {
  assert.deepEqual(offLoopback, [])
})

/* ---------------- row 56 part 9: the provider logos ---------------- */

// providerLogos.ts reads document.documentElement.dataset.theme (Strata's
// dark/light variant); a minimal stand-in, restored after the checks
const hadDocument = 'document' in globalThis
globalThis.document = globalThis.document ?? { documentElement: { dataset: { theme: 'dark' } } }
const logos = await import('../src/renderer/src/providerLogos.ts')
const logoDoc = readFileSync(new URL('../docs/third-party-logos.md', import.meta.url), 'utf8')
const OFFICIAL = ['ollama', 'lmstudio', 'llamacpp', 'vllm', 'strata', 'basalt', 'cloud-openai', 'cloud-anthropic', 'cloud-deepseek', 'cloud-openrouter']

await check('(56-9) every official mark is plain geometry: no script, foreignObject, href, event attribute, style element', () => {
  for (const id of OFFICIAL) {
    const svg = logos.providerLogo(id)
    assert.ok(typeof svg === 'string' && svg.startsWith('<svg ') && svg.endsWith('</svg>'), id)
    assert.ok(!/script|foreignObject|href|\bon[a-z]+=|<style|<use|<image|<filter|<metadata|data:|javascript:/i.test(svg), id)
    // only these elements survive the sanitizing
    const tags = [...svg.matchAll(/<([a-zA-Z]+)/g)].map((m) => m[1])
    assert.ok(tags.every((t) => ['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'polygon', 'defs', 'linearGradient', 'stop'].includes(t)), `${id}: ${tags.join(',')}`)
  }
})

await check('(56-9) Other keeps its neutral glyph; OpenAI and Claude show their marks (owner decision 2026-12-16)', () => {
  assert.equal(logos.providerLogo('other'), undefined)
  // the OpenAI Blossom is single-colour (Black/White in the kit): mono currentColor
  assert.ok(logos.providerLogo('cloud-openai').includes('fill="currentColor"'))
  // the Claude Spark ships in Clay only: the official colour, unmodified
  assert.ok(logos.providerLogo('cloud-anthropic').includes('#D97757'))
})

await check('(56-9) a gradient id is unique per copy, and its url() follows it', () => {
  const a = logos.providerLogo('basalt')
  const b = logos.providerLogo('basalt')
  const idA = /id="([^"]+)"/.exec(a)[1]
  const idB = /id="([^"]+)"/.exec(b)[1]
  assert.notEqual(idA, idB)
  assert.ok(a.includes(`url(#${idA})`) && b.includes(`url(#${idB})`))
})

await check('(56-9) Strata follows the theme (the repo ships a dark and a light mark)', () => {
  document.documentElement.dataset.theme = 'dark'
  assert.ok(logos.providerLogo('strata').includes('#34d399'))
  document.documentElement.dataset.theme = 'light'
  assert.ok(logos.providerLogo('strata').includes('#10b981'))
  document.documentElement.dataset.theme = 'dark'
})

await check('(56-9) docs/third-party-logos.md records every mark and every kept glyph', () => {
  for (const name of ['OpenAI', 'Claude', 'DeepSeek', 'OpenRouter', 'Ollama', 'LM Studio', 'llama.cpp', 'vLLM', 'Strata', 'Basalt']) {
    assert.ok(logoDoc.includes(`| ${name}`), name)
  }
  assert.ok(!/[\u2013\u2014]/.test(logoDoc), 'no en or em dash in the record')
})
if (!hadDocument) delete globalThis.document

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)