import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import { writeFileAtomic } from '../../../lib/atomicWrite'
import type { ChatMessage } from '../../../../shared/contracts/types'
import type { UserInstruction, WorkingState } from '../../../../shared/checkpoint'

export interface RunRecovery {
  version: 1
  runId: string
  workFolder: string | null
  modelKey: string
  coveredThrough: string
  instructions: UserInstruction[]
  working: WorkingState
  summary: string | null
  recent?: ChatMessage[]
  status: 'running' | 'done' | 'stopped' | 'error'
  pendingTool?: { name: string; args: Record<string, unknown> }
  /** prompt-injection hardening: an external call (fetch/web/MCP or a
      purr-history re-read) already ran in this run; a resumed run inherits it */
  sawExternal?: boolean
}
export class ContinuityStore {
  readonly runId: string
  private sequence = 0
  private queue: Promise<void> = Promise.resolve()
  private readonly directory: string
  readonly transcriptPath: string
  constructor(sessionId: string, runId: string, root = app.getPath('userData')) {
    this.runId = runId
    this.directory = join(root, 'agent-history', createHash('sha256').update(sessionId).digest('hex'))
    this.transcriptPath = join(this.directory, `${runId}.jsonl`)
  }
  async load(workFolder: string | null): Promise<RunRecovery | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(join(this.directory, 'checkpoint.json'), 'utf8')) as RunRecovery
      if (parsed.version !== 1 || parsed.workFolder !== workFolder || !parsed.working || !Array.isArray(parsed.working.plan) || !Array.isArray(parsed.working.files) || !Array.isArray(parsed.working.checks) || !Array.isArray(parsed.working.skills) || !Array.isArray(parsed.instructions) || !parsed.instructions.every((item) => item && typeof item.id === 'string' && typeof item.text === 'string' && ['user', 'steering'].includes(item.source)) || parsed.recent !== undefined && (!Array.isArray(parsed.recent) || !parsed.recent.every((item) => item && ['assistant', 'user'].includes(item.role) && typeof item.content === 'string'))) return null
      return parsed
    } catch { return null }
  }
  append(type: string, data: unknown): Promise<string> {
    const id = `${this.runId}:${++this.sequence}`
    const serialized = JSON.stringify({ id, type, data, at: Date.now() }) + '\n'
    const write = this.queue.then(async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
      const file = await fs.open(this.transcriptPath, 'a', 0o600)
      try { await file.writeFile(serialized); await file.sync() } finally { await file.close() }
    })
    // one failed write rejects its own caller only; the queue goes on, so a
    // passing EBUSY/ENOSPC does not fail every later append and save
    this.queue = write.catch(() => undefined)
    return write.then(() => id)
  }
  save(value: RunRecovery): Promise<void> {
    const snapshot = JSON.stringify(value)
    const write = this.queue.then(async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
      await writeFileAtomic(join(this.directory, 'checkpoint.json'), snapshot, 0o600)
    })
    this.queue = write.catch(() => undefined)
    return write
  }

}

/** Virtual read_file target, always confined to this session's own records. */
export async function readRunHistory(sessionId: string, reference: string, root = app.getPath('userData')): Promise<string> {
  const match = /^purr-history:(run-[\w-]+)(?::(\d+))?$/.exec(reference)
  if (!match) throw new Error('Invalid run history reference')
  const directory = join(root, 'agent-history', createHash('sha256').update(sessionId).digest('hex'))
  const input = createReadStream(join(directory, `${match[1]}.jsonl`), { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const index: string[] = []
  let damaged = false
  try {
    for await (const line of lines) {
      let event: { id: string; type: string; data?: { observation?: string; call?: { name?: string } } }
      try { event = JSON.parse(line) } catch { damaged = true; continue }
      if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') { damaged = true; continue }
      if (match[2] && event.id === `${match[1]}:${match[2]}`) return event.data?.observation ?? JSON.stringify(event)
      if (!match[2]) index.push(`${event.id} ${event.type} ${event.data?.call?.name ?? ''}`)
    }
  } finally { lines.close(); input.destroy() }
  if (match[2]) throw new Error('Run history event not found')
  return index.join('\n') + (damaged ? '\n[Incomplete or damaged transcript records were omitted.]' : '')
}
