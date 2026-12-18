import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeSecretStorageSource } from '../scripts/fake-secret-storage.mjs'

const dir = await mkdtemp(join(tmpdir(), 'purr-credentials-'))
const file = join(dir, 'purr-data.json')
const stub = 'data:text/javascript;base64,' + Buffer.from(fakeSecretStorageSource + `
export const app = { getPath: () => ${JSON.stringify(dir)} }
`).toString('base64')
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: stub, shortCircuit: true }
    try { return next(specifier, context) } catch (error) {
      if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) {
        return next(specifier + '.ts', context)
      }
      throw error
    }
  },
})
const electron = await import('electron')
const storage = electron.safeStorage
let instance = 0
const freshStore = () => import(`../src/main/domains/memory/internal/store.ts?credentials=${++instance}`)
const seed = () => ({ version: 3, sessions: [{ id: 'existing', messages: [] }], settings: {
  computerAccess: false, hfToken: 'credential-hf-value', githubToken: 'credential-github-value',
  endpoints: [{ id: 'cloud', kind: 'openai', label: 'Cloud', baseUrl: 'https://example.com', apiKey: 'credential-api-value' }],
  mcpServers: [{ id: 'mcp-test', name: 'test', transport: 'stdio', command: 'node', enabled: false,
    env: { TOKEN: 'credential-env-value' }, headers: { Authorization: 'credential-header-value' } }],
} })

test('credential persistence protects migration, restarts and failure recovery', async (t) => {
  try {
    await writeFile(file, JSON.stringify(seed()))
    const store = await freshStore()
    await t.test('a legacy profile is encrypted on the next save, retaining its sessions', async () => {
      await store.loadState()
      await store.setSettings({ ...store.getSettings(), maxSteps: 8 })
      const disk = await readFile(file, 'utf8')
      assert.ok(!disk.includes('credential-'), 'no test credential is plaintext on disk')
      assert.equal(JSON.parse(disk).sessions[0].id, 'existing')
      assert.equal(JSON.parse(disk).settings.hfToken.__purrSecret, 1)
      if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
    })
    await t.test('a new store decrypts all credentials', async () => {
      const restarted = await freshStore()
      await restarted.loadState()
      const settings = restarted.getSettings()
      assert.equal(settings.hfToken, 'credential-hf-value')
      assert.equal(settings.githubToken, 'credential-github-value')
      assert.equal(settings.endpoints[0].apiKey, 'credential-api-value')
      assert.equal(settings.mcpServers[0].env.TOKEN, 'credential-env-value')
      assert.equal(settings.mcpServers[0].headers.Authorization, 'credential-header-value')
    })
    await t.test('a locked keyring preserves the complete profile and refuses autosave', async () => {
      const before = await readFile(file, 'utf8')
      storage.isAsyncEncryptionAvailable = async () => false
      const locked = await freshStore()
      await assert.rejects(locked.loadState(), /unavailable/)
      await assert.rejects(locked.saveState({ sessions: [] }), /not overwriting/)
      assert.equal(await readFile(file, 'utf8'), before)
      storage.isAsyncEncryptionAvailable = async () => true
    })
    await t.test('a keyring locked after a good read keeps the caches and never writes plaintext', async () => {
      const before = await readFile(file, 'utf8')
      const previous = store.getSettings().hfToken
      storage.isAsyncEncryptionAvailable = async () => false
      try {
        const state = await store.loadState()
        assert.ok(state, 'the in-memory state is served instead of an exception')
        assert.equal(store.getSettings().hfToken, previous)
        await assert.rejects(store.saveState({ sessions: [] }), /unavailable/)
        assert.equal(await readFile(file, 'utf8'), before)
      } finally {
        storage.isAsyncEncryptionAvailable = async () => true
      }
      await store.loadState()
      await store.saveState({ sessions: [{ id: 'existing', messages: [] }] })
      assert.equal(JSON.parse(await readFile(file, 'utf8')).settings.hfToken.__purrSecret, 1, 'saves resume once the keyring is back')
    })
    await t.test('failed credential writes restore the cache and a later save can retry', async () => {
      const before = await readFile(file, 'utf8')
      const previous = store.getSettings().hfToken
      storage.isAsyncEncryptionAvailable = async () => false
      await assert.rejects(store.setSettings({ ...store.getSettings(), hfToken: 'replacement-private' }), /unavailable/)
      assert.equal(store.getSettings().hfToken, previous)
      assert.equal(await readFile(file, 'utf8'), before)
      storage.isAsyncEncryptionAvailable = async () => true
      await store.setSettings({ ...store.getSettings(), hfToken: 'replacement-private' })
      await store.loadState()
      assert.equal(store.getSettings().hfToken, 'replacement-private')
    })
    await t.test('shutdown drains settings that have not yet started their disk write', async () => {
      const save = store.setSettings({ ...store.getSettings(), maxSteps: 9 })
      await store.pendingStoreWrites()
      assert.equal(JSON.parse(await readFile(file, 'utf8')).settings.maxSteps, 9)
      await save
    })
    if (process.platform === 'linux') {
      await t.test('the system adapter refuses the basic_text backend', async () => {
        const { systemSecretStorage } = await import('../src/main/lib/secretStorage.ts')
        const original = storage.getSelectedStorageBackend
        try {
          storage.getSelectedStorageBackend = () => 'basic_text'
          assert.equal(await systemSecretStorage.available(), false)
          storage.getSelectedStorageBackend = () => 'unknown'
          assert.equal(await systemSecretStorage.available(), false)
        } finally {
          storage.getSelectedStorageBackend = original
        }
      })
    }
    await t.test('corrupt ciphertext does not reset or overwrite an existing profile', async () => {
      const disk = JSON.parse(await readFile(file, 'utf8'))
      disk.settings.hfToken.ciphertext = 'damaged!'
      await writeFile(file, JSON.stringify(disk))
      const before = await readFile(file, 'utf8')
      const damaged = await freshStore()
      await assert.rejects(damaged.loadState(), /damaged/)
      await assert.rejects(damaged.saveState({ sessions: [] }), /not overwriting/)
      assert.equal(await readFile(file, 'utf8'), before)
    })
  } finally {
    storage.isAsyncEncryptionAvailable = async () => true
    await rm(dir, { recursive: true, force: true })
  }
})
