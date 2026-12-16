/* ============================================================
   Row 26 (§4.2, §4.3): the session registry. One session per
   enabled stdio server, started lazily at the first agent run
   (or settings view) that needs it and kept while purr runs;
   the audit log <userData>/mcp-audit.log; the status rows the
   settings popover renders. This is the one MCP module that
   imports electron (app.getPath, app.getVersion); the pure
   modules (jsonrpc, stdio, session, validate, result, prompt,
   audit) are what the unit tests import.
   ============================================================ */
import { app } from 'electron'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { McpServerConfig } from '../../../../../shared/settings'
import { MCP_TOOLS_CAP } from '../../../../../shared/settings'
import type { McpRunTool, McpServerStatus, McpTool } from '../../../../../shared/mcp'
import { startSession, type McpEra, type McpSession } from './session'
import { validateMcpArgs } from './validate'
import { mapToolResult } from './result'
import { auditErrorOf, formatAuditEntry } from './audit'
import { mapCallError } from './result'

interface ManagedServer {
  cfg: McpServerConfig
  session: McpSession | null
  /** the in-flight start, shared by concurrent ensure calls */
  starting: Promise<void> | null
  /** cancels the in-flight start (removal, disable, quit): review 26 F2 */
  startAbort: AbortController | null
  tools: McpTool[]
  era: McpEra | null
  error: string | null
}

const managed = new Map<string, ManagedServer>()
/** set once purr quits: no session starts after it (review 26 F3) */
let closing = false

/** Stops whatever the entry runs or is starting: the in-flight start is
    cancelled (startSession shuts its process down) and a live session gets
    the spec shutdown. */
function stopEntry(entry: ManagedServer): Promise<void> {
  entry.startAbort?.abort()
  const s = entry.session
  entry.session = null
  entry.tools = []
  entry.era = null
  const waits: Promise<unknown>[] = []
  if (entry.starting) waits.push(entry.starting)
  if (s) waits.push(s.shutdown())
  return Promise.allSettled(waits).then(() => undefined)
}

/** Row 59 part 1: what a session was started with (main-only values). */
function connectionFingerprint(c: McpServerConfig): string {
  return JSON.stringify([c.transport, c.command ?? '', c.args ?? [], c.env ?? {}, c.url ?? '', c.headers ?? {}])
}

function clientInfo(): { name: string; version: string } {
  return { name: 'purr', version: app.getVersion() }
}

function auditPath(): string {
  return join(app.getPath('userData'), 'mcp-audit.log')
}

/** Serialized so concurrent calls never interleave a half line. An audit
    failure never breaks a run (§5: the audit is best effort on top). */
let auditChain: Promise<unknown> = Promise.resolve()
function audit(server: string, tool: string, argKeys: string[], ok: boolean, error?: string | null): void {
  const line = formatAuditEntry({ time: new Date().toISOString(), server, tool, argKeys, ok, error })
  auditChain = auditChain
    .then(() => appendFile(auditPath(), `${line}\n`, 'utf8'))
    .catch(() => undefined)
}

/** Starts (or keeps) the session of one enabled server (stdio or, row 27,
    http). A failed start leaves error set and no session; the next ensure
    retries (the user may have fixed the command or the URL). A session that
    died after a successful start is replaced on the next ensure: "kept while
    purr runs" means kept while it lives. */
