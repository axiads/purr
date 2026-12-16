/* ============================================================
    Row 48 part 2: reading the context window of an OpenAI-
    compatible server. The budget used to fall back to 8192 -
    1024 - 2048 = 5120 and every long run died on 'Context
    budget exhausted (5385 of 5120)'. The read order is the
    row's: per-model config override (the loop resolves it,
    never this module), then what the server reports:
      1. /v1/models entry: context_length
      2. /v1/models entry: meta.n_ctx
      3. /v1/models entry: max_model_len (vLLM-style builds and
         gateways that surface it on the model entry)
      4. GET /props (llama.cpp server):
         default_generation_settings.n_ctx
    else nothing: the caller falls back to 8192 and the budget
    error names the cause ('the server did not report a context
    window; set it in Settings > Connections > <model>').

    Pure module: no fetch, no electron - the readers take the
    parsed JSON shapes, so the unit tests feed them the exact
    shapes of Basalt, vLLM, llama.cpp and of a server that
    reports nothing.
    ============================================================ */

/** The fallback window when no source reported one (context.ts's
    DEFAULT_CONTEXT_WINDOW lives in the loop's budget; the number is the
    row's 8192). */
export const FALLBACK_CONTEXT_WINDOW = 8192

/** The shapes a /v1/models entry may carry (only the fields this module
    reads; everything else passes through untouched). */
export interface RawModelEntry {
  id?: string
  context_length?: unknown
  max_model_len?: unknown
  meta?: { n_ctx?: unknown } | null
  architecture?: { input_modalities?: unknown } | null
  [key: string]: unknown
}

/** The shape of llama.cpp's GET /props. */
export interface RawProps {
  default_generation_settings?: { n_ctx?: unknown } | null
  [key: string]: unknown
}

/** A positive whole number from a number or a digits-only string. */
function posInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v)
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number.parseInt(v.trim(), 10)
    if (n > 0) return n
  }
  return undefined
}

/**
 * The context window a server reported for one model, in the row's order:
 * context_length, meta.n_ctx, max_model_len, then the /props n_ctx. Undefined
 * when NO source reported one - the caller falls back to 8192 and its budget
 * error must name the cause (row 48 part 2). props is fetched once per
 * endpoint and shared by every model of it.
 */
export function readContextWindow(entry: RawModelEntry | undefined, props: RawProps | undefined): number | undefined {
  return posInt(entry?.context_length)
    ?? posInt(entry?.meta?.n_ctx)
    ?? posInt(entry?.max_model_len)
    ?? posInt(props?.default_generation_settings?.n_ctx)
}

/**
 * Row 48 part 7: whether an OpenAI-compatible model reports image input.
 * Basalt's /v1/models carries architecture.input_modalities (an array like
 * ['text', 'image']); a server that does not report the field is NOT vision
 * (the renderer then warns 'This model cannot see images' and sends nothing
 * hidden). Pure: the parsed entry in, the boolean out.
 */
export function readVisionInput(entry: RawModelEntry | undefined): boolean {
  const mods = entry?.architecture?.input_modalities
  if (!Array.isArray(mods)) return false
  return mods.some((m) => typeof m === 'string' && m.trim().toLowerCase() === 'image')
}