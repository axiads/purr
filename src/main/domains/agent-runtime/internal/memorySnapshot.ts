/* ============================================================
   The frozen per-session memory snapshot (row 88). Map<sessionId,
   {scope, block}>: built at the session's first run in this app
   session and reused for its later runs, so the system prompt
   prefix stays byte-identical between turns and the KV/prefix
   cache of local engines keeps working. A remember_fact in the run
   updates the file, not the block (the tool's observation shows
   the live state). Invalidated for every session when the user
   changes memory in Settings (memory:remove, memory:add IPC);
   agent and background writes do not invalidate it. Dropped on
   session delete; lost on app restart. 2026-12-18: the cache is
   scope-aware - moving the session to another project (or back to
   General) rebuilds the block at its next run, instead of keeping
   the old project's notes until a restart or a Settings change.
   Pure of electron: the unit tests import it directly.
   ============================================================ */
import { factsForScope } from '../../memory/index'
import { formatMemoryBlocks } from '../../../../shared/memory'

const memorySnapshots = new Map<string, { scope: string | null; block: string }>()

/** The frozen block for one session: built from the current memory at the
    session's first run and reused while its scope stays the same. A scope
    change (the session moved to another project, or back to General) rebuilds
    it at the next run; until then the block stays byte-identical (KV cache). */
export function memorySnapshotFor(sessionId: string, scope: string | null): string {
  const cached = memorySnapshots.get(sessionId)
  if (cached !== undefined && cached.scope === scope) return cached.block
  const block = formatMemoryBlocks(factsForScope(scope), scope)
  memorySnapshots.set(sessionId, { scope, block })
  return block
}

/** The user changed memory in Settings - every session's frozen block is
    stale and is rebuilt at its next run. */
export function invalidateMemorySnapshots(): void {
  memorySnapshots.clear()
}

/** The session was deleted - its frozen block goes with it. */
export function dropMemorySnapshot(sessionId: string): void {
  memorySnapshots.delete(sessionId)
}