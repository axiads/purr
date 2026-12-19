/**
 * Provider OpenAI-compatible (llama.cpp server, LM Studio, Basalt etc.).
 * Contract: GET /v1/models -> { data: [{ id }] };
 * POST /v1/chat/completions cu stream: true -> SSE: randuri "data: {json}" si
 * sentinelul "data: [DONE]". Delta-urile vin in choices[0].delta.content;
 * de la row 13, reasoning-ul vine separat in delta.reasoning_content (sau
 * delta.reasoning) si e raportat in ChatChunk.reasoning, niciodata in content.
 * Cand se da apiKey, ambele apeluri trimit "Authorization: Bearer <key>";
 * servere ca Basalt raspund 401 fara ea, serverele locale o ignora.
 * Tok/s: din usage.completion_tokens cand serverul il trimite, altfel estimare
 * wallclock (text/4 tokeni), pentru ca majoritatea serverelor locale nu trimit usage.
 *
 * Row 13 (model controls design §1.3, §6):
 * - body-ul e construit in wire.ts (buildOpenAIBody); fara config si pe Auto e
 *   identic cu cel de dinainte de M5D (MC6);
 * - un server care raspunde HTTP 400 inaintea stream-ului unui request care
 *   purta macar un extra (reasoning_effort / chat_template_kwargs / sampling)
 *   primeste o singura reincercare fara extras (clarificare (f)); providerul e
 *   tinut minte pentru sesiunea aplicatiei (noExtras, stare de modul);
 * - parserul SSE continua sa citeasca dupa chunk-ul cu finish_reason pana la
 *   [DONE] sau la finalul stream-ului, inclusiv buffer-ul ramas, ca un chunk
 *   de usage de la final sa nu se piarda (clarificare (d)); stream_options nu
 *   se trimite niciodata: reasoningTokens se raporteaza doar cand usage-ul
 *   serverului il poarta.
 */
import type { ChatChunk, ChatRequest, ChatStats, ModelMeta } from '../../../../shared/contracts/providers'
import { fetchJson, registerChat, releaseChat } from './types'
import { buildOpenAIBody, carriesOpenAIExtras, ThinkSplitter } from './wire'
// row 52: native tool calls streamed in delta.tool_calls
import { ToolCallAccumulator } from './toolCallDeltas'
import { imageMediaType } from './imageMediaType'
// row 48 part 2/7: the context window and the vision flag the server reports
import { readContextWindow, readVisionInput, type RawModelEntry, type RawProps } from './contextWindow'

interface RawOpenAiModel extends RawModelEntry {}

/** Row 48 part 2: cache per endpoint+model of what the server last reported
    (context window + vision). Every listModels call refreshes it - the engine
    probe and the Connections status probe (row 46) both go through here - and
    a server that stops reporting a window keeps the last known one instead of
    dropping the run back to the 8192 fallback mid-session. */
const contextCache = new Map<string, { contextLength?: number; contextSource?: 'config' | 'server' | 'preset'; vision?: boolean }>()

/** True when the /v1/models entry carries a window field of its own (the
    /props fallback is fetched only when at least one entry lacks all three). */
function entryHasWindowField(entry: RawOpenAiModel): boolean {
  return entry.context_length !== undefined || entry.meta?.n_ctx !== undefined || entry.max_model_len !== undefined
}

/** Modele de la /v1/models. Serverele locale nu expun size/quantizare: raman
    necunoscute. Row 48 part 2: fereastra de context se citite in ordinea
    randului (context_length, meta.n_ctx, max_model_len, /props n_ctx), cu
    cache per endpoint+model; row 48 part 7: vision din
    architecture.input_modalities (Basalt). */
export async function listModels(baseUrl: string, providerId: string, apiKey?: string): Promise<ModelMeta[]> {
  const res = (await fetchJson(`${baseUrl}/v1/models`, 3000, apiKey)) as { data?: RawOpenAiModel[] }
  const entries = (res.data ?? []).filter((m): m is RawOpenAiModel & { id: string } => typeof m.id === 'string' && m.id.length > 0)
  // row 48 part 2: llama.cpp's /props, o data per endpoint, doar cand macar un
  // model nu are un camp de fereastra in intrarea /v1/models; un server care
  // nu are /props nu raspunde, si asta nu este o eroare
  let props: RawProps | undefined
  if (entries.length > 0 && entries.some((e) => !entryHasWindowField(e))) {
    try {
      props = (await fetchJson(`${baseUrl}/props`, 1500, apiKey)) as RawProps
    } catch {
      props = undefined
    }
  }
  return entries.map((m) => {
    const key = `${baseUrl}|${m.id}`
    const reported = readContextWindow(m, props)
    const cached = contextCache.get(key)
    const contextLength = reported ?? cached?.contextLength
    const contextSource: ModelMeta['contextSource'] = reported !== undefined ? 'server' : cached?.contextSource
    const vision = readVisionInput(m)
    contextCache.set(key, {
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(contextSource !== undefined ? { contextSource } : {}),
      ...(vision ? { vision: true } : {}),
    })
    return {
      name: m.id,
      providerId,
      sizeBytes: 0,
      loadedVramBytes: 0,
      ...(contextLength !== undefined && contextSource !== undefined ? { contextLength, contextSource } : {}),
      ...(contextLength !== undefined && contextSource === undefined ? { contextLength } : {}),
      ...(vision ? { vision: true } : {}),
    }
  })
}

