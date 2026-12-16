/* Electron-free public entry of the providers domain: the adapters, the
   ModelProvider interface and the fetch/probe helpers, without detect.ts (which
   reads the settings store, electron). Safe to load from plain Node and from
   other pure modules; index.ts re-exports the rest of the domain API. */
export { fetchJson, probeShape, PROBE_TIMEOUT_MS, stopChat } from './internal/types'
export { modelProviderFor, streamFor } from './internal/streamFor'
export type { ModelProvider, ModelProviderId } from './internal/modelProvider'
