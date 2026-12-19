/**
 * Provider Ollama. Contractul vine din documentatia oficiala Ollama
 * (https://github.com/ollama/ollama/blob/main/docs/api.md, descarcata 2026-12-14):
 * - GET  /api/tags  -> { models: [{ name, size, details: { family, parameter_size, quantization_level } }] }
 * - GET  /api/ps    -> { models: [{ name, size_vram }] } (optional; daca nu raspunde, VRAM necunoscut)
 * - POST /api/show  -> { model_info: { "<arch>.context_length": N }, modelfile: "... PARAMETER num_ctx N ...",
 *                        thinking?: { values: (string | boolean)[], default?: string } (row 13) }
 * - POST /api/chat  -> stream NDJSON: { message: { role, content, thinking? }, done: false },
 *    randul final { done: true, done_reason?: "stop" | "length", eval_count, eval_duration, ... };
 *    tok/s = eval_count / eval_duration * 1e9
 *
 * Row 13 (model controls design §1.3, §7):
 * - body-ul e construit in wire.ts (buildOllamaBody), cu UN singur obiect
 *   options (codul vechi facea doua spread-uri de options, al doilea inlocuia
 *   primul si pierdea num_predict cand se seta si temperature);
 * - /api/show aduce metadata de thinking in ModelMeta.thinking si in cache-ul
 *   de modul thinkingCache, cheiat modelKey(providerId, model); streamChat il
 *   citeste (clarificare (b)). Fara metadata: off = false, un nivel = true;
 *   un model cu thinking.values exact [false] nu prinde think la niciun
 *   nivel (clarificare (a), §7 bate maparea din §1.3);
 * - message.thinking e raportat in ChatChunk.reasoning, separat de content;
 *   content-ul trece prin ThinkSplitter; done_reason devine finishReason.
 */
import type { ChatChunk, ChatRequest, ChatStats, ModelMeta } from '../../../../shared/contracts/providers'
import { isValidContextWindow, modelKey, ollamaContextWindow } from '../../../../shared/modelConfig'
import { fetchJson, registerChat, releaseChat, PROBE_TIMEOUT_MS } from './types'
import { buildOllamaBody, ThinkSplitter } from './wire'

interface RawOllamaModel {
  name?: string
  size?: number
  details?: {
    family?: string
    parameter_size?: string
    quantization_level?: string
  }
}

interface RawPsModel {
  name?: string
  size_vram?: number
}

interface RawShow {
  model_info?: Record<string, unknown>
  modelfile?: string
  thinking?: { values?: unknown; default?: unknown }
  /** row 48 part 7: Ollama raporteaza capacitatile modelului aici; 'vision'
      insemana ca modelul prinde imaginile (messages[].images). */
  capabilities?: unknown
}

/** Context length din /api/show: cheia *.context_length sau PARAMETER num_ctx din modelfile. */
function contextLengthFromShow(show: RawShow): number | undefined {
  for (const [key, value] of Object.entries(show.model_info ?? {})) {
    if (key.endsWith('.context_length') && typeof value === 'number' && value > 0) return value
  }
  const m = /PARAMETER\s+num_ctx\s+(\d+)/.exec(show.modelfile ?? '')
  if (m) {
    const n = Number.parseInt(m[1], 10)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/** Row 48 part 7: vision din /api/show: capabilities contine 'vision'. */
function visionFromShow(show: RawShow): boolean {
  const caps = Array.isArray(show.capabilities) ? show.capabilities : []
  return caps.some((c) => typeof c === 'string' && c.trim().toLowerCase() === 'vision')
}

/**
 * Metadata de thinking din /api/show (row 13): pastreaza doar intrarile
 * string | boolean din values; fara values utile nu exista metadata (plan §0:
 * "missing = no metadata"), deci undefined.
 */
function thinkingFromShow(show: RawShow): ModelMeta['thinking'] {
  const raw = show.thinking
  if (!raw || typeof raw !== 'object') return undefined
  const values = Array.isArray(raw.values)
    ? raw.values.filter((v): v is string | boolean => typeof v === 'string' || typeof v === 'boolean')
    : []
  if (values.length === 0) return undefined
  const def = typeof raw.default === 'string' ? raw.default : undefined
  return def === undefined ? { values } : { values, default: def }
}

/** Cache de modul (clarificare (b)): metadata de thinking per
 *  modelKey(providerId, model), umplut de listModels (din /api/show), citit
 *  de streamChat. Fara intrare: thinking = undefined, iar buildOllamaBody
 *  mapeaza off = false, un nivel = true. */
const thinkingCache = new Map<string, ModelMeta['thinking']>()

/** Row 56 part 8: the model's own maximum window from /api/show, per
 *  modelKey(providerId, model); null = /api/show answered without one.
 *  Filled by listModels; a streamChat that finds no entry asks /api/show
 *  once itself, so num_ctx is sent on every request. */
const contextMaxCache = new Map<string, number | null>()

/** POST /api/show for one model (short timeout); undefined on any failure. */
async function fetchShow(baseUrl: string, model: string, apiKey?: string): Promise<RawShow | undefined> {
  try {
    const res = await fetch(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, name: model }), // Ollama docs: "model" is the field; "name" kept for older servers
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!res.ok) return undefined
    return (await res.json()) as RawShow
  } catch {
    return undefined
  }
}

