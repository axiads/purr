/** Disk-only encoding. Plain values exist only in the main-process cache.
 * The storage adapter is injected so failure and migration paths are testable
 * without a desktop keyring. Never fall back to plaintext on a failed write.
 */
export interface SecretStorage {
  available(): Promise<boolean>
  encrypt(value: string): Promise<Buffer>
  decrypt(value: Buffer): Promise<string>
}

const UNAVAILABLE = 'Secure credential storage is unavailable. Unlock your system keyring and restart purr. Your saved data has not been replaced.'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function mapSecrets(raw: unknown, map: (value: unknown) => Promise<unknown>): Promise<unknown> {
  if (!record(raw)) return raw
  const out = structuredClone(raw)
  for (const key of ['hfToken', 'githubToken']) {
    if (out[key] !== undefined) out[key] = await map(out[key])
  }
  if (Array.isArray(out.endpoints)) {
    for (const endpoint of out.endpoints) {
      if (record(endpoint) && endpoint.apiKey !== undefined) endpoint.apiKey = await map(endpoint.apiKey)
    }
  }
  if (Array.isArray(out.mcpServers)) {
    for (const server of out.mcpServers) {
      if (!record(server)) continue
      for (const field of ['env', 'headers']) {
        const values = server[field]
        if (record(values)) {
          for (const key of Object.keys(values)) values[key] = await map(values[key])
        }
      }
    }
  }
  return out
}

export async function encodeSettingsSecrets(raw: unknown, storage: SecretStorage): Promise<unknown> {
  let available: boolean | undefined
  return mapSecrets(raw, async (value) => {
    if (typeof value !== 'string' || value === '') return value
    available ??= await storage.available()
    if (!available) throw new Error(UNAVAILABLE)
    try {
      return { __purrSecret: 1, ciphertext: (await storage.encrypt(value)).toString('base64') }
    } catch {
      throw new Error(UNAVAILABLE)
    }
  })
}

export async function decodeSettingsSecrets(raw: unknown, storage: SecretStorage): Promise<unknown> {
  let available: boolean | undefined
  return mapSecrets(raw, async (value) => {
    // Legacy profiles remain readable; their next successful save migrates them.
    if (!record(value)) return value
    if (value.__purrSecret !== 1 || typeof value.ciphertext !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.ciphertext) || !value.ciphertext) {
      throw new Error('Stored credentials are damaged. Your saved data has not been replaced.')
    }
    available ??= await storage.available()
    if (!available) throw new Error(UNAVAILABLE)
    try {
      return await storage.decrypt(Buffer.from(value.ciphertext, 'base64'))
    } catch {
      throw new Error(UNAVAILABLE)
    }
  })
}