async function ensureServer(entry: ManagedServer): Promise<void> {
  const cfg = entry.cfg
  if (!cfg.enabled || closing) return
  if (entry.session && entry.session.connected()) return
  if (entry.session && !entry.session.connected()) {
    // the server died: drop it so a fresh start can be attempted
    const dead = entry.session
    entry.session = null
    entry.tools = []
    entry.era = null
    void dead.shutdown().catch(() => undefined)
  }
  if (entry.starting) return entry.starting
  entry.error = null
  const ac = new AbortController()
  entry.startAbort = ac
  entry.starting = (async () => {
    try {
      const { session, result } = await startSession({
        signal: ac.signal,
        serverName: cfg.name,
        command: cfg.command ?? '',
        args: cfg.args ?? [],
        env: cfg.env ?? {},
        // row 27 (§4.6): the http transport talks to the configured URL; the
        // stdio fields are ignored when `http` is set
        ...(cfg.transport === 'http' ? { http: { url: cfg.url ?? '', headers: cfg.headers ?? {} } } : {}),
        clientInfo: clientInfo(),
        onToolsChanged: (tools) => {
          entry.tools = tools
        },
      })
      // review 26 (F2): the server was removed, disabled or purr began to
      // quit while the start was in flight - the new process is not kept
      if (ac.signal.aborted || closing || managed.get(cfg.id) !== entry || !entry.cfg.enabled) {
        await session.shutdown()
        return
      }
      entry.session = session
      entry.tools = result.tools
      entry.era = result.era
      entry.error = null
    } catch (err) {
      entry.session = null
      entry.tools = []
      entry.era = null
      entry.error = err instanceof Error ? err.message : String(err)
    } finally {
      entry.starting = null
      if (entry.startAbort === ac) entry.startAbort = null
    }
  })()
  return entry.starting
}

/** Reconciles the registry with the configured servers: removed servers are
    shut down, disabled ones stopped, enabled stdio ones started lazily. */
export async function syncServers(configs: McpServerConfig[]): Promise<void> {
  const byId = new Map(configs.map((c) => [c.id, c]))
  for (const [id, entry] of managed) {
    if (!byId.has(id)) {
      managed.delete(id)
      void stopEntry(entry)
    }
  }
  const starts: Promise<void>[] = []
  for (const cfg of configs) {
    let entry = managed.get(cfg.id)
    if (!entry) {
      entry = { cfg, session: null, starting: null, startAbort: null, tools: [], era: null, error: null }
      managed.set(cfg.id, entry)
    }
    // row 59 part 1: a replaced or removed env / header value (or another
    // command, args or URL) takes effect at once: the running session was
    // started with the old values, so it is stopped and started again
    const prevCfg = entry.cfg
    entry.cfg = cfg
    if (prevCfg !== cfg && connectionFingerprint(prevCfg) !== connectionFingerprint(cfg) && (entry.session || entry.starting)) {
      await stopEntry(entry)
      entry.error = null
    }
    if (!cfg.enabled) {
      entry.error = null
      void stopEntry(entry)
      continue
    }
    const p = ensureServer(entry)
    if (p) starts.push(p)
  }
  await Promise.allSettled(starts)
}

/** The MCP tools of one run (§4.3): every enabled tool of every enabled
    server (per-tool opt-in), capped at MCP_TOOLS_CAP (16) across all
    servers, in config order. Sessions start lazily here. */
export async function getRunTools(configs: McpServerConfig[]): Promise<McpRunTool[]> {
  await syncServers(configs)
  const out: McpRunTool[] = []
  for (const cfg of configs) {
    if (out.length >= MCP_TOOLS_CAP) break
    if (!cfg.enabled) continue
    const enabledTools = cfg.enabledTools ?? []
    if (enabledTools.length === 0) continue
    const entry = managed.get(cfg.id)
    if (!entry?.session || !entry.session.connected()) continue
    for (const t of entry.session.currentTools()) {
      if (out.length >= MCP_TOOLS_CAP) break
      if (!enabledTools.includes(t.name)) continue
      out.push({
        name: `mcp__${cfg.name}__${t.name}`,
        server: cfg.name,
        tool: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        readOnlyHint: t.readOnlyHint,
        trusted: cfg.trusted === true,
      })
    }
  }
  return out
}

/** Finds the managed entry of a run tool (by the server config name). */
function entryFor(runTool: McpRunTool): ManagedServer | undefined {
  for (const entry of managed.values()) {
    if (entry.cfg.name === runTool.server) return entry
  }
  return undefined
}

