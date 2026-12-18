// Test-only adapter source for electron module stubs. The random AES key
// lives only in the test process; real credential protection is tested by
// Electron's system adapter, not by pretending base64 is encryption.
export const fakeSecretStorageSource = `
import { randomBytes as secretRandomBytes, createCipheriv as secretCipher, createDecipheriv as secretDecipher } from 'node:crypto'
const secretKey = secretRandomBytes(32)
export const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async (value) => {
    const iv = secretRandomBytes(12)
    const cipher = secretCipher('aes-256-gcm', secretKey, iv)
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  },
  decryptStringAsync: async (value) => {
    const cipher = secretDecipher('aes-256-gcm', secretKey, value.subarray(0, 12))
    cipher.setAuthTag(value.subarray(12, 28))
    return { result: Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8'), shouldReEncrypt: false }
  },
}
`