/** Provideri care au raspuns 400 extraselor M5D: pentru ei se trimite direct
 *  fara reasoning/sampling extras, cat time traieste modulul (row 13 (f):
 *  "providerul e tinut minte pentru sesiunea aplicatiei"). */
const noExtras = new Set<string>()

interface RawDelta {
  content?: string
  reasoning_content?: string
  reasoning?: string
  tool_calls?: unknown
}

/** Streaming SSE catre /v1/chat/completions; AbortController per requestId. */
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
  let fullText = ''
  let completionTokens = 0
  // row 23: tokenii de prompt reali, doar cand serverul ii raporteaza
  // (usage.prompt_tokens); niciodata estimati (stream_options ramane
  // netrimis, row 13 (d)), deci raman undefined fara usage
  let promptTokens: number | undefined

  // OpenAI vrea imaginile ca content parts cu image_url (data URL)
  const messages: unknown[] = req.messages.map((m, i) => {
    const isLastUser = i === req.messages.length - 1 && m.role === 'user'
    if (isLastUser && req.images?.length) {
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          ...req.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:${imageMediaType(b64)};base64,${b64}` } })),
        ],
      }
    }
    return { role: m.role, content: m.content }
  })

  const post = (body: Record<string, unknown>): Promise<Response> =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })

  // audit 55 F9: kept outside the try so the finally can cancel the body
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const extrasWanted = !noExtras.has(req.providerId)
    const body = buildOpenAIBody(req, messages, { extras: extrasWanted })
    // row 80: a loopback engine is asked for its prompt progress
    // (llama.cpp server README: `return_progress` "Include prompt processing
    // progress in stream mode", read 2026-12-16; Strata ignores unknown
    // fields, the Strata README). The plain body never
    // carries it, so a server that answers 400 gets the retry without it.
    if (req.promptProgress === true && extrasWanted) body['return_progress'] = true
    const plain = buildOpenAIBody(req, messages, { extras: false })
    let res = await post(body)
    // row 13 (f): 400 inaintea stream-ului, pe un request care purta macar un
    // extra -> o singura reincercare fara extras; providerul e tinut minte.
    // "Purta un extra" = body-ul difera de cel fara extras (review-1: si un
    // sampling.temperature singur e un extra, plan §1.3), nu doar cheile din
    // carriesOpenAIExtras.
    if (res.status === 400 && extrasWanted && (carriesOpenAIExtras(body) || JSON.stringify(body) !== JSON.stringify(plain))) {
      noExtras.add(req.providerId)
      // corpul raspunsului 400 nu se citeste: se elibereaza conexiunea
      await res.body?.cancel().catch(() => undefined)
      res = await post(plain)
    }
    if (!res.ok || !res.body) {
      throw new Error(`Engine answered HTTP ${res.status}`)
    }

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    const splitter = new ThinkSplitter()
    const nativeCalls = new ToolCallAccumulator()
    let buf = ''
    let sawDone = false
    let finishReasonSent = false

    const markFirst = (): void => {
      if (!receivedFirst) {
        receivedFirst = true
        firstTokenMs = performance.now() - t0
      }
    }

    // Un rand SSE; intoarce true cand s-a vazut sentinelul [DONE]. Randurile
    // care nu sunt data: (comentariile ": keep-alive") sunt ignorate.
    const handleLine = (raw: string): boolean => {
      const line = raw.trim()
      if (!line.startsWith('data:')) return false
      const payload = line.slice(5).trim()
      if (!payload) return false
      if (payload === '[DONE]') return true
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(payload) as Record<string, unknown>
      } catch {
        return false
      }
      if (obj['error']) {
        const e = obj['error'] as { message?: string } | string
        throw new Error(typeof e === 'string' ? e : (e.message ?? 'engine error'))
      }
      // row 80: llama.cpp's prompt progress ("contained inside
      // prompt_progress with 4 values: total, cache, processed, and
      // time_ms", server README); read where the chunk carries it
      const pp = obj['prompt_progress'] as { total?: unknown; cache?: unknown; processed?: unknown } | undefined
      if (pp && typeof pp === 'object' && typeof pp.total === 'number' && typeof pp.processed === 'number' && pp.total > 0) {
        send({ requestId: req.requestId, done: false, promptProgress: { total: pp.total, cache: typeof pp.cache === 'number' ? pp.cache : 0, processed: pp.processed } })
      }
      const usage = obj['usage'] as
        | { completion_tokens?: number; prompt_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }
        | undefined
      if (typeof usage?.completion_tokens === 'number') completionTokens = usage.completion_tokens
      // row 23: prompt_tokens e citit doar cand serverul il trimite
      if (typeof usage?.prompt_tokens === 'number') promptTokens = usage.prompt_tokens
      // row 13: tokenii de reasoning doar cand serverul ii raporteaza (fara
      // stream_options, clarificare (d)); niciodata estimati
      const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens
      if (typeof reasoningTokens === 'number') {
        send({ requestId: req.requestId, done: false, reasoningTokens })
      }
      const choices = obj['choices'] as Array<{ delta?: RawDelta; finish_reason?: string | null }> | undefined
      const delta = choices?.[0]?.delta
      // reasoning-ul vine separat: delta.reasoning_content (validat) si
      // delta.reasoning (acceptat si el, plan §1.4)
      const rc = delta?.reasoning_content
      const alt = delta?.reasoning
      const reasoningDelta = typeof rc === 'string' && rc.length > 0 ? rc : typeof alt === 'string' ? alt : ''
      if (reasoningDelta) {
        markFirst()
        send({ requestId: req.requestId, done: false, reasoning: reasoningDelta })
      }
      // row 52: a native tool call the server lifted out of the content
      if (delta?.tool_calls !== undefined) {
        markFirst()
        nativeCalls.push(delta.tool_calls)
      }
      const rawContent = delta?.content
      const content = typeof rawContent === 'string' ? rawContent : ''
      if (content) {
        // content-ul trece prin ThinkSplitter: <think> inline iese ca reasoning
        const split = splitter.push(content)
        if (split.reasoning) {
          markFirst()
          send({ requestId: req.requestId, done: false, reasoning: split.reasoning })
        }
        if (split.content) {
          fullText += split.content
          markFirst()
          send({ requestId: req.requestId, done: false, content: split.content })
        }
      }
      const finishReason = choices?.[0]?.finish_reason
      if (!finishReasonSent && typeof finishReason === 'string' && finishReason.length > 0) {
        finishReasonSent = true
        send({
          requestId: req.requestId,
          done: false,
          finishReason: finishReason === 'stop' ? 'stop' : finishReason === 'length' ? 'length' : 'other',
        })
      }
      return false
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (handleLine(line)) {
          sawDone = true
          break
        }
      }
      if (sawDone) break
    }
    // clarificare (d): buffer-ul ramas (ultimul rand fara newline) se proceseaza
    // tot, decoderul se goleste, asa cum un chunk de usage de la final nu se
    // pierde; finish_reason-ul nu mai opreste citirea, ci doar [DONE]/finalul
    buf += decoder.decode()
    // row 85 (F08): a final [DONE] without a trailing newline counts too
    if (!sawDone && buf.trim() && handleLine(buf)) sawDone = true
    // audit 55 F2: neither [DONE] nor a finish_reason arrived - the stream was
    // cut (proxy, gateway, server crash); the partial text stays, the turn
    // ends with an error instead of a clean done
    const truncated = !sawDone && !finishReasonSent
    // §7: un <think> care nu s-a inchis isi pastreaza restul ca reasoning
    const tail = splitter.flush()
    if (tail.reasoning) {
      markFirst()
      send({ requestId: req.requestId, done: false, reasoning: tail.reasoning })
    }
    if (tail.content) {
      fullText += tail.content
      markFirst()
      send({ requestId: req.requestId, done: false, content: tail.content })
    }

    // row 52: the assembled native calls, once, before done (the agent turn
    // maps the first one to purr's JSON call; plain chat ignores the field)
    const calls = nativeCalls.calls()
    if (truncated) throw new Error('The server ended the response early, try again')
    if (calls.length > 0) send({ requestId: req.requestId, done: false, toolCalls: calls })

    const totalMs = performance.now() - t0
    const estTokens = Math.ceil(fullText.length / 4)
    const tokCount = completionTokens || estTokens
    // tok/s e viteza de DECODE: tokenii impartiti la timpul de la primul
    // token, nu la timpul total (citirea promptului nu e generare; aceeasi
    // regula obisnuita: statistica serverului cand exista, altfel output
    // / timp de generare). Fara prim token generat nu exista viteza.
    const decodeMs = firstTokenMs > 0 ? Math.max(totalMs - firstTokenMs, 0) : 0
    const stats: ChatStats = {
      evalCount: tokCount,
      evalDurationNs: 0,
      ttftMs: firstTokenMs,
      totalMs,
      decodeMs,
      tokPerSec: tokCount > 0 && decodeMs > 0 ? tokCount / (decodeMs / 1000) : 0,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
    }
    send({ requestId: req.requestId, done: true, stats })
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
    // audit 55 F9: after [DONE] or an error the rest of the body is never
    // read; cancel it so the connection is released now, not at GC
    if (reader) void reader.cancel().catch(() => undefined)
    releaseChat(req.requestId)
  }
}