/**
 * Executes one MCP tool call (§4.3): the structural argument check first
 * (a mismatch never calls the server), then tools/call, then the result
 * mapping. Every attempt is appended to the audit log with the argument
 * KEYS only. Never throws: every outcome is an observation.
 */
export async function executeMcpCall(
  runTool: McpRunTool,
  args: Record<string, unknown>,
  o: { signal?: AbortSignal } = {},
): Promise<{ observation: string; ok: boolean }> {
  const argKeys = Object.keys(args ?? {})
  // 1. structural check: top-level property types + required keys (§4.3)
  const validationError = validateMcpArgs(args ?? {}, runTool.inputSchema)
  if (validationError !== null) {
    audit(runTool.server, runTool.tool, argKeys, false, validationError)
    return { observation: `TOOL ERROR: ${runTool.name}: ${validationError}`, ok: false }
  }
  // 2. the session must be alive (§6: not running -> the exact observation)
  const entry = entryFor(runTool)
  if (!entry?.session || !entry.session.connected()) {
    const notRunning = `MCP server ${runTool.server} is not running`
    audit(runTool.server, runTool.tool, argKeys, false, notRunning)
    return { observation: `TOOL ERROR: ${notRunning}`, ok: false }
  }
  // 3. the call itself
  try {
    const result = await entry.session.callTool(runTool.tool, args ?? {}, o.signal)
    const observation = mapToolResult(result)
    const isError = result !== null && typeof result === 'object'
      && (result as Record<string, unknown>)['isError'] === true
    // review 26 (F4): the tool's own error text may echo argument values, so
    // the audit records only that the tool reported an error
    audit(runTool.server, runTool.tool, argKeys, !isError, isError ? 'the tool reported an error' : null)
    return { observation, ok: !isError }
  } catch (err) {
    const dead = !entry.session.connected()
    // review 26 (F5): the server's error message is cut like any result
    const observation = dead
      ? `TOOL ERROR: MCP server ${runTool.server} is not running`
      : mapCallError(runTool.name, err)
    // review 26 (F4): the audit gets the error's class, never its text
    audit(runTool.server, runTool.tool, argKeys, false, dead ? `MCP server ${runTool.server} is not running` : auditErrorOf(err))
    return { observation, ok: false }
  }
}

/** Audits a call the user rejected at the confirm box (never reached the
    server; the audit still records the attempt, keys only). */
export function auditMcpRejected(runTool: McpRunTool, args: Record<string, unknown>): void {
  audit(runTool.server, runTool.tool, Object.keys(args ?? {}), false, 'user rejected')
}

/** The settings rows (§4.4): one per configured server; enabled stdio
    servers are started (lazily) so the dot, the tool list and the log are
    real. */
export async function getStatus(configs: McpServerConfig[]): Promise<McpServerStatus[]> {
  await syncServers(configs)
  return configs.map((cfg) => {
    const entry = managed.get(cfg.id)
    const session = entry?.session ?? null
    return {
      id: cfg.id,
      name: cfg.name,
      transport: cfg.transport,
      enabled: cfg.enabled === true,
      trusted: cfg.trusted === true,
      connected: session !== null && session.connected(),
      error: entry?.error ?? null,
      era: entry?.era ?? null,
      tools: (session?.currentTools() ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        readOnlyHint: t.readOnlyHint,
      })),
      log: session ? session.logLines() : [],
    }
  })
}

/** Quit (review 26 F3): no session starts any more, every start in flight is
    cancelled (its process shut down) and every live session gets the spec
    shutdown (close stdin, 2 s, SIGTERM, 2 s, SIGKILL). index.ts holds the
    quit until this settles, so no MCP process outlives purr. */
export async function shutdownAll(): Promise<void> {
  closing = true
  const entries = [...managed.values()]
  managed.clear()
  await Promise.allSettled(entries.map((e) => stopEntry(e)))
}

/** True while some MCP server process may be alive (a session or a start in
    flight): the quit path waits for shutdownAll only then. */
export function hasLiveServers(): boolean {
  for (const e of managed.values()) if (e.session || e.starting) return true
  return false
}
