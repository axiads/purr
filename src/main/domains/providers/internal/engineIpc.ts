/* Refactor C2: the engine:* IPC handlers, moved verbatim from src/main/index.ts.
   Channel names and payloads unchanged. */
import { ipcMain } from 'electron'
import type { ChatRequest } from '../../../../shared/contracts/types'
import type { EngineProbeResult, EndpointStatusMap, EndpointTestResult, ServerInfoResult } from '../../../../shared/contracts/providers'
import { isProviderPreset } from '../../../../shared/providerPresets'
import { redactProvider } from '../../../../shared/settings'
import { fetchServerInfo, probeAllEndpointStatuses, probeEngine, startChat, stopChat, storedKeyFor, testEndpoint } from './detect'

/* ---------------- IPC: motor local (provideri local) ---------------- */

/** The engine:* channels. `prepareChat` is applied to every engine:chat request
    before the provider sees it (the app passes the agent-runtime's applyChatSummary,
    row 29), so this domain does not import the agent runtime. */
export function regEngine(prepareChat: (req: ChatRequest) => ChatRequest): void {
  // row 57 part 5b: the providers the renderer sees carry hasKey, never the
  // key (main's own callers of probeEngine keep the keys)
  const probeForRenderer = async (): Promise<EngineProbeResult> => {
    const r = await probeEngine()
    return { ...r, providers: r.providers.map(redactProvider) }
  }
  ipcMain.handle('engine:probe', (): Promise<EngineProbeResult> => probeForRenderer())
  // alias de compatibilitate: acelasi payload ca engine:probe
  ipcMain.handle('engine:status', (): Promise<EngineProbeResult> => probeForRenderer())
  // row 46 part 1: the per-endpoint live status of the Connections cards
  // (online + model count, or the short offline reason); the engine picker
  // keeps using engine:probe unchanged
  ipcMain.handle('engine:endpointStatus', (): Promise<EndpointStatusMap> => probeAllEndpointStatuses())
  // row 49 part 5: the wizard's Test button; part 7: the server-reported
  // telemetry fields of a remote connection. Both validate the address
  // (http/https only) before any request leaves the process.
  ipcMain.handle('engine:testEndpoint', (_ev, req: { baseUrl?: unknown; apiKey?: unknown; preset?: unknown; providerId?: unknown }): Promise<EndpointTestResult> => {
    const address = typeof req?.baseUrl === 'string' ? req.baseUrl.trim() : ''
    if (!/^https?:\/\/\S+$/i.test(address)) return Promise.resolve({ online: false, reason: 'unreachable', kind: null, models: [] })
    // row 51 part 8: the wizard's cloud tiles test a preset on its models
    // endpoint (OpenRouter: GET /key); an unknown preset value is ignored and
    // the address is tested as a plain one
    const preset = isProviderPreset(req?.preset) ? req.preset : undefined
    // a key the user just typed is used as it is; row 57 part 5b: with no
    // typed key, the Edit wizard names the connection and main uses ITS
    // stored key, only for the same preset or the same origin
    const typed = typeof req?.apiKey === 'string' && req.apiKey.trim() !== '' ? req.apiKey : undefined
    const key = typed ?? storedKeyFor(req?.providerId, address, preset)
    return testEndpoint(address, key, preset)
  })
  ipcMain.handle('engine:serverInfo', (_ev, req: { baseUrl?: unknown; kind?: unknown; providerId?: unknown; model?: unknown }): Promise<ServerInfoResult> => {
    const address = typeof req?.baseUrl === 'string' ? req.baseUrl.trim() : ''
    const kind = req?.kind === 'ollama' || req?.kind === 'openai' || req?.kind === 'anthropic' ? req.kind : 'openai'
    const providerId = typeof req?.providerId === 'string' ? req.providerId : undefined
    // row 51: the selected model of the connection, for the preset telemetry
    // panel (no request of its own)
    const model = typeof req?.model === 'string' ? req.model.trim().slice(0, 200) : undefined
    if (!/^https?:\/\/\S+$/i.test(address)) return Promise.resolve({ address, fields: [] })
    return fetchServerInfo(address, kind, providerId, model)
  })
  ipcMain.handle('engine:chat', (ev, req: ChatRequest) => {
    const wc = ev.sender
    // row 29 (plan 2.6 item 2): the chat request carries the session summary
    // as its own field; main validates and merges it before the provider
    // sees the messages
    void startChat(prepareChat(req), (chunk) => {
      if (!wc.isDestroyed()) wc.send('engine:chunk', chunk)
    })
    return true
  })
  ipcMain.handle('engine:stop', (_ev, requestId: string) => {
    stopChat(requestId)
  })
}
