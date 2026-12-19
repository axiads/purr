/* ============================================================
   Row 80 (no silent hangs): the deadlines of a model request and
   the words the run card uses while a run waits. Pure: no node,
   no DOM, so main (streamFor, the loop) and the renderer (the
   run card's waiting line) share one definition.

   Why these numbers (decided by Claude, row 80, to confirm):
   - first token, loopback engine: 10 min. A local engine may load
     the model from disk before its first token (Strata needs
     "about 2 minutes" to load, api-docs strata/README.md
     "Errors"), reads a long prompt slowly on a laptop
     (owner, 2026-12-16: Strata on a Mac at ~18 tok/s took minutes
     on the first message) and serves one request at a time (same
     file, "One slot, one prompt cache"). A prompt-progress chunk
     (llama.cpp return_progress) counts as life and restarts the
     clock. Ten minutes of nothing at all still ends the run.
   - first byte, remote / cloud: 60 s. A cloud API answers its
     headers and first chunk in seconds; a minute of silence is a
     dead connection.
   - idle between chunks: 60 s. Once tokens flow, a minute with no
     chunk at all is a stalled stream (Strata's ': keep-alive'
     comments are not chunks: they never reach the turn, so they
     do not keep a stalled request alive).
   Node's fetch (undici 7.30.2 in Electron 45's Node 24.23.0) has
   its own headersTimeout and bodyTimeout of 300 s by default
   (undici docs/api/Client.md, read 2026-12-16): far above these,
   so purr's own timers always fire first.
   ============================================================ */
import { formatTokSpeed } from './speedText'

export const FIRST_BYTE_TIMEOUT_LOOPBACK_MS = 600_000
export const FIRST_BYTE_TIMEOUT_REMOTE_MS = 60_000
export const STREAM_IDLE_BETWEEN_CHUNKS_MS = 60_000
/** 0.1.4 (owner, macOS, local Strata at 11 tok/s): a local engine may send
    nothing while the model writes a long tool call, because the server
    parses the model's own call format (Strata turns the model's XML call
    into tool_calls) before it streams it. 60 s cut such runs mid-file.
    Local engines get 280 s, just under undici's own 300 s bodyTimeout. */
export const STREAM_IDLE_LOOPBACK_MS = 280_000
/** after this long without a first token the waiting line adds a calm hint */
export const STILL_WAITING_AFTER_MS = 30_000
/** a model request that timed out is sent once more, then the run ends */
export const MODEL_TIMEOUT_RETRIES = 1

export type StreamTimeoutKind = 'first-byte' | 'idle'

/** True for a base URL on this machine (127.0.0.0/8, ::1, localhost). */
export function isLoopbackBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== 'string' || !baseUrl) return false
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** The first-token deadline for a provider base URL. */
export function firstByteTimeoutFor(baseUrl: unknown): number {
  return isLoopbackBaseUrl(baseUrl) ? FIRST_BYTE_TIMEOUT_LOOPBACK_MS : FIRST_BYTE_TIMEOUT_REMOTE_MS
}

/** The silence allowed between chunks for a provider base URL. */
export function idleTimeoutFor(baseUrl: unknown): number {
  return isLoopbackBaseUrl(baseUrl) ? STREAM_IDLE_LOOPBACK_MS : STREAM_IDLE_BETWEEN_CHUNKS_MS
}

/** The terminal error text of a timed-out stream. */
export function streamTimeoutMessage(kind: StreamTimeoutKind, ms: number): string {
  const s = ms / 1000
  const t = s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s < 10 ? Math.round(s * 10) / 10 : Math.round(s)} s`
  return kind === 'first-byte'
    ? `The model timed out: nothing came for ${t} (no first token)`
    : `The model timed out: it stopped sending for ${t} in the middle of its answer`
}

/** Whole seconds, for the waiting line ('25 s'; '2 min 5 s' from 2 minutes). */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 120) return `${s} s`
  return `${Math.floor(s / 60)} min ${s % 60} s`
}

/** What a run waits for right now; the loop's 'wait' events carry it and
    the renderer folds the last one into the run card. */
export interface RunWaitState {
  /** 'reading': the model request is sent and no token came yet (the
      engine reads the prompt, or loads the model); 'generating': tokens
      flow; 'tool': a tool call runs; 'retry': a timed-out request is sent
      again; 'none': nothing to show (the run is between steps) */
  phase: 'reading' | 'generating' | 'tool' | 'retry' | 'none'
  /** epoch ms the phase started (main's clock) */
  since: number
  model?: string
  engine?: string
  /** true for an engine on this machine (the hint differs) */
  local?: boolean
  /** purr's own estimate of the prompt size, in tokens */
  promptTokens?: number
  /** 0..1, only when the engine reports prompt progress (llama.cpp
      return_progress); absent = unknown (indeterminate) */
  progress?: number
  /** generating: tokens so far (estimate) and the live speed */
  tokens?: number
  tokPerSec?: number
  /** tool: the activity row's label without its trailing dots */
  label?: string
}

const fmtInt = (n: number): string => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/** The run card's phase line. Pure (now is a parameter). */
export function waitingLine(w: RunWaitState | null | undefined, now: number): string {
  if (!w || w.phase === 'none') return ''
  const ms = now - w.since
  const t = elapsedText(ms)
  if (w.phase === 'tool') return `${w.label || 'Running a tool'}... ${t}`
  if (w.phase === 'generating') {
    const parts = [`Writing... ${t}`]
    if (typeof w.tokPerSec === 'number' && w.tokPerSec > 0) parts.push(`${formatTokSpeed(w.tokPerSec)} tok/s`)
    if (typeof w.tokens === 'number' && w.tokens > 0) parts.push(`${fmtInt(w.tokens)} tok`)
    return parts.join(' · ')
  }
  const size = typeof w.promptTokens === 'number' && w.promptTokens > 0 ? ` (${fmtInt(w.promptTokens)} tokens)` : ''
  const lead = w.phase === 'retry' ? `No answer yet, asking the model again${size}...` : `Reading your request${size}...`
  const pct = typeof w.progress === 'number' && w.progress >= 0 && w.progress <= 1 ? ` ${Math.floor(w.progress * 100)}%,` : ''
  let line = `${lead}${pct} ${t}`
  if (ms >= STILL_WAITING_AFTER_MS) {
    if (w.local) line += ' · Large prompts take a while on this machine.'
    else {
      const who = w.model && w.engine ? `${w.model} on ${w.engine}` : (w.model || w.engine || 'the model')
      line += ` · Still waiting for ${who}.`
    }
  }
  return line
}

/** The tool phase label: the activity row's own '...ing' label without its
    trailing dots ('Searching the web...' -> 'Searching the web'). */
export function toolWaitLabel(label: unknown): string {
  return typeof label === 'string' ? label.replace(/\.\.\.$/, '').trim() : ''
}
