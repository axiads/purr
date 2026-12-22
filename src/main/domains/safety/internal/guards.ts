/* ============================================================
   Guards for the agent loop (M3, implementation design).
   Pure module: only node builtins, importable from
   scripts/test-guards.mjs without electron.

   MAX_TURN_TOKENS is 2048, not the 512 from the plan, per
   the owner's operational adjustment: local models need room to
   emit JSON tables and reports without truncation.
   ============================================================ */
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, readdirSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import type { ModeId, ToolName } from '../../../../shared/contracts/agent'
import { isInternalPath, isPurrSegment } from './checkpoints'
import { isProtectedPath, protectedBelowRoot } from './protectedPaths'

export const MAX_STEPS = 12
export const MAX_TURN_TOKENS = 2048 // owner: 512 truncates local-model tables/reports
export const IDENTICAL_CALL_LIMIT = 3
export const CALL_TIMEOUT_MS = 30_000
/** Row 80: no longer used by the loop. It was a wall-clock cap on every
    model turn and killed slow local engines that were still writing (owner,
    macOS, 2026-12-16); the model deadlines are now the first token and the
    silence between chunks (shared/runWait.ts, enforced in streamFor). Kept
    exported for the old guard test that pins its value. */
export const STEP_TIMEOUT_MS = 120_000

/** All tool names, in schema order; type-checked against the ToolName union.
    Row 09 grew the list from twelve to thirteen (update_plan); row 11 grew it
    to fourteen (web_search); row 25 grew it to sixteen (use_skill,
    read_skill_file); row 40 grew it to nineteen (read_file, search_code,
    write_file - the code-mode tree tools). */
export const ALL_TOOL_NAMES: ToolName[] = [
  'list_files',
  'read_document',
  'search_in_documents',
  'extract_table',
  'move_file',
  'rename_file',
  'write_report',
  'remember_fact',
  'forget_fact',
  // 2026-12-17: the read-only memory listing (every mode, not destructive)
  'list_facts',
  // row 90: the read-only search over earlier sessions (not destructive)
  'search_sessions',
  // row 05: the files-mode shell/edit tools
  'run_shell',
  'edit_file',
  // row 06: the user-gated web fetch tool (every mode)
  'fetch_url',
  // M5C row 09: the dynamic plan tool (every mode, not destructive)
  'update_plan',
  // M5C row 11: the user-gated web search tool (every mode, not destructive)
  'web_search',
  // M5F row 25: the skills tools (every mode, not destructive)
  'use_skill',
  'read_skill_file',
  // row 40: the code-mode tree tools (read_file, search_code, write_file)
  'read_file',
  'search_code',
  'write_file',
  // row 48 part 6: the background process tools (start_process carries the
  // run_shell gate; process_output and stop_process only steer one)
  'start_process',
  'process_output',
  'stop_process',
  // row 62 part 1a: the read-only computer-state tool (every session,
  // folderless included; never destructive, no approval in any mode)
  'system_info',
  // row 63: the three read-only research helpers (every session, gated by
  // the 'Allow web access' toggle like web_search and fetch_url)
  'wikipedia_lookup',
  'github_search',
  'stackoverflow_search',
  // row 64 part 2: the export tool (a real file in the work folder, the
  // write_file gate: it writes)
  'export_document',
]

/**
 * Row 05 (checked-before-launch (b)): the run_shell tokenizer. A quote-aware
 * splitter turns one command line into argv the way a shell would split it,
 * MINUS the shell semantics: ; | && $() and backticks are ordinary
 * characters, so injection payloads arrive as literal arguments (spawn runs
 * with shell:false anyway). Single quotes keep everything literal; double
 * quotes honour backslash escapes for " \ $ ` and newline; outside quotes a
 * backslash escapes the next character. Adjacent quoted/unquoted segments
 * concatenate into one token, and "" on its own is an empty token.
 * Throws on an empty command or an unterminated quote: the caller turns that
 * into the error observation and nothing is spawned.
 * Row 78: on Windows the backslash is the path separator (`type src\a.txt`,
 * `C:\Users\x`), so there it is literal everywhere; only `\"` inside double
 * quotes yields a quote. The POSIX rules above are unchanged.
 * Pure: no I/O, no electron (test-guards.mjs imports it directly).
 */
