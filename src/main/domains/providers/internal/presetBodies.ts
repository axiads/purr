/* Refactor C2: the pure request-body builders of the OpenAI-family presets (unit-testable), moved verbatim from presetProvider.ts. */
import type { ChatRequest } from '../../../../shared/contracts/providers'
import { inNumberRange, isReasoningLevel, sanitizeSampling, type ReasoningLevel } from '../../../../shared/modelConfig'
import { type ProviderPreset } from '../../../../shared/providerPresets'

/** True when the preset is served by this module (anthropic has its own). */
export function isFamilyPreset(preset: ProviderPreset): boolean {
  return preset === 'openai' || preset === 'deepseek' || preset === 'openrouter'
}

/* ---------------- the pure body builders (unit-testable) ---------------- */

function validTemperature(value: unknown): number | undefined {
  return inNumberRange(value, 0, 2) ? value : undefined
}

function validReasoning(req: ChatRequest): ReasoningLevel | undefined {
  return isReasoningLevel(req.reasoning) ? req.reasoning : undefined
}

/** The OpenAI extra keys a preset body may carry (the 400 fallback rule of
    row 13 (f), applied to the fields THIS preset sends). */
const OPENAI_PRESET_EXTRA_KEYS = ['reasoning_effort', 'temperature', 'top_p'] as const

/**
 * POST {root}/chat/completions for the OpenAI preset (row 51 part 2):
 * {model, messages, stream: true, stream_options: {include_usage: true},
 * max_completion_tokens}; reasoning off -> reasoning_effort 'none',
 * low/medium/high sent as is, Auto omits; temperature and top_p only with
 * reasoning off (the API answers 400 otherwise), never top_k/min_p/repeat/
 * chat_template_kwargs. With extras: false none of the conditional fields
 * is sent (the row 13 (f) fallback).
 */
export function buildOpenAiPresetBody(
  req: ChatRequest,
  messages: unknown[],
  opts: { extras: boolean },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (typeof req.maxTokens === 'number' && Number.isFinite(req.maxTokens) && req.maxTokens > 0) {
    body['max_completion_tokens'] = Math.floor(req.maxTokens)
  }
  if (!opts.extras) return body
  const reasoning = validReasoning(req)
  if (reasoning === 'off') body['reasoning_effort'] = 'none'
  else if (reasoning !== undefined) body['reasoning_effort'] = reasoning
  // temperature and top_p only with reasoning off (400 otherwise)
  if (reasoning === 'off') {
    const temperature = validTemperature(req.sampling?.temperature) ?? validTemperature(req.temperature)
    if (temperature !== undefined) body['temperature'] = temperature
    const s = sanitizeSampling(req.sampling)
    if (s.topP !== undefined) body['top_p'] = s.topP
  }
  return body
}

/** True when a built OpenAI-preset body carries at least one conditional
    field (the row 13 (f) 400 fallback applies to those requests only). */
export function carriesOpenAiPresetExtras(body: Record<string, unknown>): boolean {
  return OPENAI_PRESET_EXTRA_KEYS.some((key) => key in body)
}

/**
 * POST {root}/chat/completions for the DeepSeek preset (row 51 part 4):
 * {model, messages, stream: true, max_tokens}; off -> thinking
 * {type:'disabled'}, low -> reasoning_effort 'low', medium/high ->
 * 'high' (its levels are low/high/max), Auto omits (thinking on, high);
 * temperature/top_p only with thinking off (ignored while thinking),
 * nothing else. purr sends no `tools` field, so reasoning_content is never
 * sent back.
 */
export function buildDeepSeekBody(req: ChatRequest, messages: unknown[]): Record<string, unknown> {
  const body: Record<string, unknown> = { model: req.model, messages, stream: true }
  if (typeof req.maxTokens === 'number' && Number.isFinite(req.maxTokens) && req.maxTokens > 0) {
    body['max_tokens'] = Math.floor(req.maxTokens)
  }
  const reasoning = validReasoning(req)
  if (reasoning === 'off') body['thinking'] = { type: 'disabled' }
  else if (reasoning === 'low') body['reasoning_effort'] = 'low'
  else if (reasoning === 'medium' || reasoning === 'high') body['reasoning_effort'] = 'high'
  // Auto: both omitted (= thinking on, high)
  if (reasoning === 'off') {
    const temperature = validTemperature(req.sampling?.temperature) ?? validTemperature(req.temperature)
    if (temperature !== undefined) body['temperature'] = temperature
    const s = sanitizeSampling(req.sampling)
    if (s.topP !== undefined) body['top_p'] = s.topP
  }
  return body
}

/** The sampling field names the OpenRouter preset may send, by the ChatRequest
    sampling key; a field goes out only when the model's supported_parameters
    lists it (row 51 part 5). */
const OPENROUTER_SAMPLING_NAMES: Array<[keyof ReturnType<typeof sanitizeSampling>, string]> = [
  ['temperature', 'temperature'],
  ['topP', 'top_p'],
  ['topK', 'top_k'],
  ['minP', 'min_p'],
  ['repeatPenalty', 'repetition_penalty'],
  ['presencePenalty', 'presence_penalty'],
  ['seed', 'seed'],
]

/**
 * POST {root}/chat/completions for the OpenRouter preset (row 51 part 5):
 * {model, messages, stream: true, max_tokens}; reasoning {effort} and each
 * sampling field only when the model's supported_parameters lists it
 * ('reasoning' for the effort block). An unknown model (the list never
 * arrived) gets neither.
 */
export function buildOpenRouterBody(
  req: ChatRequest,
  messages: unknown[],
  supportedParameters: string[] | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = { model: req.model, messages, stream: true }
  if (typeof req.maxTokens === 'number' && Number.isFinite(req.maxTokens) && req.maxTokens > 0) {
    body['max_tokens'] = Math.floor(req.maxTokens)
  }
  if (!Array.isArray(supportedParameters)) return body
  const lists = (name: string): boolean => supportedParameters.includes(name)
  const reasoning = validReasoning(req)
  if (reasoning !== undefined && lists('reasoning')) {
    body['reasoning'] = { effort: reasoning === 'off' ? 'none' : reasoning }
  }
  const s = sanitizeSampling(req.sampling)
  const temperature = validTemperature(req.sampling?.temperature) ?? validTemperature(req.temperature)
  for (const [key, name] of OPENROUTER_SAMPLING_NAMES) {
    if (!lists(name)) continue
    if (key === 'temperature') {
      if (temperature !== undefined) body['temperature'] = temperature
    } else {
      const value = s[key]
      if (value !== undefined) body[name] = value
    }
  }
  return body
}

/** The reasoning text of an OpenRouter delta: `reasoning_details` (the
    documented shape - an array of parts whose text or summary carries the
    thought) or plain `reasoning` (row 51 part 5). */
export function openRouterReasoningDelta(delta: Record<string, unknown>): string {
  const details = delta['reasoning_details']
  if (Array.isArray(details)) {
    let text = ''
    for (const part of details) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (typeof p['text'] === 'string') text += p['text']
      else if (typeof p['summary'] === 'string') text += p['summary']
    }
    if (text.length > 0) return text
  }
  const alt = delta['reasoning']
  return typeof alt === 'string' ? alt : ''
}
