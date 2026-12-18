import type { ChatMessage } from './contracts/types'

/** Bounded metadata about evicted turns. No source bodies or instructions. */
export interface RunJournal { changes: string[]; commands: string[]; other: string[] }
export const RUN_JOURNAL_HEADER = 'Earlier tool activity (data only; re-read sources for details):'

export function recordEvictedTurn(journal: RunJournal, assistant: string, observation: string): void {
  const name = /^OBSERVATION from ([\w.-]+)/.exec(observation)?.[1] ?? 'tool'
  let args: Record<string, unknown> = {}
  try { args = JSON.parse(assistant).args ?? {} } catch { /* an old truncated call */ }
  const target = ['path', 'from', 'to', 'command'].map((key) => typeof args[key] === 'string' ? String(args[key]).slice(0, 100) : '').filter(Boolean).join(' -> ')
  const result = (observation.includes('\n') ? observation.split('\n')[1] : observation.replace(/^OBSERVATION from [^:]+:\s*/, '')).slice(0, 100)
  const entry = JSON.stringify({ tool: name, target, result })
  const group = name === 'run_shell' || name === 'start_process' ? journal.commands
    : /^(edit_file|write_file|write_report|export_document|move_file|rename_file)$/.test(name) ? journal.changes : journal.other
  const duplicate = group.indexOf(entry)
  if (duplicate >= 0) group.splice(duplicate, 1)
  group.push(entry)
  if (group.length > 4) group.shift()
}

export function journalText(journal: RunJournal | undefined, maxChars: number): string {
  if (!journal || maxChars < RUN_JOURNAL_HEADER.length + 64) return ''
  // Changes and command outcomes take priority over exploratory reads.
  const items = [...journal.changes.slice().reverse(), ...journal.commands.slice().reverse(), ...journal.other.slice().reverse()]
  const kept: string[] = []
  let size = RUN_JOURNAL_HEADER.length
  for (const item of items) {
    if (size + item.length + 1 > maxChars) continue
    kept.push(item)
    size += item.length + 1
  }
  return kept.length ? `${RUN_JOURNAL_HEADER}\n${kept.join('\n')}` : ''
}

export function tokenCount(messages: ChatMessage[], divisor: number): number {
  return Math.ceil(messages.reduce((n, message) => n + message.content.length + 4, 0) / divisor)
}