export function tokenizeCommand(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const win = platform === 'win32'
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('run_shell: the command is empty')
  }
  const argv: string[] = []
  let current = ''
  let started = false // a token has begun (a character or a quote was seen)
  let i = 0
  const n = command.length
  while (i < n) {
    const c = command[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (started) {
        argv.push(current)
        current = ''
        started = false
      }
      i++
      continue
    }
    if (c === "'") {
      // single quotes: everything literal until the next single quote
      started = true
      i++
      let closed = false
      while (i < n) {
        if (command[i] === "'") {
          closed = true
          i++
          break
        }
        current += command[i]
        i++
      }
      if (!closed) throw new Error('run_shell: unterminated single quote in the command')
      continue
    }
    if (c === '"') {
      // double quotes: backslash escapes " \ $ ` and newline, the backslash
      // stays literal before any other character
      started = true
      i++
      let closed = false
      while (i < n) {
        const d = command[i]
        if (d === '"') {
          closed = true
          i++
          break
        }
        if (d === '\\' && i + 1 < n) {
          const e = command[i + 1]
          if (e === '"' || (!win && (e === '\\' || e === '$' || e === '`' || e === '\n'))) {
            current += e
            i += 2
            continue
          }
          current += d
          i++
          continue
        }
        current += d
        i++
      }
      if (!closed) throw new Error('run_shell: unterminated double quote in the command')
      continue
    }
    if (c === '\\' && !win) {
      // outside quotes a backslash escapes the next character; a lone
      // trailing backslash stays literal (row 78: POSIX only)
      started = true
      if (i + 1 < n) {
        current += command[i + 1]
        i += 2
      } else {
        current += '\\'
        i++
      }
      continue
    }
    started = true
    current += c
    i++
  }
  if (started) argv.push(current)
  return argv
}

/**
 * Row 10 (§4.5 item 5): true when an argv entry carries a `.purr` path
 * segment (split on `/` and `\`). Only a segment exactly equal to `.purr`
 * refuses: `purr-notes`, `.purrx/a` and `notes/purr.md` stay allowed (G15's
 * positive control). Pure: no I/O, no electron.
 */
export function argvHasPurrSegment(argv: string[]): boolean {
  // row 10 review: split on every character a file name segment of .purr
  // cannot contain, not only / and \ - an option value (--out=.purr/x) or a
  // script handed to an interpreter (sh -c "rm -rf .purr") carries the
  // segment inside one argv entry
  // row 55 (audit zone 1, F3): segments compare via isPurrSegment (letter
  // case and trailing dots ignored: `.PURR/undo` is `.purr/undo` on a
  // case-insensitive volume)
  return argv.some((entry) => entry.split(/[^A-Za-z0-9._-]+/).some(isPurrSegment))
}

/**
 * Row 25 (extensions design §3, "checked before launch" item 1): the narrow
 * exception to the `.purr` gate for project skill scripts. An argv entry
 * carrying `.purr` passes ONLY when it is a plain path (characters
 * A-Za-z0-9._/- only, no `..` segment) that resolves (against the shell's
 * cwd) inside `<projectRoot>/.purr/skills/<name>/` of a valid, enabled
 * skill of the session's project (skillDirs). Everything else stays
 * refused exactly as today (G15 unchanged, `.purr/undo` never reachable).
 */
export interface ShellPurrException {
  /** the shell's cwd (the session's work folder); relative entries resolve against it */
  cwd: string | null
  /** the absolute dirs of the session project's valid, enabled project skills */
  skillDirs: string[]
}

/** True when one argv entry carries a `.purr` segment (the row 10 rule,
    split on every character a `.purr` file name segment cannot contain). */
function entryHasPurrSegment(entry: string): boolean {
  return entry.split(/[^A-Za-z0-9._-]+/).some(isPurrSegment)
}

/** True when an entry carrying `.purr` is a plain relative-or-absolute
    path with no `..` segment that resolves inside one of the skillDirs. */
function entryIsProjectSkillPath(entry: string, exc: ShellPurrException | undefined): boolean {
  if (!exc || !exc.cwd) return false
  // plain path only: A-Za-z0-9._/- and nothing else (no options, no shell
  // metacharacters, no spaces, no backslashes, no drive colons)
  if (!/^[A-Za-z0-9._/-]+$/.test(entry)) return false
  if (entry.split('/').some((seg) => seg === '..')) return false
  const abs = resolve(exc.cwd, entry)
  const dir = exc.skillDirs.find((d) => isInside(d, abs))
  if (dir === undefined) return false
  // review-1 F1: the lexical check alone let a symlink inside the skill
  // folder (`<skill>/u -> ../../undo`, shipped in a cloned project or made by
  // an earlier confirmed `ln -s`) carry `.purr/skills/<name>/u/manifest.json`
  // into .purr/undo. Every EXISTING segment below the skill dir must be a
  // real directory or file, never a symlink; a path that does not exist yet
  // (an output file) is fine from its first missing segment on.
  return noSymlinkBelow(dir, abs)
}

