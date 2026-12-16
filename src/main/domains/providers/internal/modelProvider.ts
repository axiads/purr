/* ============================================================
   Refactor C2: the common ModelProvider interface. Every model
   adapter (Ollama, OpenAI-compatible, Anthropic native, the
   OpenAI-family presets) is exposed through one object of this
   shape, built in streamFor.ts (the only module allowed to touch
   the adapters' streamChat, see the row 33 grep guard in
   scripts/test-provider-auth.mjs). Both methods take the whole
   ProviderInfo, so the endpoint's apiKey always travels with the
   call. The adapters' own functions are unchanged.
   ============================================================ */
import type { ChatChunk, ChatRequest, ModelMeta, ProviderInfo } from '../../../../shared/contracts/providers'

export type ModelProviderId = 'ollama' | 'openai-compatible' | 'anthropic' | 'openai-family-preset'

export interface ModelProvider {
  readonly id: ModelProviderId
  /** the models the connection serves (the same list the engine probe uses) */
  listModels(provider: ProviderInfo): Promise<ModelMeta[]>
  /** streams one chat request; chunks reach `send`, errors arrive as error chunks */
  streamChat(provider: ProviderInfo, req: ChatRequest, send: (chunk: ChatChunk) => void): Promise<void>
}
