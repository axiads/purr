/**
 * Chunker de context: buget din contextLength-ul modelului, estimare de
 * tokeni chars/divisor, ranking dupa nume de fisier vs prompt, apoi dupa
 * recenta. Nu depaseste niciodata bugetul; ce nu incape ajunge in `omitted`
 * ca UI-ul sa poata spune ce a ramas in afara contextului.
 *
 * Modul e pur (fara node/electron): e importat si de renderer (buildFileContext)
 * si de testele din scripts/test-parsers.mjs: o singura definitie pentru
 * una si aceeasi logica, folosita de ambele side-uri.
 */

export interface DocChunk {
  name: string
  text: string
}

export interface ChunkOptions {
  /** textul promptului curent, pentru ranking dupa nume de fisier */
  prompt?: string
  /** contextLength-ul modelului selectat (tokeni); lipsa -> DEFAULT_CONTEXT_TOKENS */
  contextLength?: number
  /** rezervă pentru system + output (tokeni) */
  reserveTokens?: number
  /** impartitor pentru estimarea chars -> tokeni (configurabil, vezi riscul CJK din plan) */
  divisor?: number
}

export interface ChunkResult {
  /** bucati in ordinea rankingului, fiecare formatata "--- nume ---\ntext" */
  parts: string[]
  /** numele fișierelor care nu au incapeut in buget */
  omitted: string[]
}

export const DEFAULT_CONTEXT_TOKENS = 4096
export const DEFAULT_RESERVE_TOKENS = 1024
export const DEFAULT_DIVISOR = 4
/** marja de siguranta de 20% ceruta de plan (estimarea chars/4 e gresita pentru CJK/cod) */
export const SAFETY_MARGIN = 0.8

export function estimateTokens(text: string, divisor: number = DEFAULT_DIVISOR): number {
  return Math.ceil(text.length / divisor)
}

export function chunkDocuments(chunks: DocChunk[], opts: ChunkOptions): ChunkResult {
  const reserve = opts.reserveTokens ?? DEFAULT_RESERVE_TOKENS
  const divisor = opts.divisor && opts.divisor > 0 ? opts.divisor : DEFAULT_DIVISOR
  const contextLength = opts.contextLength ?? DEFAULT_CONTEXT_TOKENS
  const budget = Math.max(0, Math.floor((contextLength - reserve) * SAFETY_MARGIN))

  // ranking: scor dupa numele fisierului gasit in prompt, apoi recenta (index mai mare = mai recent)
  const prompt = (opts.prompt ?? '').toLowerCase()
  const ranked = chunks
    .map((c, index) => ({ c, index, score: matchScore(prompt, c.name) }))
    .sort((a, b) => b.score - a.score || b.index - a.index)

  const parts: string[] = []
  const omitted: string[] = []
  let remaining = budget
  for (const { c } of ranked) {
    const tokens = estimateTokens(c.text, divisor)
    // bucatile se include doar intregi: una taiata arbitrar ar minti utilizatorul
    if (tokens <= remaining) {
      remaining -= tokens
      parts.push(`--- ${c.name} ---\n${c.text}`)
    } else {
      omitted.push(c.name)
    }
  }
  return { parts, omitted }
}

function matchScore(prompt: string, name: string): number {
  if (!prompt) return 0
  const lower = name.toLowerCase()
  if (prompt.includes(lower)) return 2
  const stem = lower.replace(/\.[^.]+$/, '')
  if (stem.length >= 3 && prompt.includes(stem)) return 1
  return 0
}