/** Max entries walked when an exception entry names a directory: a bigger
    tree is refused rather than walked (the gate stays cheap and synchronous). */
const SKILL_TREE_WALK_MAX = 2000

/** True when no existing segment from `root` (excluded) down to `abs` is a
    symlink and, when `abs` is an existing directory, no entry of its subtree
    is a symlink either (a recursive tool - `tar -h`, `grep -R`, `cp -L` -
    would follow it out of the skill folder). Row 40: exported so the code
    mode reuses THE rule (read_file, search_code {path}, edit_file and
    write_file refuse a path whose existing segments below the work folder
    contain a symlink) instead of copying it. Review row 40: the code mode
    passes { subtree: false } - its walk never follows a symlink, so only
    the segments down to `abs` matter; the subtree walk refused any folder
    holding a symlink anywhere (node_modules/.bin) or over 2000 entries. */
export function noSymlinkBelow(root: string, abs: string, opts: { subtree?: boolean } = {}): boolean {
  const rel = abs === root ? '' : abs.slice((root.endsWith(sep) ? root : root + sep).length)
  let current = root
  let st: ReturnType<typeof lstatSync> | undefined
  try {
    st = lstatSync(root)
    if (st.isSymbolicLink()) return false
  } catch {
    return false // the skill dir vanished: no exception
  }
  for (const seg of rel.split(sep).filter((x) => x.length > 0)) {
    current = current + sep + seg
    try {
      st = lstatSync(current)
    } catch {
      return true // the rest does not exist yet: nothing to follow
    }
    if (st.isSymbolicLink()) return false
  }
  if (!st || !st.isDirectory()) return true
  if (opts.subtree === false) return true
  // a directory: its whole subtree must be free of symlinks (bounded walk)
  let seen = 0
  const stack = [current]
  while (stack.length > 0) {
    const d = stack.pop() as string
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return false
    }
    for (const e of entries) {
      if (++seen > SKILL_TREE_WALK_MAX) return false
      if (e.isSymbolicLink()) return false
      if (e.isDirectory()) stack.push(d + sep + e.name)
    }
  }
  return true
}

/**
 * Row 10 (§4.5 item 5): the run_shell gate. Throws before any spawn when an
 * argv entry carries a `.purr` path segment: the model must not reach the
 * undo folder through a shell. The loop turns the throw into the error
 * observation. Row 25 (addendum 1): with an exception context, an entry
 * carrying `.purr` passes when it is a plain path resolving inside a
 * valid, enabled project skill folder; every other `.purr` entry still
 * throws, so `.purr/undo` and every other internal path stay refused.
 *
 * Row 55 (audit zone 1, F2): the gate is LEXICAL. A command that recurses
 * from `.` (`tar -czf x .`, `grep -r . `, `cp -r . dst`) never names the
 * folder and still reaches it; the shell runs with the user's permissions
 * behind the confirmation card by design. The undo side therefore checks
 * each backup's own sha256 before restoring it (undoRun), so a backup
 * changed that way is skipped instead of restored.
 */
export function assertShellArgv(argv: string[], exc?: ShellPurrException): void {
  for (const entry of argv) {
    if (!entryHasPurrSegment(entry)) continue
    if (entryIsProjectSkillPath(entry, exc)) continue
    throw new Error('run_shell refused: purr internal folder')
  }
}

/** Stable serialization: object keys sorted recursively, so {a,b} equals {b,a}. */
export function canonicalArgs(args: Record<string, unknown>): string {
  return JSON.stringify(sortDeep(args))
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (v !== null && typeof v === 'object') {
    const src = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src).sort()) out[k] = sortDeep(src[k])
    return out
  }
  return v
}

/** sha1(name + canonical args): the fingerprint the identical-call guard compares. */
export function callFingerprint(name: string, args: Record<string, unknown>): string {
  return createHash('sha1').update(name + '\n' + canonicalArgs(args)).digest('hex')
}

/** Trips on the fourth consecutive identical call (sha1 fingerprint):
    row 87 item 9c - IDENTICAL_CALL_LIMIT stays 3 (the three identical calls
    are allowed, their observations go back to the model), the run ends at
    the 4th one, with the loop's message naming the call. */
export class IdenticalCallGuard {
  private last: string | null = null
  private count = 0

  observe(name: string, args: Record<string, unknown>): { tripped: boolean; count: number } {
    const fp = callFingerprint(name, args)
    if (fp === this.last) this.count += 1
    else {
      this.last = fp
      this.count = 1
    }
    return { tripped: this.count > IDENTICAL_CALL_LIMIT, count: this.count }
  }
}

