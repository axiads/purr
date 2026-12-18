/** Automatic context planning shared by the runtime and renderer.
 * Output limits remain upper bounds; safety space is separate from the answer. */
export const DEFAULT_CONTEXT_WINDOW = 8192
export const TOKEN_ESTIMATE_DIVISOR = 3.5

export function usableContextWindow(window: number | undefined): number {
  return typeof window === 'number' && Number.isFinite(window) && window > 0
    ? Math.floor(window) : DEFAULT_CONTEXT_WINDOW
}

/** Six percent safety space, capped for large windows and scaled for tiny ones. */
export function contextSafetyTokens(window: number | undefined): number {
  const size = usableContextWindow(window)
  return Math.min(Math.floor(size / 8), 4096, Math.max(256, Math.floor(size / 16)))
}

export function allocateAnswerTokens(window: number | undefined, reserve: number, requested: number, protectedTokens = 0): number {
  if (!Number.isFinite(requested) || requested <= 0) return 0
  const available = Math.max(0, usableContextWindow(window) - (Number.isFinite(reserve) && reserve > 0 ? reserve : 0))
  const input = Number.isFinite(protectedTokens) && protectedTokens > 0 ? protectedTokens : 0
  const target = Math.max(0, Math.min(Math.floor(requested), Math.floor((available - input) / 2)))
  return target < 64 ? 0 : target
}

export interface TokenMessage { role: string; content: string }

export function estimateMessageTokens(messages: readonly TokenMessage[], divisor = TOKEN_ESTIMATE_DIVISOR): number {
  const d = Number.isFinite(divisor) && divisor > 0 ? divisor : TOKEN_ESTIMATE_DIVISOR
  return Math.ceil(messages.reduce((n, message) => n + (typeof message?.content === 'string' ? message.content.length : 0) + 4, 0) / d)
}

/** A server count applies only to the exact request prefix that produced it.
 * Appended messages are estimated. Rewriting, compacting or removing that prefix
 * invalidates the count; it must never be subtracted from a different transcript.
 * Instances belong to one run/model, and summary requests use their own budget. */
export class ContextUsage {
  private prefix: TokenMessage[] = []
  private promptTokens: number | undefined

  record(messages: readonly TokenMessage[], promptTokens: number | undefined): void {
    this.prefix = []
    this.promptTokens = undefined
    if (typeof promptTokens !== 'number' || !Number.isFinite(promptTokens) || promptTokens <= 0) return
    this.prefix = messages.map(({ role, content }) => ({ role, content }))
    this.promptTokens = Math.ceil(promptTokens)
  }

  estimate(messages: readonly TokenMessage[], divisor = TOKEN_ESTIMATE_DIVISOR): number {
    if (this.promptTokens !== undefined && messages.length >= this.prefix.length &&
      this.prefix.every((message, index) => message.role === messages[index].role && message.content === messages[index].content)) {
      return this.promptTokens + estimateMessageTokens(messages.slice(this.prefix.length), divisor)
    }
    return estimateMessageTokens(messages, divisor)
  }
}
