#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 75 (cloud-model-picks): the unit gate of the recommended picks.
 *
 *  (1) the table: every preset has 1-3 picks, each with a badge of the row's
 *      four, exactly one 'Recommended', a one-line claim without dashes;
 *  (2) the picks are filtered by the LIVE list of the key: the 20-model
 *      OpenAI fake (fake-cloud.mjs openai many) carries the three OpenAI
 *      picks, the default fake none; a pre-listed id the key's /models does
 *      not list is marked preListed and never becomes a card;
 *  (3) the auto-select of a new connection: the 'Recommended' pick when the
 *      live list has it, an explicit pick first, nothing on an edit;
 *  (4) the 'All models' search: above MODEL_SEARCH_MIN entries, by id and by
 *      display name, an empty query keeps all;
 *  (5) the card detail line (context window, price where known);
 *  (6) the wizard's Test result carries preListed / pricing so the wizard
 *      can build the cards; no request leaves the loopback fakes.
 *
 * Usage: node scripts/test-cloud-model-picks.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r75-'))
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
          /* the original error propagates */
        }
      }
      throw e
    }
  },
})

const presets = await import('../src/shared/providerPresets.ts')
const {
  PRESET_MODEL_PICKS, PROVIDER_PRESET_IDS, OPENAI_PRELISTED_MODELS, MODEL_SEARCH_MIN,
  livePicks, recommendedPickId, chooseConnectionModel, searchModels, pickDetail,
} = presets
const { listPresetModels } = await import('../src/main/domains/providers/internal/presetModels.ts')
const detect = await import('../src/main/domains/providers/internal/detect.ts')
const { startFakeCloud } = await import('./fake-cloud.mjs')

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

