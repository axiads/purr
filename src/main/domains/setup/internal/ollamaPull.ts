/* Refactor C2: Ollama model pull/list and the custom-source check, moved verbatim from installers.ts. */
import { Readable } from 'node:stream'
import type { ModelSource } from '../../../../shared/contracts/setup'
import { STRATA_NAME_PATTERN, assertHfSource } from './hfDownload'

/* ================= Ollama: pull (§0.2, §5) ================= */

const OLLAMA_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/

export interface PullEvent {
  status: string
  digest?: string
  total?: number
  completed?: number
}

export interface PullOptions {
  baseUrl: string
  tag: string
  signal: AbortSignal
  onEvent: (ev: PullEvent) => void
}

/**
 * §5 / §0.2: POST /api/pull { model } streaming JSON (application/x-ndjson,
 * docs.ollama.com/api/pull.md: StatusEvent {status, digest, total, completed});
 * progresul vine din completed/total, fazele din status. Cancel = abort-ul
 * cererii (row: server-side behaviour neconfirmat in docs, deci doar client-side;
 * dupa cancel managerul citeste /api/tags). Un rand cu "error" e esecul pull-ului.
 */
export async function pullOllamaModel(opts: PullOptions): Promise<void> {
  const tag = String(opts.tag ?? '').trim()
  if (!OLLAMA_TAG_PATTERN.test(tag)) {
    throw new Error(`Invalid Ollama model tag '${opts.tag}'`)
  }
  opts.signal.throwIfAborted()
  let res: Response
  try {
    res = await fetch(`${opts.baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: tag }),
      signal: opts.signal,
    })
  } catch (e) {
    if (opts.signal.aborted || (e as Error)?.name === 'AbortError') {
      throw Object.assign(new Error('Pull cancelled'), { name: 'AbortError' })
    }
    throw e
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`The Ollama server answered HTTP ${res.status} for the pull of ${tag}`)
  }
  let sawSuccess = false
  const stream = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
  let buf = ''
  try {
    for await (const chunk of stream) {
      buf += String(chunk)
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let ev: unknown
        try {
          ev = JSON.parse(line)
        } catch {
          throw new Error(`The Ollama server sent a line that is not JSON for the pull of ${tag}`)
        }
        const o = (ev ?? {}) as Record<string, unknown>
        if (typeof o['error'] === 'string' && o['error']) {
          throw new Error(`The Ollama pull failed: ${o['error']}`)
        }
        const status = typeof o['status'] === 'string' ? (o['status'] as string) : ''
        if (!status) continue
        opts.onEvent({
          status,
          ...(typeof o['digest'] === 'string' ? { digest: o['digest'] as string } : {}),
          ...(typeof o['total'] === 'number' ? { total: o['total'] as number } : {}),
          ...(typeof o['completed'] === 'number' ? { completed: o['completed'] as number } : {}),
        })
        if (status === 'success') sawSuccess = true
      }
    }
  } catch (e) {
    if (opts.signal.aborted || (e as Error)?.name === 'AbortError') {
      throw Object.assign(new Error('Pull cancelled'), { name: 'AbortError' })
    }
    throw e
  }
  if (!sawSuccess) {
    throw new Error(`The Ollama pull of ${tag} ended without a success event`)
  }
}

/** GET /api/tags dupa un pull oprit: starea partiala afisata de manager (§8). */
export async function listOllamaModels(baseUrl: string, signal?: AbortSignal): Promise<string[]> {
  const res = await fetch(`${baseUrl}/api/tags`, { signal })
  if (!res.ok) throw new Error(`The Ollama server answered HTTP ${res.status} for /api/tags`)
  const data = (await res.json()) as { models?: unknown }
  if (!Array.isArray(data.models)) return []
  return data.models
    .map((m) => (m && typeof m === 'object' && typeof (m as { name?: unknown }).name === 'string' ? ((m as { name: string }).name) : ''))
    .filter((n) => n.length > 0)
}

/** Un ModelSource de intrare validat (folosit de ipc/manager pentru custom). */
export function assertCustomSource(source: ModelSource): void {
  if (!source || typeof source !== 'object') throw new Error('Invalid custom model source')
  if (source.kind === 'ollama') {
    if (!OLLAMA_TAG_PATTERN.test(String(source.tag ?? ''))) throw new Error(`Invalid Ollama tag '${String(source.tag)}'`)
    return
  }
  if (source.kind === 'hf') {
    assertHfSource(String(source.repo ?? ''), String(source.file ?? ''))
    return
  }
  if (source.kind === 'strata') {
    const family = String(source.family ?? '').trim()
    const model = String(source.model ?? '').trim()
    if (!STRATA_NAME_PATTERN.test(family) || !STRATA_NAME_PATTERN.test(model)) {
      throw new Error('Invalid strata model source; family and model must be non-empty names')
    }
    return
  }
  throw new Error('Invalid custom model source')
}
