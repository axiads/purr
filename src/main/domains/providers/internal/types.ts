/**
 * Interne ale layer-ului de provideri: re-exporturile din contractele
 * partajate + ajutoare de fetch + registrul de AbortControllers.
 * Fara dependinte runtime in afara de built-in-urile node.
 */
import type { ChatRequest, ChatStats, EngineProbeResult, ModelMeta, ProviderInfo } from '../../../../shared/contracts/providers'
import type { ProviderPreset } from '../../../../shared/providerPresets'

export type { ChatRequest, ChatStats, EngineProbeResult, ModelMeta, ProviderInfo }
export type { ChatChunk } from '../../../../shared/contracts/providers'
export type { ChatMessage } from '../../../../shared/contracts/types'

/** Un server local candidat la detectie. */
export interface ProbeCandidate {
  id: string
  baseUrl: string
  label: string
  detected: 'auto' | 'manual'
  /** cheie Bearer optationala (endpoint-uri manuale ca Basalt); absent pe cele deschise */
  apiKey?: string
  /** Row 51: the cloud preset of a manual endpoint; a preset is checked only
      on its models endpoint ("checked before launch" (b)), never on /api/tags,
      a shape probe, /health or /props */
  preset?: ProviderPreset
}

export const PROBE_TIMEOUT_MS = 1500

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ])
}

export async function fetchJson(url: string, timeoutMs = PROBE_TIMEOUT_MS, apiKey?: string): Promise<unknown> {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
  const res = await withTimeout(fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...(headers ? { headers } : {}) }), timeoutMs + 500)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** Trimite un GET si intoarce true cand serverul raspunde cu JSON valid (sonda de forma). */
export async function probeShape(url: string, apiKey?: string): Promise<boolean> {
  return (await probeShapeDetailed(url, apiKey)).ok
}

/** Row 46 part 1: the short offline reasons the Connections cards show. */
export type ProbeFailReason = 'key rejected' | 'unreachable' | 'timeout' | 'not an Ollama/OpenAI server'

export interface ProbeShapeDetail {
  /** true when the server answered with the expected JSON shape */
  ok: boolean
  /** the short reason when not ok; null when ok */
  reason: ProbeFailReason | null
  /** the HTTP status when the server answered at all; null on a network failure */
  status: number | null
}

/**
 * Row 46 part 1: probeShape with the reason. `expected` narrows the shape
 * ('ollama': /api/tags -> {models: []}, 'openai': /v1/models -> {data: []});
 * without it any valid JSON answers ok, which is exactly the old probeShape
 * contract (the engine picker keeps calling probeShape unchanged). The reason
 * rules: 401/403 -> 'key rejected'; a timeout/abort -> 'timeout'; a network
 * failure -> 'unreachable'; a 5xx -> 'unreachable'; a 2xx that is not the
 * expected JSON, or any other 4xx (a 404 on both shapes), -> 'not an
 * Ollama/OpenAI server' (the server answered, it is just not an engine).
 */
export async function probeShapeDetailed(
  url: string,
  apiKey?: string,
  expected?: 'ollama' | 'openai',
): Promise<ProbeShapeDetail> {
  const timeoutMs = PROBE_TIMEOUT_MS
  let res: Response
  try {
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
    res = await withTimeout(
      fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...(headers ? { headers } : {}) }),
      timeoutMs + 500,
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, reason: /timeout|abort/i.test(msg) ? 'timeout' : 'unreachable', status: null }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: 'key rejected', status: res.status }
  }
  if (res.status >= 500) return { ok: false, reason: 'unreachable', status: res.status }
  let body: unknown
  try {
    body = await res.json()
  } catch {
    // answered, but not with JSON: not an engine (or the wrong port)
    return { ok: false, reason: 'not an Ollama/OpenAI server', status: res.status }
  }
  if (!res.ok) {
    // 404/405/... : the server answered, it is just not this engine's API
    return { ok: false, reason: 'not an Ollama/OpenAI server', status: res.status }
  }
  if (expected === 'ollama' && !(body && typeof body === 'object' && Array.isArray((body as { models?: unknown }).models))) {
    return { ok: false, reason: 'not an Ollama/OpenAI server', status: res.status }
  }
  if (expected === 'openai' && !(body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data))) {
    return { ok: false, reason: 'not an Ollama/OpenAI server', status: res.status }
  }
  return { ok: true, reason: null, status: res.status }
}

/* Registrul cererilor active: un AbortController per requestId, comun celor
   doi provideri, ca engine:stop sa poata anula orice request pornit. */
const activeChats = new Map<string, AbortController>()

export function registerChat(requestId: string, ctrl: AbortController): void {
  stopChat(requestId)
  activeChats.set(requestId, ctrl)
}

export function releaseChat(requestId: string): void {
  activeChats.delete(requestId)
}

export function stopChat(requestId: string): void {
  const ctrl = activeChats.get(requestId)
  if (ctrl) {
    ctrl.abort()
    activeChats.delete(requestId)
  }
}