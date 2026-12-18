import { TOKEN_ESTIMATE_DIVISOR } from './contextPolicy'

/* ============================================================
    Context meter (row 23, extensions design §2.1): a pure
    chars -> tokens estimate of what the next request will carry.
    Only shared pure imports: safe for main,
    preload and renderer alike, unit-testable from
    scripts/test-extensions.mjs without a DOM.

    The estimate is corrected by the server when it reports
    prompt tokens (OpenAI usage.prompt_tokens / Ollama
    prompt_eval_count): the correction itself lives in the
    renderer, this module only produces the estimate and the
    count rule both of them share (countTokens), so the hover
    title can name one part (the session summary) without
    re-deriving the chars -> tokens rule.
    ============================================================ */

export interface ContextEstimate {
  /** ResolvedParams.contextWindow (M5D) or the probed value; undefined = unknown */
  windowTokens: number | undefined
  systemTokens: number
  historyTokens: number
  filesTokens: number
  draftTokens: number
  /** Automatic safety space + the allocated answer target */
  reserveTokens: number
  /** system + history + files + draft + reserve */
  totalTokens: number
  /** totalTokens / windowTokens; undefined when the window is unknown */
  ratio: number | undefined
  source: 'estimate' | 'server'
}

/**
 * The shared fallback chars -> tokens rule (default 3.5):
 * characters divided by the divisor, rounded up. A non-positive or non-finite
 * divisor falls back to the automatic estimate instead of producing Infinity/NaN.
 */
export function countTokens(text: string, divisor = TOKEN_ESTIMATE_DIVISOR): number {
  const d = Number.isFinite(divisor) && divisor > 0 ? divisor : TOKEN_ESTIMATE_DIVISOR
  const len = typeof text === 'string' ? text.length : 0
  return Math.ceil(len / d)
}

/**
 * Sums the parts of the next request (plan §2.1 decision 2): every part is
 * counted with countTokens, the reserve is added to the total (it is tokens
 * the request must leave room for), and the ratio needs a usable window:
 * undefined, zero, negative or non-finite windows give no ratio (the UI then
 * shows the token count without a bar, plan §6).
 */
export function estimateContext(
  parts: { system: string; history: string[]; files: string; draft: string },
  divisor: number,
  windowTokens: number | undefined,
  reserveTokens: number,
): ContextEstimate {
  const systemTokens = countTokens(parts?.system ?? '', divisor)
  const historyList = Array.isArray(parts?.history) ? parts.history : []
  const historyTokens = historyList.reduce((n, h) => n + countTokens(h ?? '', divisor), 0)
  const filesTokens = countTokens(parts?.files ?? '', divisor)
  const draftTokens = countTokens(parts?.draft ?? '', divisor)
  const reserve = Number.isFinite(reserveTokens) && reserveTokens > 0 ? Math.floor(reserveTokens) : 0
  const totalTokens = systemTokens + historyTokens + filesTokens + draftTokens + reserve
  const window =
    typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0
      ? windowTokens
      : undefined
  return {
    windowTokens: window,
    systemTokens,
    historyTokens,
    filesTokens,
    draftTokens,
    reserveTokens: reserve,
    totalTokens,
    ratio: window !== undefined ? totalTokens / window : undefined,
    source: 'estimate',
  }
}

/**
 * The composer's token formatting (plan §2.1: `ctx 3.1k / 32k`): below 1000
 * the exact count, above it one decimal with a 'k' suffix, whole thousands
 * without a decimal ('32k'). Negative or non-finite values count as 0.
 */
export function formatTokenCount(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? n : 0
  if (v < 1000) return String(Math.round(v))
  const k = v / 1000
  if (k >= 100) return `${Math.round(k)}k`
  const rounded = Math.round(k * 10) / 10
  return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}k`
}