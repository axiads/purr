import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { encodeSettingsSecrets, decodeSettingsSecrets } from '../src/main/domains/memory/internal/settingsSecrets.ts'

function storage() {
  const key = randomBytes(32)
  return {
    available: async () => true,
    async encrypt(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    async decrypt(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      cipher.setAuthTag(value.subarray(-16))
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString('utf8')
    },
  }
}

const legacy = () => ({
  hfToken: 'hf-private-token', githubToken: 'github-private-token', maxSteps: 7,
  endpoints: [{ id: 'cloud', apiKey: 'cloud-private-key', baseUrl: 'https://example.com' }],
  mcpServers: [{ id: 'server', env: { TOKEN: 'private-env-value', EMPTY: '' }, headers: { Authorization: 'Bearer private-header' } }],
})

test('credentials migrate to ciphertext and round-trip without changing settings', async () => {
  const adapter = storage()
  const original = legacy()
  const disk = await encodeSettingsSecrets(original, adapter)
  for (const secret of ['hf-private-token', 'github-private-token', 'cloud-private-key', 'private-env-value', 'Bearer private-header']) {
    assert.ok(!JSON.stringify(disk).includes(secret), 'no plaintext secret on disk')
  }
  assert.deepEqual(await decodeSettingsSecrets(disk, adapter), original)
  assert.deepEqual(original, legacy(), 'encoding must not mutate the live cache')
  assert.equal(disk.maxSteps, 7)
})

test('legacy plaintext profiles load without requiring a keyring', async () => {
  assert.deepEqual(await decodeSettingsSecrets(legacy(), { available: async () => false }), legacy())
})

test('an unavailable keyring refuses new secret persistence', async () => {
  await assert.rejects(encodeSettingsSecrets(legacy(), { available: async () => false }), /Secure credential storage is unavailable/)
})

test('secret-free local profiles work without a keyring', async () => {
  const settings = { endpoints: [], mcpServers: [], hfToken: '', githubToken: '' }
  assert.deepEqual(await encodeSettingsSecrets(settings, { available: async () => false }), settings)
})

test('locked keyrings and a different account cannot silently discard ciphertext', async () => {
  const disk = await encodeSettingsSecrets(legacy(), storage())
  await assert.rejects(decodeSettingsSecrets(disk, { available: async () => false }), /unavailable/)
  await assert.rejects(decodeSettingsSecrets(disk, storage()), /unavailable/)
  assert.equal(disk.hfToken.__purrSecret, 1)
})

test('corrupt envelopes and unsupported versions are refused', async () => {
  for (const value of [{ __purrSecret: 2, ciphertext: 'YWJj' }, { __purrSecret: 1, ciphertext: '?' }, { __purrSecret: 1, ciphertext: '' }]) {
    await assert.rejects(decodeSettingsSecrets({ hfToken: value }, storage()), /damaged/)
  }
})

test('encryption failures never leak provider errors or credential values', async () => {
  const adapter = { available: async () => true, encrypt: async () => { throw new Error('hf-private-token') } }
  await assert.rejects(encodeSettingsSecrets(legacy(), adapter), (error) => !error.message.includes('hf-private-token') && error.message.includes('unavailable'))
})
