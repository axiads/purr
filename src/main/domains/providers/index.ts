/* Public API of the providers domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { probeEngine } from './internal/detect'
export { streamFor } from './internal/streamFor'
export { stopChat } from './internal/types'
export { modelProviderFor } from './internal/streamFor'
export type { ModelProvider, ModelProviderId } from './internal/modelProvider'
