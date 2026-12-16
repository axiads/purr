/**
 * Wire builders and the think splitter (row 13 / model controls design §1.3,
 * §6, §7). Pure module: no I/O, no globals beyond the arguments it receives,
 * so every mapping is unit-testable (scripts/test-model-config.mjs).
 *
 * The renderer's ChatRequest is NOT trusted (row 13 clarification (c)): the
 * builders send only reasoning values inside REASONING_LEVELS (anything else
 * is Auto: the field is not sent) and only sampling / contextWindow values
 * inside the §1.1 ranges, with the same validation as normalizeModelConfig.
 */
import type { ChatRequest, ModelMeta } from '../../../../shared/contracts/providers'
import {
  inNumberRange,
  isReasoningLevel,
  isValidContextWindow,
  sanitizeSampling,
  type ReasoningLevel,
} from '../../../../shared/modelConfig'

/** The OpenAI-compatible field names that count as M5D extras (row 13 (f)). */
const OPENAI_EXTRA_KEYS = [
  'reasoning_effort',
  'chat_template_kwargs',
  'top_p',
  'top_k',
  'min_p',
  'presence_penalty',
  'seed',
  'repetition_penalty',
  'repeat_penalty',
] as const

/** True when the value is a valid legacy temperature: the same 0..2 range as
 *  sampling.temperature (the old field is mapped into it, plan §1.2), so the
 *  untrusted renderer value gets the same validation (clarification (c)). */
function validTemperature(value: unknown): number | undefined {
  return inNumberRange(value, 0, 2) ? value : undefined
}

/** The reasoning level a request asks for, validated; undefined = Auto. */
function validReasoning(req: ChatRequest): ReasoningLevel | undefined {
  return isReasoningLevel(req.reasoning) ? req.reasoning : undefined
}

/**
 * POST /v1/chat/completions body (plan §1.3).
 *
 * Base body, always the same shape as before M5D (row 13 MC6: with no config
 * and Auto it is deep-equal to today's body): model, messages, stream, then
 * max_tokens and temperature, each only when set. Temperature: when both are
 * set, sampling.temperature wins over the legacy ChatRequest.temperature
 * (clarification (e)); the legacy field alone still goes out, as today.
 *
 * With extras: true the M5D fields are added (reasoning_effort +
 * chat_template_kwargs for the reasoning level, the sampling fields under
 * their OpenAI names; the repeat penalty goes as BOTH repetition_penalty and
 * repeat_penalty, §1.3). With extras: false none of them is sent (the 400
 * fallback, row 13 (f) / plan §6). stream_options is never added (row 13 (d):
 * reasoning tokens are reported only when the server's usage carries them).
 */
export function buildOpenAIBody(
  req: ChatRequest,
  messages: unknown[],
  opts: { extras: boolean },
): Record<string, unknown> {
  const body: Record<string, unknown> = { model: req.model, messages, stream: true }
  if (req.maxTokens) body['max_tokens'] = req.maxTokens
  // sampling.temperature wins over the legacy field (clarification (e)); with
  // extras: false the sampling fields are not sent, so the legacy one stands
  const temperature = opts.extras ? validTemperature(req.sampling?.temperature) ?? validTemperature(req.temperature) : validTemperature(req.temperature)
  if (temperature !== undefined) body['temperature'] = temperature
  if (opts.extras) {
    const reasoning = validReasoning(req)
    if (reasoning === 'off') {
      body['reasoning_effort'] = 'none'
      body['chat_template_kwargs'] = { enable_thinking: false }
    } else if (reasoning !== undefined) {
      body['reasoning_effort'] = reasoning
      body['chat_template_kwargs'] = { enable_thinking: true }
    }
    const s = sanitizeSampling(req.sampling)
    if (s.topP !== undefined) body['top_p'] = s.topP
    if (s.topK !== undefined) body['top_k'] = s.topK
    if (s.minP !== undefined) body['min_p'] = s.minP
    if (s.presencePenalty !== undefined) body['presence_penalty'] = s.presencePenalty
    if (s.seed !== undefined) body['seed'] = s.seed
    if (s.repeatPenalty !== undefined) {
      body['repetition_penalty'] = s.repeatPenalty
      body['repeat_penalty'] = s.repeatPenalty
    }
  }
  return body
}

/** True when a built OpenAI body actually carries at least one M5D extra
 *  (row 13 (f): the 400 fallback only applies to requests that carried one). */
export function carriesOpenAIExtras(body: Record<string, unknown>): boolean {
  return OPENAI_EXTRA_KEYS.some((key) => key in body)
}

