/* Refactor C2: the port defaults, the api key, free-port search and readiness polling of a local engine, moved verbatim from runner.ts. */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'

/** §1.6: portul de unde incepe cautarea pentru motoarele cu port liber. */
export const LLAMACPP_PORT_START = 8090

/** §1.6 / plan §0.2: default-ul Ollama, doar in productie (testele injectioneaza portul). */
export const OLLAMA_DEFAULT_PORT = 11434

/** §1.7: key aleator pentru serverele pornite de purr (llama.cpp --api-key). */
export function generateApiKey(): string {
  return randomBytes(24).toString('base64url')
}

/* ================= port liber (§1.6, S8) ================= */

export function tryBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true))
    })
  })
}

export interface FreePortOptions {
  /** default: LLAMACPP_PORT_START (8090, §1.6) */
  startPort?: number
  /** cate porturi incercam la maxim; default 200 */
  maxTries?: number
  signal?: AbortSignal
}

/**
 * Un port liber pe 127.0.0.1, de la startPort in sus, sari peste porturile
 * ocupate (EADDRINUSE). Fara port liber: eroare explicita, niciodata un port
 * ghicit. Portul e eliberat inainte de returnare; cineva il poate lua in
 * intretimp (race accepted, ca in §1.6: "skipping ports in use").
 */
export async function findFreePort(opts: FreePortOptions = {}): Promise<number> {
  const start = opts.startPort ?? LLAMACPP_PORT_START
  const maxTries = opts.maxTries ?? 200
  if (!Number.isInteger(start) || start < 1 || start > 65535) {
    throw new Error(`findFreePort needs a start port in 1..65535; got ${String(opts.startPort)}`)
  }
  for (let i = 0; i < maxTries; i++) {
    const port = start + i
    if (port > 65535) break
    opts.signal?.throwIfAborted()
    if (await tryBind(port)) return port
  }
  throw new Error(`No free port found for 127.0.0.1 starting at ${start} (${maxTries} ports tried)`)
}

/* ================= readiness (§5: "ready when ... answers") ================= */

export interface ReadyOptions {
  signal?: AbortSignal
  /** default 120000 ms (llama-server poate incarca un model greu) */
  timeoutMs?: number
  /** default 250 ms */
  intervalMs?: number
  /** default: status 2xx (503 = "Loading model", nu e ready) */
  isReady?: (res: Response) => boolean
  /** antete suplimentare pe polling-ul de readiness (ex. Bearer pentru un /v1/models guardat) */
  headers?: Record<string, string>
  /**
   * pe un raspuns ready, si corpul JSON trebuie sa treaca acest test (Basalt:
   * `/health` e ready doar cu `loaded: true`, §5); un corp care nu e JSON sau
   * nu trece = inca nu e ready, polling-ul continua
   */
  readyBody?: (body: unknown) => boolean
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(t)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Poll pe un URL de health pana cand e ready (200) sau pică timeout.
 * 503 (llama-server /health "Loading model", tools/server/README.md) si
 * erorile de conexiune (serverul inca porneste) inseamna "mai incercam".
 * Anulare prin signal -> AbortError.
 */
export async function waitUntilReady(url: string, opts: ReadyOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  const intervalMs = opts.intervalMs ?? 250
  const isReady = opts.isReady ?? ((res: Response) => res.ok)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    opts.signal?.throwIfAborted()
    try {
      const res = await fetch(url, {
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
        ...(opts.headers ? { headers: opts.headers } : {}),
      })
      if (opts.readyBody && isReady(res)) {
        const body: unknown = await res.json().catch(() => undefined)
        if (opts.readyBody(body)) return
      } else {
        await res.body?.cancel().catch(() => undefined)
        if (isReady(res)) return
      }
    } catch (e) {
      // anularea callerului nu se mananca: e AbortError si mai sus
      if (opts.signal?.aborted || (e as Error)?.name === 'AbortError') {
        opts.signal?.throwIfAborted()
        throw Object.assign(new Error('Readiness check cancelled'), { name: 'AbortError' })
      }
      // altfel: serverul nu raspunde (pana porneste) -> polling
    }
    if (Date.now() >= deadline) {
      throw new Error(`The server at ${url} did not become ready within ${Math.round(timeoutMs / 1000)}s`)
    }
    await sleepMs(intervalMs, opts.signal)
  }
}
