/* owner 2026-12-18: the pure part of the Ctrl/Cmd+G go-to-line bar: the typed
   number is parsed and clamped to the file, the line's start offset and length
   are computed. Kept DOM-free so the jump maths is tested without a window. */

export function parseLineNumber(raw: string, lineCount: number): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const n = Number(trimmed)
  if (!Number.isInteger(n)) return null
  return Math.min(Math.max(n, 1), lineCount)
}

export function lineStartOffset(value: string, line: number): number {
  const lines = value.split('\n')
  let offset = 0
  for (let i = 0; i < line - 1 && i < lines.length; i++) offset += lines[i].length + 1
  return offset
}

export function lineLength(value: string, line: number): number {
  return value.split('\n')[line - 1]?.length ?? 0
}