/** True when the model has no thinking support at all: values exactly [false]
 *  (row 13 clarification (a); plan §7 wins over the §1.3 mapping: think is
 *  never sent for such a model, at any level). */
function ollamaThinkingUnsupported(thinking: ModelMeta['thinking']): boolean {
  const values = thinking?.values
  return Array.isArray(values) && values.length === 1 && values[0] === false
}

/**
 * POST /api/chat body (plan §1.3). One single options object per request
 * (row 13: the old code spread options twice, so the second spread replaced
 * the first and num_predict was lost whenever a temperature was set).
 *
 * think (plan §1.3, clarification (a)): Auto omits the field; a model whose
 * thinking.values is exactly [false] never gets it; off sends false; a level
 * sends the level string when the model's values contain it, true otherwise
 * (no metadata at all: off = false, a level = true, clarification (b)).
 */
export function buildOllamaBody(
  req: ChatRequest,
  messages: unknown[],
  thinking: ModelMeta['thinking'],
): Record<string, unknown> {
  const body: Record<string, unknown> = { model: req.model, messages, stream: true }
  const options: Record<string, unknown> = {}
  if (req.maxTokens) options['num_predict'] = req.maxTokens
  if (isValidContextWindow(req.contextWindow)) options['num_ctx'] = req.contextWindow
  // sampling.temperature wins over the legacy field (clarification (e))
  const temperature = validTemperature(req.sampling?.temperature) ?? validTemperature(req.temperature)
  if (temperature !== undefined) options['temperature'] = temperature
  const s = sanitizeSampling(req.sampling)
  if (s.topP !== undefined) options['top_p'] = s.topP
  if (s.topK !== undefined) options['top_k'] = s.topK
  if (s.minP !== undefined) options['min_p'] = s.minP
  if (s.repeatPenalty !== undefined) options['repeat_penalty'] = s.repeatPenalty
  if (s.presencePenalty !== undefined) options['presence_penalty'] = s.presencePenalty
  if (s.seed !== undefined) options['seed'] = s.seed
  if (Object.keys(options).length > 0) body['options'] = options
  const reasoning = validReasoning(req)
  if (reasoning !== undefined && !ollamaThinkingUnsupported(thinking)) {
    if (reasoning === 'off') body['think'] = false
    else {
      const values = thinking?.values ?? []
      body['think'] = values.includes(reasoning) ? reasoning : true
    }
  }
  return body
}

const OPEN_TAG = '<think>'
const CLOSE_TAG = '</think>'

/** Length of the longest suffix of buf that is a proper prefix of tag: the
 *  part of the buffer held back because a tag may be split across chunks. */
function heldTagLength(buf: string, tag: string): number {
  const max = Math.min(buf.length, tag.length - 1)
  for (let k = max; k >= 1; k--) {
    if (buf.endsWith(tag.slice(0, k))) return k
  }
  return 0
}

/**
 * Splits inline <think>...</think> blocks out of a content stream (plan §7):
 * text outside the tags is content, text inside is reasoning, and a tag split
 * across chunks is held back until it completes or the stream ends. At flush,
 * whatever is held stays in its current mode: an unclosed <think> keeps its
 * remainder as reasoning (§7), a held partial opening tag outside a block is
 * plain content.
 */
export class ThinkSplitter {
  private buf = ''
  private inside = false

  /** Feed a content chunk; returns the safe content / reasoning parts. */
  push(text: string): { content: string; reasoning: string } {
    this.buf += text
    let content = ''
    let reasoning = ''
    for (;;) {
      const tag = this.inside ? CLOSE_TAG : OPEN_TAG
      const idx = this.buf.indexOf(tag)
      if (idx >= 0) {
        const plain = this.buf.slice(0, idx)
        if (this.inside) reasoning += plain
        else content += plain
        this.buf = this.buf.slice(idx + tag.length)
        this.inside = !this.inside
        continue
      }
      const hold = heldTagLength(this.buf, tag)
      const emit = this.buf.slice(0, this.buf.length - hold)
      this.buf = this.buf.slice(this.buf.length - hold)
      if (this.inside) reasoning += emit
      else content += emit
      break
    }
    return { content, reasoning }
  }

  /** End of stream: the held remainder goes to the mode it is in. */
  flush(): { content: string; reasoning: string } {
    const held = this.buf
    this.buf = ''
    return this.inside ? { content: '', reasoning: held } : { content: held, reasoning: '' }
  }
}