/** Row 56 part 8: the num_ctx of one request - the override capped at the
 *  model's maximum, else min(maximum, 32768), else 8192 (shared rule,
 *  ollamaContextWindow). */
async function numCtxFor(baseUrl: string, req: ChatRequest, apiKey?: string): Promise<number> {
  const key = modelKey(req.providerId, req.model)
  if (!contextMaxCache.has(key)) {
    const show = await fetchShow(baseUrl, req.model, apiKey)
    // a failed /api/show is not cached: the next request asks again
    if (show) contextMaxCache.set(key, contextLengthFromShow(show) ?? null)
  }
  const max = contextMaxCache.get(key) ?? undefined
  const override = isValidContextWindow(req.contextWindow) ? req.contextWindow : undefined
  return ollamaContextWindow(override, max).numCtx
}

/** Modele reale de la un server Ollama, cu metadate si context length cand se pot afla.
    Row 33 review-1: apiKey optional, trimis ca Bearer pe /api/tags, /api/ps si
    /api/show, ca un Ollama din spatele unui proxy cu autentificare sa-si
    listeze modelele la fel ca streamChat. */
export async function listModels(baseUrl: string, providerId: string, apiKey?: string): Promise<ModelMeta[]> {
  const auth: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
  const tags = (await fetchJson(`${baseUrl}/api/tags`, 3000, apiKey)) as { models?: RawOllamaModel[] }
  const base: ModelMeta[] = (tags.models ?? [])
    .filter((m): m is RawOllamaModel & { name: string } => typeof m.name === 'string' && m.name.length > 0)
    .map((m) => ({
      name: m.name,
      providerId,
      sizeBytes: typeof m.size === 'number' ? m.size : 0,
      quantization: m.details?.quantization_level ?? undefined,
      family: m.details?.family ?? undefined,
      parameterSize: m.details?.parameter_size ?? undefined,
      loadedVramBytes: 0,
    }))

  // /api/ps optional: modelele incarcate aduc VRAM-ul real folosit
  try {
    const ps = (await fetchJson(`${baseUrl}/api/ps`, 3000, apiKey)) as { models?: RawPsModel[] }
    for (const loaded of ps.models ?? []) {
      const meta = base.find((m) => m.name === loaded.name)
      if (meta && typeof loaded.size_vram === 'number') meta.loadedVramBytes = loaded.size_vram
    }
  } catch {
    // server fara /api/ps: VRAM ramane 0, nu este o eroare
  }

  // /api/show per model (cateva request-uri locale, timeout scurt): context
  // length + metadata de thinking (row 13). Cache-ul providerului se curata
  // inainte, ca modelele eliminate sa nu mai fie tinute minte.
  const prefix = modelKey(providerId, '')
  for (const key of thinkingCache.keys()) {
    if (key.startsWith(prefix)) thinkingCache.delete(key)
  }
  for (const key of contextMaxCache.keys()) {
    if (key.startsWith(prefix)) contextMaxCache.delete(key)
  }
  await Promise.all(
    base.map(async (meta) => {
      try {
        const res = await fetch(`${baseUrl}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...auth },
          body: JSON.stringify({ model: meta.name, name: meta.name }), // "model" per the Ollama API docs; "name" for older servers
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        })
        if (!res.ok) return
        const show = (await res.json()) as RawShow
        const max = contextLengthFromShow(show)
        contextMaxCache.set(modelKey(providerId, meta.name), max ?? null)
        // row 56 part 8: contextLength is the effective auto window
        // min(max, 32768) - the num_ctx purr sends and the loop's budget;
        // contextMax keeps the model's own maximum (an override is capped
        // at it). Row 48 part 2: with a reported window the source is
        // 'server'; without one contextSource stays absent and the budget
        // error names the cause.
        if (max !== undefined) {
          meta.contextMax = max
          meta.contextLength = ollamaContextWindow(undefined, max).numCtx
          meta.contextSource = 'server'
        } else {
          meta.contextLength = undefined
          meta.contextSource = undefined
        }
        // row 48 part 7: vision din capabilities
        if (visionFromShow(show)) meta.vision = true
        meta.thinking = thinkingFromShow(show)
        if (meta.thinking) thinkingCache.set(modelKey(providerId, meta.name), meta.thinking)
      } catch {
        meta.contextLength = undefined
        meta.contextSource = undefined
      }
    }),
  )
  return base
}

/** Streaming NDJSON catre /api/chat; un AbortController per requestId.
    Row 33: cand se da apiKey, requestul pleaca cu "Authorization: Bearer
    <key>", la fel ca adapterul OpenAI; serverele locale ignora header-ul,
    un Ollama din spatele unui proxy cu autentificare il cere. */
export async function streamChat(
  baseUrl: string,
  req: ChatRequest,
  send: (chunk: ChatChunk) => void,
  apiKey?: string,
): Promise<void> {
  const ctrl = new AbortController()
  registerChat(req.requestId, ctrl)

  const t0 = performance.now()
  let firstTokenMs = 0
  let receivedFirst = false

  // Ollama prinde imaginile in messages[].images (base64, fara prefix data:)
  const messages = req.messages.map((m, i) => {
    const isLastUser = i === req.messages.length - 1 && m.role === 'user'
    if (isLastUser && req.images?.length) return { role: m.role, content: m.content, images: req.images }
    return { role: m.role, content: m.content }
  })

  const markFirst = (): void => {
    if (!receivedFirst) {
      receivedFirst = true
      firstTokenMs = performance.now() - t0
    }
  }

  // audit 55 F9: the reader lives outside the try, so the finally can cancel
  // the body on every exit (error line, thrown error, early end)
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    // clarificare (b): metadata de thinking citita din cache-ul umplut de
    // listModels; lipsa insemna "fara metadata" (off = false, nivel = true)
    const thinking = thinkingCache.get(modelKey(req.providerId, req.model))
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      // row 56 part 8: num_ctx on every request (override capped at the
      // model's maximum, else min(maximum, 32768), else 8192)
      body: JSON.stringify(buildOllamaBody({ ...req, contextWindow: await numCtxFor(baseUrl, req, apiKey) }, messages, thinking)),
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      throw new Error(`Ollama answered HTTP ${res.status}`)
    }

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    const splitter = new ThinkSplitter()
    let buf = ''
    // audit 55 F1: true once the final done:true line was handled
    let sawDoneLine = false

    // §7: un <think> care nu s-a inchis isi pastreaza restul ca reasoning; un
    // tag partial tinut la final e text normal. Se goleste o singura data.
    let flushed = false
    const flushSplitter = (): void => {
      if (flushed) return
      flushed = true
      const tail = splitter.flush()
      if (tail.reasoning) {
        markFirst()
        send({ requestId: req.requestId, done: false, reasoning: tail.reasoning })
      }
      if (tail.content) {
        markFirst()
        send({ requestId: req.requestId, done: false, content: tail.content })
      }
    }

    // Un rand NDJSON; randurile goale sau care nu parseaza sunt ignorate.
    const handleLine = (raw: string): void => {
      const line = raw.trim()
      if (!line) return
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (typeof obj['error'] === 'string') throw new Error(obj['error'])
      const message = obj['message'] as { content?: string; thinking?: string } | undefined
      // row 13: message.thinking e raportat separat, niciodata amestecat in content
      const thinkingText = typeof message?.thinking === 'string' ? message.thinking : ''
      if (thinkingText) {
        markFirst()
        send({ requestId: req.requestId, done: false, reasoning: thinkingText })
      }
      const rawContent = typeof message?.content === 'string' ? message.content : ''
      if (rawContent) {
        const split = splitter.push(rawContent)
        if (split.reasoning) {
          markFirst()
          send({ requestId: req.requestId, done: false, reasoning: split.reasoning })
        }
        if (split.content) {
          markFirst()
          send({ requestId: req.requestId, done: false, content: split.content })
        }
      }
      if (obj['done'] === true) {
        // review-1: restul tinut de splitter iese INAINTE de chunk-ul done;
        // consumatorii (renderer, bucla agent, memoryExtract) nu mai asculta dupa done
        flushSplitter()
        const evalCount = typeof obj['eval_count'] === 'number' ? (obj['eval_count'] as number) : 0
        const evalDurationNs = typeof obj['eval_duration'] === 'number' ? (obj['eval_duration'] as number) : 0
        const totalMs = performance.now() - t0
        // row 23: prompt_eval_count vine pe acelasi rand final done, langa
        // eval_count; e citit doar cand serverul il raporteaza, niciodata estimat
        const promptEvalCount = typeof obj['prompt_eval_count'] === 'number' ? (obj['prompt_eval_count'] as number) : undefined
        const stats: ChatStats = {
          evalCount,
          evalDurationNs,
          ttftMs: firstTokenMs,
          totalMs,
          // timpul de decode al serverului (eval_duration), in ms; cand nu-l
          // raporteaza, restul timpului dupa primul token
          decodeMs: evalDurationNs > 0 ? evalDurationNs / 1e6 : Math.max(totalMs - firstTokenMs, 0),
          tokPerSec: evalDurationNs > 0 ? (evalCount / evalDurationNs) * 1e9 : 0,
          ...(promptEvalCount !== undefined ? { promptTokens: promptEvalCount } : {}),
        }
        // row 13: done_reason devine finishReason pe chunk-ul de done
        const doneReason = obj['done_reason']
        const finishReason =
          doneReason === 'length' ? 'length' : doneReason === 'stop' ? 'stop' : typeof doneReason === 'string' && doneReason ? 'other' : undefined
        sawDoneLine = true
        send({ requestId: req.requestId, done: true, stats, ...(finishReason ? { finishReason } : {}) })
      }
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        handleLine(line)
        if (sawDoneLine) break
      }
      if (sawDoneLine) break
    }
    // acelasi tratament ca la parserul SSE (clarificare (d)): ultimul rand
    // ramas fara newline se proceseaza tot, decoderul se goleste
    if (!sawDoneLine) {
      buf += decoder.decode()
      if (buf.trim()) handleLine(buf)
    }
    // stream terminat fara randul done: restul tinut de splitter tot iese
    flushSplitter()
    // audit 55 F1: a stream that ends without its done line (server restart,
    // proxy cut) is a truncated answer: it ends with an error chunk, so the
    // renderer finalizes and the composer unlocks
    if (!sawDoneLine) throw new Error('Ollama ended the response early, try again')
  } catch (err) {
    if (ctrl.signal.aborted) {
      send({ requestId: req.requestId, done: true, stopped: true })
    } else {
      send({
        requestId: req.requestId,
        done: true,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  } finally {
    // audit 55 F9: the rest of the body is never read; release the connection
    if (reader) void reader.cancel().catch(() => undefined)
    releaseChat(req.requestId)
  }
}