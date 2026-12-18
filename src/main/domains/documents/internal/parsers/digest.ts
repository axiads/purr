/* ============================================================
    Row 40 (doc follow-ups): the per-document digest the run
    carries on its done event. Pure module: no electron, no I/O,
    importable from scripts/test-code-tools.mjs. Decis de
    Claude: max 600 chars per document (sanitizeHistory cuts at
    1500 per message and 6000 in total, so a 1200-char digest
    would eat the message budget).
    ============================================================ */

/** Decis de Claude (row 40): the digest cap per document. */
export const DOC_DIGEST_MAX_CHARS = 600
/** How many non-empty lines the digest takes from the parsed text. */
const DIGEST_MAX_LINES = 8

/**
 * Builds the one-line digest of a parsed document: the first non-empty
 * lines (headings included as they come), whitespace collapsed, joined with
 * spaces and cut at DOC_DIGEST_MAX_CHARS. Empty or blank text gives ''.
 */
export function buildDocDigest(text: string): string {
  if (typeof text !== 'string') return ''
  const lines: string[] = []
  // Consume only the prefix we need, without allocating every document line.
  const nonEmptyLines = /[^\n]+/g
  let match: RegExpExecArray | null
  while ((match = nonEmptyLines.exec(text)) !== null) {
    const line = match[0].trim().replace(/\s+/g, ' ')
    if (!line) continue
    lines.push(line)
    if (lines.length >= DIGEST_MAX_LINES) break
  }
  const joined = lines.join(' ')
  return joined.length > DOC_DIGEST_MAX_CHARS ? joined.slice(0, DOC_DIGEST_MAX_CHARS) : joined
}