export interface ContainmentContext {
  /** Cancels foreground tools owned by this invocation. */
  signal?: AbortSignal
  workFolder: string | null
  attachedFiles: string[]
  /** row 48 part 6: the run's session id, passed by loop.ts. start_process
      registers its process under it (cap 5 per session, the strip lists it);
      process_output and stop_process only steer a process of THIS session.
      Absent in old callers: the process tools then refuse. */
  sessionId?: string
  /** row 40: the run's mode, passed by loop.ts - executeTool does not know
      it otherwise. The code-mode tools read it (edit_file accepts any text
      file only in code mode; the symlink refusals of read_file, search_code,
      edit_file and write_file apply in code mode). Absent in old callers. */
  mode?: ModeId
  /** row 03: the session's project id (null/absent for General sessions).
      remember_fact's "project" scope and forget_fact's orFact match use it;
      never a path - the memory tools never touch the file system. */
  projectId?: string | null
  /** row 06: the Settings.fetchUrls toggle, passed by loop.ts. fetch_url is
      refused with "fetch_url is disabled in Settings" when it is false;
      absent means the default (enabled). Row 11: the same toggle gates
      web_search ("web_search is disabled in Settings (Allow web access)"). */
  fetchUrls?: boolean
  /** row 11 (§5.2): the Settings.searchEndpoint value, passed by loop.ts.
      Empty or absent means DuckDuckGo HTML Lite; web_search never reads
      Settings itself. */
  searchEndpoint?: string
  /** row 63: the Settings.githubToken value, passed by loop.ts. github_search
      sends it to api.github.com as a Bearer header when non-empty; absent or
      '' means the unauthenticated 10-requests-per-minute limit. Main-only:
      it never travels to the renderer (redactSettings). */
  githubToken?: string
  /** row 63: the user's language (app.getLocale() in loop.ts). wikipedia_lookup
      picks its language wiki from it; absent or unparseable means 'en'. */
  userLanguage?: string
  /** row 25 (plan §3): the rootFolder of the session's project (as
      resolveProjectInstructions finds it), null without a project. The
      run_shell .purr exception resolves skill script paths against it
      (addendum 1-2); project skills never come from the work folder. */
  projectRoot?: string | null
  /** row 25 (plan §3): the skills this run discovered (both scopes, valid
      only; `enabled` carries the Settings.disabledSkills state). use_skill
      and read_skill_file resolve names against it; the run_shell exception
      takes the enabled project-scope dirs from it. */
  skills?: import('../../../../shared/contracts/skills').SkillMeta[]
  /** row 62 part 2: the protected folders of the run (only the Computer-
       access home root carries them: the platform defaults plus the user's
       list, safety/internal/protectedPaths.ts). A path inside one is
       refused by EVERY file tool, in every permission mode - Bypass
       included. Absent or empty: no protected folders (a project session's
       root is the project, chosen in the picker). */
  protectedPaths?: string[]
}

/** Prompt-injection hardening: sensitive file names refused by every file
    tool, in every permission mode. `.env*` is blocked except the placeholder
    variants (.env.example, .env.sample, .env.template, with any suffix after
    them); *.pem, *.p12 and *.pfx, the SSH key names (id_rsa*, id_ed25519*,
    id_ecdsa*, id_dsa*, id_ed448*), the credential stores (.git-credentials,
    .netrc, .npmrc, .pgpass), credentials* and private-key-looking *.key
    names are always blocked. A plain *.key is not: Keynote documents use
    the same extension. Case-insensitive on the base name. */
export function isSensitiveFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (/^\.env\.(example|sample|template)(\..*)?$/.test(lower)) return false
  // every .env* name (.env, .env.local, .env-prod, .envrc): the placeholder
  // variants above already returned false
  if (lower.startsWith('.env')) return true
  if (lower === '.git-credentials' || lower === '.netrc' || lower === '.npmrc' || lower === '.pgpass') return true
  if (lower.endsWith('.pem') || lower.endsWith('.p12') || lower.endsWith('.pfx')) return true
  if (lower.startsWith('id_rsa') || lower.startsWith('id_ed25519') || lower.startsWith('id_ecdsa') || lower.startsWith('id_dsa') || lower.startsWith('id_ed448')) return true
  if (lower.startsWith('credentials')) return true
  if (lower.endsWith('.key')) {
    const stem = lower.slice(0, -'.key'.length)
    // a key file, not a Keynote document: the bare name, a generic key
    // noun (server.key, tls.key, api.key), a stem ending in 'key', or an
    // ssh/private/api/secret marker. Descriptive document names
    // (Presentation.key, My Talk.key) stay allowed.
    if (stem === 'key' || stem.endsWith('key')) return true
    if (['server', 'tls', 'ssl', 'private', 'api', 'secret', 'ssh', 'client', 'host', 'root', 'ca', 'cert', 'main', 'local', 'prod', 'production', 'dev', 'staging', 'master', 'token', 'encryption', 'keystore', 'credential', 'credentials', 'vault', 'cipher', 'signing', 'jwt', 'auth'].includes(stem)) return true
    return /(^|[-_.])(private|id_|api[-_]?key|secret[-_]?key|ssh[-_]?key|master|token|encryption|keystore|credential)([-_.]|$)/.test(stem)
  }
  return false
}

