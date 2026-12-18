import * as electron from 'electron'

/** basic_text uses a built-in password, so it is not credential protection. */
export const systemSecretStorage = {
  async available() {
    const storage = electron.safeStorage
    if (!storage || !(await storage.isAsyncEncryptionAvailable())) return false
    return process.platform !== 'linux' || !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend())
  },
  encrypt: (value: string) => electron.safeStorage.encryptStringAsync(value),
  decrypt: async (value: Buffer) => (await electron.safeStorage.decryptStringAsync(value)).result,
}