// two OpenAI-shaped fakes on ephemeral loopback ports: the 20-model list and
// the default one (no pick in it)
const many = await startFakeCloud('openai', { many: true })
const plain = await startFakeCloud('openai')
process.on('exit', () => {
  void many.close()
  void plain.close()
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
const useFake = (fake) => { process.env.PURR_TEST_PRESET_URLS = `openai=${fake.baseUrl}` }

// nothing may leave the machine: every fetch off loopback is refused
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
const FAKE_KEY = 'purr-test-good-key'
const OPENAI_ROOT = 'https://api.openai.com/v1'
const liveIds = (metas) => metas.filter((m) => m.preListed !== true).map((m) => m.name)

await check('(1) every preset has 1-3 picks, the row badges, exactly one Recommended', () => {
  const BADGES = ['Recommended', 'Fast & cheap', 'Best for code', 'Reasoning']
  for (const id of PROVIDER_PRESET_IDS) {
    const picks = PRESET_MODEL_PICKS[id]
    assert.ok(picks.length >= 1 && picks.length <= 3, `${id}: ${picks.length} picks`)
    assert.equal(picks.filter((p) => p.badge === 'Recommended').length, 1, `${id}: one Recommended`)
    assert.equal(new Set(picks.map((p) => p.id)).size, picks.length, `${id}: unique ids`)
    for (const p of picks) {
      assert.ok(BADGES.includes(p.badge), `${id}/${p.id}: badge ${p.badge}`)
      assert.ok(p.oneLine.length > 0 && p.oneLine.length <= 80, `${id}/${p.id}: one short line`)
      assert.ok(!/[\u2013\u2014]/.test(p.oneLine), `${id}/${p.id}: no en/em dash`)
    }
  }
})

await check('(1) the Recommended ids are the documented ones', () => {
  assert.equal(PRESET_MODEL_PICKS.openai.find((p) => p.badge === 'Recommended').id, 'gpt-6.2-sol')
  assert.equal(PRESET_MODEL_PICKS.anthropic.find((p) => p.badge === 'Recommended').id, 'claude-opus-5-5')
  assert.equal(PRESET_MODEL_PICKS.deepseek.find((p) => p.badge === 'Recommended').id, 'deepseek-flash')
  assert.equal(PRESET_MODEL_PICKS.openrouter.find((p) => p.badge === 'Recommended').id, 'anthropic/claude-opus-5.5')
})

await check('(2) picks filtered by a fake live list: the 20-model fake carries all three, table order', async () => {
  useFake(many)
  const metas = await listPresetModels('openai', OPENAI_ROOT, 'conn-many', FAKE_KEY)
  const live = liveIds(metas)
  assert.equal(live.length, 20, `live ids: ${live.length}`)
  const picks = livePicks('openai', live)
  assert.deepEqual(picks.map((p) => p.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'])
  // the listed pick keeps the pre-listed window (OpenAI's /models has none)
  const sol = metas.find((m) => m.name === 'gpt-6.2-sol' && m.preListed !== true)
  assert.equal(sol?.contextLength, 1050000)
})

await check('(2) a pre-listed id the key does not list is never a pick', async () => {
  useFake(plain)
  const metas = await listPresetModels('openai', OPENAI_ROOT, 'conn-plain', FAKE_KEY)
  // the pre-list still shows (row 51), but marked preListed
  const listed = new Set((await (await fetch(`${plain.baseUrl}/models`, { headers: { authorization: `Bearer ${FAKE_KEY}` } })).json()).data.map((d) => d.id))
  for (const pre of OPENAI_PRELISTED_MODELS.filter((p) => !listed.has(p.id))) {
    const m = metas.find((x) => x.name === pre.id)
    assert.ok(m, `pre-listed ${pre.id} present`)
    assert.equal(m.preListed, true, `${pre.id} marked preListed`)
  }
  assert.deepEqual(livePicks('openai', liveIds(metas)), [])
  assert.equal(recommendedPickId('openai', liveIds(metas)), null)
})

await check('(2) a partial live list keeps only the listed picks', () => {
  assert.deepEqual(livePicks('anthropic', ['claude-haiku-5-5', 'claude-x']).map((p) => p.id), ['claude-haiku-5-5'])
  assert.deepEqual(livePicks('deepseek', []), [])
  assert.deepEqual(livePicks(undefined, ['gpt-6.2-sol']), [])
})

await check('(3) auto-select: a new connection takes the Recommended pick of its live list', () => {
  const models = [{ name: 'gpt-6-luna' }, { name: 'gpt-6.2-sol' }, { name: 'other' }]
  assert.equal(chooseConnectionModel({ preset: 'openai', models, explicit: null, auto: true }), 'gpt-6.2-sol')
})

await check('(3) auto-select: no Recommended in the live list (or only pre-listed) selects nothing', () => {
  assert.equal(chooseConnectionModel({ preset: 'openai', models: [{ name: 'gpt-6-luna' }], explicit: null, auto: true }), null)
  assert.equal(chooseConnectionModel({
    preset: 'openai', models: [{ name: 'gpt-6.2-sol', preListed: true }], explicit: null, auto: true,
  }), null)
})

await check('(3) auto-select: the explicit pick wins; an edit never auto-selects', () => {
  const models = [{ name: 'gpt-6-luna' }, { name: 'gpt-6.2-sol' }]
  assert.equal(chooseConnectionModel({ preset: 'openai', models, explicit: 'gpt-6-luna', auto: true }), 'gpt-6-luna')
  assert.equal(chooseConnectionModel({ preset: 'openai', models, explicit: null, auto: false }), null)
  // an explicit pick the list does not carry is ignored
  assert.equal(chooseConnectionModel({ preset: 'openai', models, explicit: 'gone', auto: true }), 'gpt-6.2-sol')
})

await check('(4) search: above MODEL_SEARCH_MIN, by id and display name; empty keeps all', async () => {
  assert.equal(MODEL_SEARCH_MIN, 12)
  useFake(many)
  const metas = (await listPresetModels('openai', OPENAI_ROOT, 'conn-many', FAKE_KEY)).filter((m) => m.preListed !== true)
  assert.ok(metas.length > MODEL_SEARCH_MIN)
  assert.deepEqual(searchModels(metas, 'ASTRA').map((m) => m.name), ['gpt-6.2-astra'])
  assert.equal(searchModels(metas, 'fake-chat-b').length, 4)
  assert.equal(searchModels(metas, '  ').length, metas.length)
  assert.equal(searchModels(metas, 'nothing-like-this').length, 0)
  const named = [{ name: 'anthropic/claude-opus-5.5', displayName: 'Anthropic: Claude Opus 5.5' }, { name: 'x/y' }]
  assert.deepEqual(searchModels(named, 'opus 5.5').map((m) => m.name), ['anthropic/claude-opus-5.5'])
})

await check('(5) the card detail: context window and price where known', () => {
  const sol = PRESET_MODEL_PICKS.openai[0]
  assert.equal(pickDetail(sol), '1.05M context · $2 / $10 per 1M tokens')
  const haiku = PRESET_MODEL_PICKS.anthropic.find((p) => p.id === 'claude-haiku-5-5')
  assert.equal(pickDetail(haiku), '1M context · $0.1 / $0.5 per 1M tokens (prompts up to 100K)')
  // OpenRouter picks take both from the live list
  const or = PRESET_MODEL_PICKS.openrouter[0]
  assert.equal(pickDetail(or), '')
  assert.equal(pickDetail(or, { contextLength: 1000000, pricing: { prompt: 4, completion: 20 } }), '1M context · $4 / $20 per 1M tokens')
})

await check('(6) the wizard Test result marks pre-listed ids and keeps the live ones', async () => {
  useFake(many)
  const res = await detect.testEndpoint(OPENAI_ROOT, FAKE_KEY, 'openai')
  assert.equal(res.online, true)
  const live = res.models.filter((m) => m.preListed !== true).map((m) => m.name)
  assert.equal(live.length, 20)
  assert.ok(res.models.some((m) => m.preListed === true), 'pre-listed extras are marked')
  assert.equal(recommendedPickId('openai', live), 'gpt-6.2-sol')
})

await check('(6) no request left the loopback fakes; the key is never in a recorded URL', () => {
  assert.deepEqual(offLoopback, [])
  for (const f of [many, plain]) {
    for (const r of f.requests) assert.ok(!r.url.includes(FAKE_KEY))
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
