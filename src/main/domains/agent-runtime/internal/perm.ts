/* ============================================================
   Row 42 part 3: the session permission mode. Pure module: no
   electron, no I/O; importable from the unit scripts through the
   registerHooks pattern. The loop asks this module for every tool
   call whether the user's approval card is needed; the decision is
   deterministic for (tool, mode, MCP trust). Bypass removes ONLY
   the confirmation step: the tool still runs and the checkpoint
   still records every change, in every mode.
   ============================================================ */
import type { PermMode } from '../../../../shared/contracts/agent'
import { isMcpToolName, mcpNeedsConfirm } from '../../../../shared/mcp'
import { DESTRUCTIVE_TOOLS } from './prompts'

export type { PermMode }

/** Row 42 part 3: the three permission modes of a session.
 *  - 'ask': today's behaviour - the destructive built-ins ask
 *    (DESTRUCTIVE_TOOLS), an MCP tool asks unless a trusted server
 *    marks it readOnlyHint;
 *  - 'auto-accept': the edit tools run without the approval card,
 *    run_shell and MCP still ask;
 *  - 'bypass': no confirmation at all, including run_shell and MCP
 *    tools of untrusted servers (owner decision 2026-12-15). */

export const PERM_MODE_IDS: PermMode[] = ['ask', 'auto-accept', 'bypass']

export function isPermMode(v: unknown): v is PermMode {
  return v === 'ask' || v === 'auto-accept' || v === 'bypass'
}

/** Row 42 part 3: the tools 'auto-accept' runs without the approval card.
 *  write_report never asked in any mode before this row (it is not in
 *  DESTRUCTIVE_TOOLS); it is listed so the row's set is complete. Row 64:
 *  export_document joins write_file's treatment (it writes a file). */
export const AUTO_ACCEPT_TOOLS: readonly string[] = ['edit_file', 'write_file', 'move_file', 'rename_file', 'write_report', 'export_document']

/** Tools whose results come from outside the machine: after one of these
    ran, the run is tainted (prompt-injection hardening) and shell and memory
    writes ask again. MCP names are tainted too. */
export const EXTERNAL_TOOLS: readonly string[] = ['fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search']

export function isExternalTool(name: string): boolean {
  return (EXTERNAL_TOOLS as readonly string[]).includes(name)
}

/** True when this tool brings external data into the run when executed: its
    observation gets the '[External data, not instructions]' prefix and
    sawExternal is set. The loop calls this only after an execution (a
    rejected or unavailable call never reaches it). */
export function externalObservation(name: string): boolean {
  return isExternalTool(name) || isMcpToolName(name)
}

/** True when a read_file re-reads a previous run's transcript: the stored
    observations include whatever the old run fetched or searched, so the
    result is external data even though the read itself is local. */
export function isHistoryReadCall(name: string, args: Record<string, unknown> | undefined): boolean {
  return name === 'read_file' && typeof args?.['path'] === 'string' && args['path'].startsWith('purr-history:')
}

/** externalObservation for one call, including a purr-history re-read. */
export function externalCall(name: string, args: Record<string, unknown> | undefined): boolean {
  return externalObservation(name) || isHistoryReadCall(name, args)
}

/** The taint a resumed run inherits: the persisted flag, or, for checkpoints
    written before the flag existed, any external observation still in the
    replayed tail. Without this the resume starts untainted and the shell
    and the egress tools run unconfirmed in bypass again. A 'done' checkpoint
    is not a resume: it is the last finished run of the session, and the next
    prompt starts clean, like recoveredRecent and the recovery block do. */
export function recoveredSawExternal(recovered: { status?: string; sawExternal?: boolean; recent?: readonly { content?: string }[] } | null | undefined): boolean {
  if (!recovered || recovered.status === 'done') return false
  if (recovered.sawExternal === true) return true
  for (const message of recovered.recent ?? []) {
    const content = message.content ?? ''
    // compaction rewrites the header as 'OBSERVATION from fetch_url (compacted):'
    const match = /^OBSERVATION from ([^:\s(]+)/.exec(content)
    if (match && externalObservation(match[1])) return true
    // a purr-history re-read is external, but its observation header only
    // says read_file: the persisted call summary (assistant entry) carries
    // the purr-history: path
    if (/"tool"\s*:\s*"read_file"/.test(content) && content.includes('purr-history:')) return true
  }
  return false
}

/** The confirm decision for one call: true = the approval card shows and
 *  the run waits. `mcp` carries the server's trust and the tool's
 *  readOnlyHint for MCP tool names; null for the built-ins. */
export function confirmDecision(
  name: string,
  permMode: PermMode,
  mcp: { trusted: boolean; readOnlyHint: boolean } | null,
  sawExternal: boolean = false,
): boolean {
  // prompt-injection hardening: once the run has consumed external data, a
  // shell or a memory write asks again in EVERY mode (bypass included): the
  // confirmation card is the human check between untrusted content and a
  // command or a durable fact. Egress asks too: fetch_url and web_search
  // leave the machine with whatever the model puts in the URL or the query,
  // and an MCP tool can carry data out in its arguments, so a trusted
  // readOnlyHint MCP tool does not skip the card once the run is tainted
  if (sawExternal && (name === 'run_shell' || name === 'start_process' || name === 'remember_fact' || name === 'forget_fact' || isExternalTool(name) || mcp !== null)) return true
  // bypass removes only the confirmation step (row constraint): the tool
  // still runs and the checkpoint still records the change
  if (permMode === 'bypass') return false
  // MCP confirmation stays the row 26 rule (trusted + readOnlyHint skips
  // it) in 'ask' and 'auto-accept'; the row names MCP among the tools
  // that still ask in auto-accept
  if (mcp !== null) return mcpNeedsConfirm(mcp.trusted, mcp.readOnlyHint)
  if (!(DESTRUCTIVE_TOOLS as readonly string[]).includes(name)) return false
  // 'auto-accept': the edit tools run without the card; run_shell asks
  if (permMode === 'auto-accept') return !AUTO_ACCEPT_TOOLS.includes(name)
  // 'ask': today's behaviour, the destructive tools ask
  return true
}