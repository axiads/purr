/**
 * Row 51 part 6: the ONE mapper that turns a provider failure into plain
 * words. The rule order is fixed by the row: the HTTP status first, then the
 * error type/code, never the message text (the message is quoted only by the
 * 400/422 rule, which the row itself writes as 'Request rejected: <provider
 * message>'). Used by every preset adapter (openai, anthropic, deepseek,
 * openrouter) for HTTP errors, mid-stream error events and network failures;
 * the pre-row-51 local kinds keep their own error text untouched.
 */

export interface ProviderErrorInput {
  /** the HTTP status; null for a mid-stream error event or a network failure */
  status: number | null
  /** error.type (Anthropic, OpenAI) when the body carries one */
  errorType?: string
  /** error.code (OpenRouter, OpenAI): a string or an HTTP-like number */
  errorCode?: string | number
  /** the provider's own message; quoted only by the 400/422 rule */
  message?: string
  /** Retry-After in seconds, when the server sent it (the 429 rule) */
  retryAfterSec?: number
  /** the model id, for the 'Model not found' rule */
  model?: string
  /** the provider display name for the unavailable/overloaded rule */
  providerName: string
  /** true when the request timed out (a 408 or the client's own timeout) */
  timedOut?: boolean
}

/** The credit rule's codes: 'insufficient_quota' and the billing codes
    (row 51 part 6: "OpenAI 429 insufficient_quota/billing codes"). */
function isCreditCode(code: string): boolean {
  return code.includes('quota') || code.includes('billing') || code.includes('insufficient_funds')
}

function isNotFoundCode(code: string): boolean {
  return code.includes('not_found') || code === 'model_not_found'
}

function isOverloadedCode(code: string): boolean {
  return code.includes('overloaded') || code.includes('server_error') || code === '529'
}

function isRateCode(code: string): boolean {
  return code.includes('rate_limit') || code.includes('ratelimit') || code === '429'
}

/**
 * Maps one provider failure to the row's sentence. `status` decides first;
 * a mid-stream error with no HTTP status maps through its type/code (an
 * HTTP-like numeric code, e.g. OpenRouter's mid-stream `error.code`, is
 * read as a status - "mapped like an HTTP error", row 51 part 5). A network
 * failure that is not a timeout reads as unavailable: the row's vocabulary
 * has no separate 'unreachable' sentence for the chat path.
 */
export function mapProviderError(input: ProviderErrorInput): string {
  const type = (input.errorType ?? '').toLowerCase()
  const rawCode = input.errorCode
  const code = rawCode === undefined ? '' : String(rawCode).toLowerCase()
  let status = input.status
  if (status === null && typeof rawCode === 'number' && rawCode >= 100 && rawCode <= 599) {
    status = rawCode
  }
  if (input.timedOut || status === 408) return 'The provider timed out'
  if (status === 401 || type === 'authentication_error' || code === 'invalid_api_key') return 'Key rejected'
  if (status === 403) return 'This key is not allowed to use this model'
  if (status === 402 || code === '402' || isCreditCode(code)) return 'No credit left on this account'
  if (status === 404 || isNotFoundCode(code) || isNotFoundCode(type)) {
    return `Model not found: ${input.model ?? 'unknown'}`
  }
  if (status === 429 || isRateCode(code) || type === 'rate_limit_error') {
    if (isCreditCode(code)) return 'No credit left on this account'
    const n = input.retryAfterSec
    return n !== undefined && Number.isFinite(n) && n > 0 ? `Rate limited, try again in ${Math.ceil(n)} s` : 'Rate limited, try again'
  }
  if (status === 400 || status === 422) {
    const msg = typeof input.message === 'string' ? input.message.trim() : ''
    return msg ? `Request rejected: ${msg}` : 'Request rejected'
  }
  if (status === 500 || status === 502 || status === 503 || status === 529 || isOverloadedCode(code) || type === 'overloaded_error') {
    // the caller's provider name when it has one, plain words when it does not
    const who = typeof input.providerName === 'string' && input.providerName.length > 0 ? input.providerName : 'The provider'
    return `${who} is unavailable or overloaded, try again`
  }
  if (status !== null) return `The provider answered HTTP ${status}`
  // no status and no rule above matched: a mid-stream error the row does not
  // name. The invalid-request family quotes its message (the 400 rule's shape);
  // anything else says the response ended early.
  if (type.includes('invalid_request') || code.includes('invalid_request')) {
    const msg = typeof input.message === 'string' ? input.message.trim() : ''
    return msg ? `Request rejected: ${msg}` : 'Request rejected'
  }
  const who = typeof input.providerName === 'string' && input.providerName.length > 0 ? input.providerName : 'The provider'
  return `${who} ended the response early, try again`
}