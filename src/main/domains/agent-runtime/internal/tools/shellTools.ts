/* Refactor C2: run_shell and the background process tools, moved verbatim from tools.ts. */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TRUNCATION_MARKER } from '../../../../../shared/truncate'
import { argvProtectedHit, assertShellArgv, tokenizeCommand, type ContainmentContext } from '../../../safety/index'
import { type RunCheckpoint } from '../../../safety/index'
import { LOG_MAX_LINES, processRegistry } from '../processes'
import { detachForTree, killTree, planOptions, planSpawn } from '../../../../lib/osCommand'
import { RUN_SHELL_MAX_OUTPUT_BYTES, RUN_SHELL_TIMEOUT_MS, type ToolResult } from './common'

/** Row 62 review: the skill folders the run may name in a command (global
    skills live in purr's userData, a protected folder). */
function enabledSkillDirs(ctx: ContainmentContext): string[] {
  return (ctx.skills ?? []).filter((s) => s.enabled).map((s) => s.dir)
}

/* ---------------- row 05: run_shell ---------------- */
/* One command line, tokenized WITHOUT a shell (tokenizeCommand in guards.ts,
   checked-before-launch (b)) and spawned with shell:false, cwd always the
   session's work folder. ; | && $() and backticks have no special meaning:
   they arrive as literal argv entries, so injection is structurally
   impossible (plan 2.3). Output is the stdout+stderr bytes in arrival order,
   cut at RUN_SHELL_MAX_OUTPUT_BYTES and decoded as UTF-8; the shared
   TRUNCATION_MARKER is appended only when the output was cut
   (checked-before-launch (c)). */

