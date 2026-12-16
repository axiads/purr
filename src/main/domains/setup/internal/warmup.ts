/**
 * Row 70 (partea 3): dupa pornire, purr ruleaza O singura cerere scurta de
 * incalzire si afiseaza viteza masurata (tok/s) in starea de succes. O
 * incalzire care esueze (eroare, timeout, model care nu raspunde) NU esueaza
 * startul: intoarce null si mesajul de done pur si simplu fara viteza.
 *
 * Campurile raspunsului au fost verificate in documentatia motoarelor
 * (2026-12-16):
 * - Ollama, POST /api/generate (docs.ollama.com/api/generate.md, citit
 *   2026-12-16): `eval_count` = "Number of output tokens generated in the
 *   response" (:252-253), `eval_duration` = "Time spent generating tokens in
 *   nanoseconds" (:254-255); request: `options.num_predict` = "Maximum number
 *   of tokens to generate" (:350-351), `stream: false`.
 * - Motoarele OpenAI-compatible (llama.cpp, basalt, vllm, strata):
 *   POST /v1/chat/completions cu `stream: false`; llama.cpp
 *   tools/server/README.md:1617-1628 arata obiectul `usage` din raspuns, cu
 *   `completion_tokens` (OpenAI-compatible, deci si basalt/vllm/strata).
 *   Review row 70: llama.cpp (README.md "Timings and context usage") si
 *   Strata (the Strata README, "`timings` (Strata
 *   extension, llama.cpp style)") intorc si `timings.predicted_per_second`,
 *   viteza de generare masurata de motor, fara timpul promptului si al
 *   retelei; cand exista, ea e viteza afisata. Altfel viteza =
 *   completion_tokens / secunde (timp real al cererii, deci mai mica).
 *   Promptul cere un raspuns de cateva zeci de tokeni: un "ok" de 2 tokeni ar
 *   masura doar latenta.
 */

const WARMUP_PROMPT = 'Count from 1 to 40, separated by spaces.'

export interface WarmUpOptions {
  baseUrl: string
  /** 'ollama' foloseste POST /api/generate; 'openai' POST /v1/chat/completions */
  kind: 'ollama' | 'openai'
  model: string
  apiKey?: string
  /** tokeni de generat (scurt prin definitie); default 64 */
  maxTokens?: number
  /** timeout in ms; default 120 s (modelul se poate incarca inca) */
  timeoutMs?: number
  /** injectabil in teste (fara retea reala) */
  fetchImpl?: typeof fetch
}

function tokensFromOpenAiShape(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  const usage = (body as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') return null
  const n = (usage as { completion_tokens?: unknown }).completion_tokens
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null
}

function engineSpeed(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  const timings = (body as { timings?: unknown }).timings
  if (!timings || typeof timings !== 'object') return null
  const v = (timings as { predicted_per_second?: unknown }).predicted_per_second
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}

function tokensFromOllamaShape(body: unknown): { tokens: number; seconds: number | null } | null {
  if (!body || typeof body !== 'object') return null
  const evalCount = (body as { eval_count?: unknown }).eval_count
  if (typeof evalCount !== 'number' || !Number.isFinite(evalCount) || evalCount <= 0) return null
  const evalDuration = (body as { eval_duration?: unknown }).eval_duration
  const seconds = typeof evalDuration === 'number' && Number.isFinite(evalDuration) && evalDuration > 0
    ? evalDuration / 1e9
    : null
  return { tokens: evalCount, seconds }
}

/**
 * O cerere scurta de incalzire; viteza in tok/s, sau null cand masura nu e
 * posibila (eroare, timeout, raspuns fara statistici). Nu arunca niciodata.
 */
export async function warmUpSpeed(opts: WarmUpOptions): Promise<number | null> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const maxTokens = opts.maxTokens ?? 64
  const timeoutMs = opts.timeoutMs ?? 120_000
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`
  const started = Date.now()
  try {
    const res = await fetchImpl(
      opts.kind === 'ollama' ? `${opts.baseUrl}/api/generate` : `${opts.baseUrl}/v1/chat/completions`,
      {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body:
          opts.kind === 'ollama'
            ? JSON.stringify({ model: opts.model, prompt: WARMUP_PROMPT, stream: false, options: { num_predict: maxTokens } })
            : JSON.stringify({ model: opts.model, messages: [{ role: 'user', content: WARMUP_PROMPT }], max_tokens: maxTokens, stream: false }),
      },
    )
    if (!res.ok) return null
    const body = (await res.json()) as unknown
    const wallSeconds = Math.max(0.001, (Date.now() - started) / 1000)
    if (opts.kind === 'ollama') {
      const stats = tokensFromOllamaShape(body)
      if (!stats) return null
      // eval_duration este timpul de generare (documentat); cand lipseste,
      // timpul real al cererii e cea mai buna masura disponibila
      const seconds = stats.seconds ?? wallSeconds
      return round1(stats.tokens / seconds)
    }
    const measured = engineSpeed(body)
    if (measured !== null) return round1(measured)
    const tokens = tokensFromOpenAiShape(body)
    if (tokens === null) return null
    return round1(tokens / wallSeconds)
  } catch {
    return null
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}