/**
 * Resolves a model-supplied path and keeps it inside containment: the work
 * folder or the explicitly attached files. Relative names resolve against the
 * work folder only. Throws with a message
 * that names the rejected path: the loop turns that into the error event the
 * plan requires ("the error event names the rejected path").
 *
 * Lexical containment only (resolve + prefix check); symlink escapes are out
 * of scope for M3 and noted in the report.
 */
export function resolveContainedPath(raw: unknown, ctx: ContainmentContext): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Invalid path argument: ${safePreview(raw)}`)
  }
  const trimmed = raw.trim()
  let abs: string
  if (isAbsolute(trimmed)) {
    abs = resolve(trimmed)
  } else {
    // conservative containment: relative names only ever resolve against the
    // work folder, never against an attached file's directory (that would widen
    // access to sibling files the user never attached)
    if (!ctx.workFolder) throw new Error(`Relative path needs a work folder, and none is set: ${safePreview(trimmed)}`)
    abs = resolve(ctx.workFolder, trimmed)
  }
  // prompt-injection hardening: sensitive file names (.env, keys,
  // credentials) are refused for every tool and in every permission mode - an
  // injected instruction must not be able to read them through a work-folder
  // path. The one exception is an explicitly attached file: the user chose
  // it, so reading exactly that absolute path is the user's intent
  const isAttached = ctx.attachedFiles.some((f) => resolve(f) === abs)
  if (!isAttached && isSensitiveFileName(basename(abs))) {
    throw new Error(`Path rejected (sensitive file): ${safePreview(trimmed)}`)
  }
  // row 10 (§7): the purr internal folder is off-limits to the model for
  // EVERY tool, reads included (it holds the undo backups and the manifests);
  // checked before the containment rejection so the message names the real
  // reason. isInternalPath is true for .purr itself as well (§4.5 item 1).
  if (ctx.workFolder !== null && isInternalPath(ctx.workFolder, abs)) {
    throw new Error(`Path rejected (purr internal folder): ${safePreview(trimmed)}`)
  }
  // row 62 part 2: the protected folders of the Computer-access home root
  // (~/.ssh, ~/.gnupg, browser profiles, keyrings, purr's userData, the
  // user's list) are refused for EVERY file tool, in every permission mode
  // - Bypass included; checked before the containment rejection so the
  // message names the real reason
  // row 62 review: every run carries the list; the entries that contain the
  // root itself (a folder the user picked inside a protected one) drop out
  const protectedPaths = ctx.workFolder !== null ? protectedBelowRoot(ctx.workFolder, ctx.protectedPaths ?? []) : (ctx.protectedPaths ?? [])
  if (protectedPaths.length > 0 && isProtectedPath(abs, protectedPaths)) {
    throw new Error(`Path rejected (protected folder): ${safePreview(trimmed)}`)
  }
  const insideWork = ctx.workFolder !== null && isInside(resolve(ctx.workFolder), abs)
  if (!insideWork && !isAttached) {
    throw new Error(`Path rejected (outside the work folder and the attached files): ${safePreview(trimmed)}`)
  }
  // the lexical name can lie: a symlink inside the work folder pointing
  // at a sensitive file (notes.txt -> .env) must be judged on its target,
  // in every mode (the code-mode symlink walk is separate). A path that
  // does not exist yet has no target to follow.
  if (!isAttached) {
    try {
      if (isSensitiveFileName(basename(realpathSync(abs)))) {
        throw new Error(`Path rejected (sensitive file): ${safePreview(trimmed)}`)
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Path rejected')) throw e
      // missing path or unreadable target: the lexical checks already ran
    }
  }
  return abs
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep)
}

function safePreview(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)
  return s.length > 120 ? s.slice(0, 120) + '...' : s
}