export async function runShell(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  ctx.signal?.throwIfAborted()
  if (!ctx.workFolder) throw new Error('run_shell needs a work folder; none is set')
  const command = typeof args['command'] === 'string' ? args['command'] : ''
  // an empty command or an unterminated quote throws here, BEFORE any spawn:
  // nothing is started and the loop reports the error observation
  const argv = tokenizeCommand(command)
  // row 10 (§4.5 item 5): refused BEFORE any spawn when an argv entry carries
  // a .purr path segment; the model must not reach the undo folder through a
  // shell. ls purr-notes, .purrx/a and notes/purr.md stay allowed.
  // row 25 (addendum 1): the narrow exception for project skill scripts -
  // an entry carrying .purr passes only as a plain path resolving inside a
  // valid, enabled project skill folder of the session's project; every
  // other .purr entry (undo, manifests, anything else) is refused as before.
  assertShellArgv(argv, {
    cwd: ctx.workFolder,
    skillDirs: (ctx.skills ?? []).filter((s) => s.scope === 'project' && s.enabled).map((s) => s.dir),
  })
  // row 62 review: an argument naming a protected folder (~/.ssh, purr's
  // userData, the user's list...) is refused before the spawn, in every
  // permission mode; the run's enabled skill folders stay usable
  const hit = argvProtectedHit(argv, ctx.workFolder, ctx.protectedPaths ?? [], homedir(), enabledSkillDirs(ctx))
  if (hit !== null) throw new Error(`run_shell refused: an argument names a protected folder: ${hit.slice(0, 120)}`)
  // row 78: on Windows a .cmd shim (npm, npx) or a cmd built-in (dir, type)
  // runs through cmd.exe /d /s /c with quoted, cmd-inert arguments only;
  // an argument cmd would interpret is refused here, before any spawn
  const plan = planSpawn(argv, { cwd: ctx.workFolder })
  const child = spawn(plan.file, plan.args, planOptions(plan, {
    cwd: ctx.workFolder,
    shell: false,
    detached: detachForTree(),
    timeout: RUN_SHELL_TIMEOUT_MS,
    // review 1: SIGKILL, so a child that traps SIGTERM cannot outlive the
    // timeout; stdin is closed (EOF), so a command that reads it (sort, cat
    // without a file) ends at once instead of hanging until the timeout
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }))
  // row 78: on Windows the timeout's kill ends only cmd.exe (or the .exe);
  // the program it started would keep the pipes open, so the whole tree is
  // ended with taskkill /t /f just before Node's own timeout fires
  let treeKilled = false
  let aborted = false
  const endTree = (): void => {
    if (child.pid) killTree(child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  }
  const onAbort = (): void => { aborted = true; endTree() }
  ctx.signal?.addEventListener('abort', onAbort, { once: true })
  if (ctx.signal?.aborted) onAbort()
  const treeTimer = setTimeout(() => {
    treeKilled = true
    endTree()
  }, Math.max(0, RUN_SHELL_TIMEOUT_MS - 250))
  const clean = (): void => {
    clearTimeout(treeTimer)
    ctx.signal?.removeEventListener('abort', onAbort)
  }
  // row 10 (§4.5 item 5): markShell is called when the command was spawned,
  // whatever its exit code (a failed command still touched the disk or ran)
  if (checkpoint) checkpoint.markShell()
  // decision (c): collect the Buffers in arrival order and stop appending at
  // the cap; the listeners keep draining so the child never blocks on a full
  // pipe after the cap was reached.
  const chunks: Buffer[] = []
  let totalBytes = 0
  let cut = false
  const collect = (raw: unknown): void => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    if (cut) return
    const room = RUN_SHELL_MAX_OUTPUT_BYTES - totalBytes
    if (chunk.length <= room) {
      chunks.push(chunk)
      totalBytes += chunk.length
      return
    }
    chunks.push(chunk.subarray(0, room))
    totalBytes = RUN_SHELL_MAX_OUTPUT_BYTES
    cut = true
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  return await new Promise<ToolResult>((resolveOuter, rejectOuter) => {
    let settled = false
    child.on('error', (err: Error) => {
      clean()
      if (settled) return
      settled = true
      // the spawn error itself is the observation (command not found etc.)
      rejectOuter(new Error(`run_shell could not start the command: ${err.message}`))
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      clean()
      if (settled) return
      settled = true
      const out = Buffer.concat(chunks).subarray(0, RUN_SHELL_MAX_OUTPUT_BYTES).toString('utf8')
      const text = cut ? out + TRUNCATION_MARKER : out
      const body = text.trim().length > 0 ? text : '(no output)'
      // the 30 s timeout kills the process (SIGKILL); a killed run reports the
      // signal, and names the timeout only when the timeout sent it (review 1)
      const head = aborted
        ? 'run_shell was stopped by the user (the process tree was ended).'
        : treeKilled
        ? `run_shell was stopped by the ${RUN_SHELL_TIMEOUT_MS / 1000}s timeout (the process tree was ended).`
        : signal
        ? signal === 'SIGKILL' && child.killed
          ? `run_shell was killed by signal ${signal} (the ${RUN_SHELL_TIMEOUT_MS / 1000}s timeout).`
          : `run_shell was killed by signal ${signal}.`
        : `run_shell exited with code ${code ?? '?'}.`
      const ok = code === 0 && !signal && !aborted && !treeKilled
      resolveOuter({ ok, executed: true, exitCode: code, observation: `${head}\n${body}`, ...(!ok ? { error: head } : {}) })
    })
  })
}

/* ---------------- row 48 part 6: the process tools ---------------- */
/* start_process carries the run_shell gate (the loop confirms it like
   run_shell: it is in DESTRUCTIVE_TOOLS); process_output and stop_process
   only steer a process THIS session started and never ask. Every tool
   resolves through the registry, which re-runs the tokenizer and the .purr
   argv gate, keeps the cwd inside the work folder and caps 5 processes per
   session. */

export async function startProcessTool(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  if (!ctx.sessionId) throw new Error('start_process needs a session; none is set')
  const command = typeof args['command'] === 'string' ? args['command'] : ''
  const cwdRel = typeof args['cwd'] === 'string' ? args['cwd'] : undefined
  const entry = processRegistry.start({
    sessionId: ctx.sessionId,
    command,
    workFolder: ctx.workFolder ?? '',
    cwdRel,
    // row 62 part 2: the protected folders of the home root travel with the
    // context; a cwd inside one is refused (a project session carries none)
    protectedPaths: ctx.protectedPaths ?? [],
    protectedAllow: enabledSkillDirs(ctx),
    // the run_shell .purr exception context, row 25 addendum 1
    shellExc: {
      cwd: ctx.workFolder,
      skillDirs: (ctx.skills ?? []).filter((s) => s.scope === 'project' && s.enabled).map((s) => s.dir),
    },
  })
  // review row 48 (F3): a started process may write anywhere in the work
  // folder (a scaffolder, a build watcher) exactly like run_shell, so the
  // checkpoint records it the same way: the undo then says it cannot revert
  // what the command did instead of claiming a full revert
  if (checkpoint) checkpoint.markShell()
  // review row 48 (F9): a binary that does not exist leaves no pid; the spawn
  // error arrives on the next tick - report it instead of 'started (pid -1)'
  if (entry.pid <= 0) {
    await new Promise((r) => setTimeout(r, 50))
    const why = entry.lines.find((l) => l.startsWith('[process error:')) ?? '[process error: no process was created]'
    throw new Error(`start_process could not start the command: ${why.replace(/^\[process error: /, '').replace(/\]$/, '')}`)
  }
  return {
    ok: true,
    observation:
      `Process ${entry.id} started (pid ${entry.pid}) in ${entry.cwd}. The command keeps running after this reply.\n` +
      `Command: ${entry.command}\n` +
      `Use process_output with id ${entry.id} to read its log, stop_process to stop it.`,
  }
}

export async function processOutputTool(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (!ctx.sessionId) throw new Error('process_output needs a session; none is set')
  const id = typeof args['id'] === 'string' ? args['id'] : ''
  const entry = processRegistry.get(id)
  // the session scope: one session never reads another session's log
  if (!entry || entry.sessionId !== ctx.sessionId) throw new Error(`process_output refused: unknown process id ${id}`)
  const tail = typeof args['tail'] === 'number' && Number.isFinite(args['tail']) && args['tail'] > 0
    ? Math.min(Math.floor(args['tail']), LOG_MAX_LINES)
    : 40
  const lines = entry.lines.slice(-tail)
  const head = entry.exited
    ? `Process ${entry.id} exited with code ${entry.exitCode ?? '?'}.`
    : `Process ${entry.id} is running (uptime ${Math.max(0, Math.round((Date.now() - entry.startedAt) / 1000))}s).`
  const url = entry.url ? `\nLocal URL: ${entry.url}` : ''
  return { ok: true, observation: `${head}${url}\n${lines.length > 0 ? lines.join('\n') : '(no output yet)'}` }
}

export async function stopProcessTool(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (!ctx.sessionId) throw new Error('stop_process needs a session; none is set')
  const id = typeof args['id'] === 'string' ? args['id'] : ''
  const entry = processRegistry.get(id)
  if (!entry || entry.sessionId !== ctx.sessionId) throw new Error(`stop_process refused: unknown process id ${id}`)
  processRegistry.stop(id)
  return { ok: true, observation: `Process ${entry.id} stopped (${entry.command}).` }
}
