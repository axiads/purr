/* Row 45 part 4: the source-control plumbing. PURE module (node builtins
   only, no electron) following src/main/explorer.ts: every git command is
   spawned with shell:false inside the work folder, with a timeout, and the
   user's own git config / credential helper is used as-is (purr never reads,
   writes or stores credentials; GIT_TERMINAL_PROMPT=0 makes a missing
   credential fail fast instead of waiting for a terminal that is not there).

   The renderer talks to this through the 'scm:*' IPC channels registered by
   src/main/scmIpc.ts. Errors are returned verbatim (trimmed, sliced) so the
   panel can show them; nothing here throws. */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isPurrCommittableRel, isPurrStateRel, parseScmLogLines, parseScmRefs } from '../../../../shared/scm'
import type { ScmCommit, ScmLog } from '../../../../shared/contracts/types'
import { gitAvailable } from '../../../lib/gitPresence'

/** One changed file of `git status --porcelain`: the raw XY index/worktree
    chars plus the path relative to the work folder. */
export interface ScmChange {
  path: string
  /** index status char (' ', 'M', 'A', 'D', 'R', 'C', 'U', 'T', '!') */
  x: string
  /** worktree status char (' ', 'M', 'D', 'R', 'C', 'U', 'T', '?') */
  y: string
}

export interface ScmStatus {
  /** false when the work folder is not a git repository (the panel hides) */
  available: boolean
  /** row 79 (O7): true when git itself is missing (on macOS also: the
      Command Line Tools are not installed); the panel says 'git not found' */
  gitMissing?: boolean
  branch: string
  /** true when HEAD is detached (branch reads 'HEAD') */
  detached: boolean
  /** null when no upstream is configured */
  ahead: number | null
  behind: number | null
  upstream: { remote: string; branch: string } | null
  changes: ScmChange[]
}

export interface ScmResult {
  ok: boolean
  /** git's own output, trimmed and sliced to 300 chars, verbatim */
  output?: string
  /** git's own error (stderr, else stdout), verbatim and sliced */
  error?: string
}

const SCM_TIMEOUT_MS = 15_000
const SCM_NET_TIMEOUT_MS = 120_000
const ERROR_SLICE = 300
/** Row 85 (F16): an untracked file larger than this is not read for its
    diff tab (the same cap as the search tools), and git's collected output
    stops at SCM_MAX_OUTPUT_CHARS: the command is ended and reported. */
const SCM_UNTRACKED_MAX_BYTES = 2 * 1024 * 1024
const SCM_MAX_OUTPUT_CHARS = 8 * 1024 * 1024
const SCM_OUTPUT_TOO_LARGE = `the output of git is too large to show (over ${SCM_MAX_OUTPUT_CHARS / (1024 * 1024)} MB)`

interface ScmRun {
  code: number | null
  out: string
  err: string
}

/** One git command in the work folder, spawned WITHOUT a shell. Resolves the
    exit code plus both streams, or null when git is missing (ENOENT) or the
    timeout killed the process. okCodes lets the diff commands accept git's
    "differences found" exit 1. */
async function runGitScm(workFolder: string, args: string[], okCodes: ReadonlySet<number> = new Set([0]), timeoutMs = SCM_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<ScmRun | null> {
  // row 79 (O7): never spawn git before knowing it is there (on macOS a
  // missing Command Line Tools package makes /usr/bin/git open a dialog)
  if (!(await gitAvailable())) return null
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', args, {
        cwd: workFolder,
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env ? { env: { ...process.env, ...env } } : {}),
      })
    } catch {
      resolvePromise(null)
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (value: ScmRun | null): void => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    let tooLarge = false
    const cap = (): void => {
      if (tooLarge || out.length + err.length <= SCM_MAX_OUTPUT_CHARS) return
      tooLarge = true
      out = ''
      err = ''
      try { child.kill() } catch { /* already gone */ }
      finish({ code: -1, out: '', err: SCM_OUTPUT_TOO_LARGE })
    }
    child.stdout?.on('data', (chunk: Buffer) => { if (!tooLarge) { out += chunk.toString('utf8'); cap() } })
    child.stderr?.on('data', (chunk: Buffer) => { if (!tooLarge) { err += chunk.toString('utf8'); cap() } })
    // ENOENT (git is not installed) or any spawn failure: no SCM here
    child.on('error', () => { finish(null) })
    child.on('close', (code: number | null) => {
      // code null with a signal means the timeout killed it: treat as failure
      if (code === null) { finish(null); return }
      if (!okCodes.has(code)) { finish({ code, out, err }); return }
      finish({ code, out, err })
    })
  })
}

function sliceError(run: ScmRun): string {
  const text = (run.err.trim() !== '' ? run.err : run.out).trim()
  return text.length > ERROR_SLICE ? `${text.slice(0, ERROR_SLICE)}...` : text
}

/** True for a path the renderer may hand back: a relative path inside the
    work folder. Rejects absolute paths, '..', NUL and empty strings. */
export function isSafeRel(rel: unknown): rel is string {
  if (typeof rel !== 'string' || rel === '') return false
  if (rel.includes('\0') || rel.includes('\r') || rel.includes('\n')) return false
  if (path.isAbsolute(rel)) return false
  // review 1 F6: a backslash separates segments on Windows ('..\\x')
  return !rel.split(/[\\/]/).some((seg) => seg === '..')
}

/**
 * The PURE parser of `git status --porcelain=v1 -z -uall` output, keeping the
 * raw XY pair (unlike explorer.ts's parseGitPorcelainZ, which collapses it):
 * the panel needs to know whether a change is staged (index), unstaged
 * (worktree) or both. Rename/copy records carry a second NUL-separated field
 * (the old path, reversed like in the -z format) which is consumed here.
 */
export function parseScmPorcelainZ(out: string): ScmChange[] {
  const changes: ScmChange[] = []
  if (typeof out !== 'string' || out === '') return changes
  const fields = out.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]
    if (rec.length < 4 || rec[2] !== ' ') continue
    const x = rec[0]
    const y = rec[1]
    const rel = rec.slice(3)
    if (rel === '') continue
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1 // consume the source field
    changes.push({ path: rel, x, y })
  }
  return changes
}

/** The PURE parser of `git rev-list --left-right --count A...B`: the left
    count is what only A (@{upstream}) has = behind, the right is what only B
    (HEAD) has = ahead. Null on anything unexpected. */
export function parseRevListCount(out: string): { behind: number; ahead: number } | null {
  const m = /^(\d+)\s+(\d+)\s*$/.exec(out.trim())
  if (!m) return null
  return { behind: Number(m[1]), ahead: Number(m[2]) }
}

/** The PURE builder of the diff text of an untracked file (git has no diff
    for it): a new-file hunk with every line prefixed '+', in the shape the
    renderer's diff highlighter (dm/dp tokens) expects. */
export function buildUntrackedDiff(rel: string, text: string): string {
  const lines = text.split('\n')
  // a trailing '' comes from the final newline: it is not a content line
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const body = lines.map((l) => `+${l}`).join('\n')
  return [
    `diff --git a/${rel} b/${rel}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${rel}`,
    `@@ -0,0 +1,${lines.length} @@`,
    body,
  ].join('\n')
}

async function isRepo(workFolder: string): Promise<boolean> {
  const run = await runGitScm(workFolder, ['rev-parse', '--is-inside-work-tree'])
  return run !== null && run.code === 0 && run.out.trim() === 'true'
}

/** The full panel state: branch, ahead/behind, upstream and the changes of
    the work folder. available:false when the folder is not a repository or
    git is missing (the panel hides itself). */
export async function scmStatus(workFolder: string): Promise<ScmStatus> {
  const empty: ScmStatus = { available: false, branch: '', detached: false, ahead: null, behind: null, upstream: null, changes: [] }
  if (!(await gitAvailable())) return { ...empty, gitMissing: true }
  if (!(await isRepo(workFolder))) return empty
  const branchRun = await runGitScm(workFolder, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branchRun === null || branchRun.code !== 0) return empty
  const branch = branchRun.out.trim()
  const detached = branch === 'HEAD'
  let ahead: number | null = null
  let behind: number | null = null
  let upstream: ScmStatus['upstream'] = null
  const upRun = await runGitScm(workFolder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upRun !== null && upRun.code === 0) {
    upstream = await readUpstream(workFolder, branch, upRun.out.trim())
    const rl = await runGitScm(workFolder, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
    if (rl !== null && rl.code === 0) {
      const counts = parseRevListCount(rl.out)
      if (counts) { ahead = counts.ahead; behind = counts.behind }
    }
  }
  // changes of the whole repository, made relative to the work folder when
  // it is a sub-folder of the repository (the prefix, like gitStatus)
  const prefixRun = await runGitScm(workFolder, ['rev-parse', '--show-prefix'])
  const prefix = prefixRun !== null && prefixRun.code === 0 ? prefixRun.out.replace(/\r?\n$/, '') : ''
  const st = await runGitScm(workFolder, ['status', '--porcelain=v1', '-z', '-uall', '--', '.'])
  if (st === null || st.code !== 0) return { available: true, branch, detached, ahead, behind, upstream, changes: [] }
  const changes: ScmChange[] = []
  for (const c of parseScmPorcelainZ(st.out)) {
    let rel = c.path
    if (prefix !== '') {
      if (!c.path.startsWith(prefix)) continue // outside the work folder
      rel = c.path.slice(prefix.length)
    }
    if (rel === '') continue
    // row 47 part 3: purr's own checkpoint files are never listed (defensive:
    // a .purr/ without its .gitignore yet still reads as untracked to git)
    // row 57 part 1: instructions.md and skills/ are committable and listed
    if (isPurrStateRel(rel)) continue
    changes.push({ path: rel, x: c.x, y: c.y })
  }
  return { available: true, branch, detached, ahead, behind, upstream, changes }
}

/** Review 1 F1: the upstream's remote and branch come from the branch's own
    config (branch.<b>.remote / branch.<b>.merge), so a local branch whose
    name differs from its upstream's (topic -> origin/main) and a remote
    name with a slash are read right; the '<remote>/<branch>' split of the
    abbreviated name is only the fallback. */
async function readUpstream(workFolder: string, branch: string, abbrev: string): Promise<ScmStatus['upstream']> {
  if (branch !== '' && branch !== 'HEAD') {
    const r = await runGitScm(workFolder, ['config', '--get', `branch.${branch}.remote`])
    const m = await runGitScm(workFolder, ['config', '--get', `branch.${branch}.merge`])
    const remote = r !== null && r.code === 0 ? r.out.trim() : ''
    const merge = m !== null && m.code === 0 ? m.out.trim() : ''
    if (remote !== '' && merge.startsWith('refs/heads/')) return { remote, branch: merge.slice('refs/heads/'.length) }
  }
  const slash = abbrev.indexOf('/')
  return slash > 0 ? { remote: abbrev.slice(0, slash), branch: abbrev.slice(slash + 1) } : null
}

export type ScmDiffMode = 'staged' | 'unstaged' | 'untracked'

/** The diff text of one changed file, for the editor's diff tab. */
export async function scmDiff(workFolder: string, rel: string, mode: ScmDiffMode): Promise<ScmResult> {
  if (!isSafeRel(rel)) return { ok: false, error: `Invalid path: ${String(rel)}` }
  if (mode === 'untracked') {
    try {
      // review 1 F6: the containment rule of the explorer - an untracked
      // symlink pointing outside the work folder is never read through
      const realRoot = await fs.realpath(workFolder)
      const real = await fs.realpath(path.join(workFolder, rel))
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return { ok: false, error: `Outside the work folder: ${rel}` }
      // row 85 (F16): never a whole multi-hundred-MB file into main's memory
      const st = await fs.stat(real)
      if (st.size > SCM_UNTRACKED_MAX_BYTES) {
        return { ok: false, error: `${rel} is too large to show as a diff (${(st.size / (1024 * 1024)).toFixed(1)} MB, the limit is ${SCM_UNTRACKED_MAX_BYTES / (1024 * 1024)} MB)` }
      }
      const buf = await fs.readFile(real)
      if (buf.subarray(0, 8192).includes(0)) return { ok: false, error: `${rel} is a binary file; there is no text diff to show` }
      return { ok: true, output: buildUntrackedDiff(rel, buf.toString('utf8')) }
    } catch {
      return { ok: false, error: `Cannot read ${rel}` }
    }
  }
  const args = ['diff', '--no-color', '--no-ext-diff', '--unified=3', '--', rel]
  if (mode === 'staged') args.splice(1, 0, '--cached')
  // git exits 1 when the diff is non-empty: that is the normal case
  const run = await runGitScm(workFolder, args, new Set([0, 1]))
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0 && run.code !== 1) return { ok: false, error: run.err === SCM_OUTPUT_TOO_LARGE ? `The diff of ${rel} is too large to show` : sliceError(run) }
  return { ok: true, output: run.out }
}

function pathListArgs(paths: unknown[]): string[] | null {
  const rels: string[] = []
  for (const p of paths) {
    if (!isSafeRel(p)) return null
    rels.push(p)
  }
  if (rels.length === 0) return null
  return rels
}

export async function scmStage(workFolder: string, paths: unknown[]): Promise<ScmResult> {
  const rels = pathListArgs(paths)
  if (!rels) return { ok: false, error: 'No valid paths to stage' }
  const run = await runGitScm(workFolder, ['add', '--', ...rels])
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true }
}

export async function scmUnstage(workFolder: string, paths: unknown[]): Promise<ScmResult> {
  const rels = pathListArgs(paths)
  if (!rels) return { ok: false, error: 'No valid paths to unstage' }
  // reset -- <paths> restores the index entries from HEAD: a staged new file
  // becomes untracked again, a staged modification becomes unstaged
  const run = await runGitScm(workFolder, ['reset', '-q', '--', ...rels])
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true }
}

export async function scmStageAll(workFolder: string): Promise<ScmResult> {
  // row 47 part 3: purr's own folder is never staged, even before its
  // .purr/.gitignore exists (the exclude pathspec is relative to the work folder)
  const run = await runGitScm(workFolder, ['add', '-A', '--', '.', ':(exclude).purr'])
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  // row 57 part 1: the committable project files under .purr (instructions.md,
  // skills/**) are staged too. ls-files lists the changed and the untracked
  // ones git does not ignore (paths relative to the work folder); only the
  // committable ones are added, so purr's local state is never staged even
  // in a .purr/ that has no .gitignore yet
  const ls = await runGitScm(workFolder, ['ls-files', '-z', '--others', '--exclude-standard', '--modified', '--deleted', '--', '.purr'])
  if (ls === null || ls.code !== 0) return { ok: true }
  const extra = [...new Set(ls.out.split('\0').filter((p) => p !== '' && isPurrCommittableRel(p)))]
  if (extra.length === 0) return { ok: true }
  const run2 = await runGitScm(workFolder, ['add', '-A', '--', ...extra])
  if (run2 === null) return { ok: false, error: 'git is not available' }
  if (run2.code !== 0) return { ok: false, error: sliceError(run2) }
  return { ok: true }
}

export async function scmUnstageAll(workFolder: string): Promise<ScmResult> {
  const run = await runGitScm(workFolder, ['reset', '-q', '--', '.'])
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true }
}

/** Commits the staged changes with the message. The user's own git identity
    (user.name/user.email, credential helper) is used as configured; a missing
    identity fails with git's verbatim error. Never spawns a shell: the
    message is one argv element, so it can never be interpreted. */
export async function scmCommit(workFolder: string, message: unknown): Promise<ScmResult> {
  if (typeof message !== 'string' || message.trim() === '') return { ok: false, error: 'The commit message is empty' }
  const run = await runGitScm(workFolder, ['commit', '--no-edit', '-m', message])
  if (run === null) return { ok: false, error: 'git is not available' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true, output: sliceOut(run) }
}

function sliceOut(run: ScmRun): string {
  const text = run.out.trim()
  return text.length > ERROR_SLICE ? `${text.slice(0, ERROR_SLICE)}...` : text
}

/** Pushes to the configured upstream (remote + branch from the status). The
    renderer asks for confirmation first and shows the remote + branch. */
export async function scmPush(workFolder: string): Promise<ScmResult> {
  const status = await scmStatus(workFolder)
  if (!status.available) return { ok: false, error: 'Not a git repository' }
  if (!status.upstream) return { ok: false, error: 'No upstream branch is configured for this branch' }
  // review 1 F1: the refspec names the CURRENT branch (HEAD) as the source
  // and the upstream branch as the destination - a bare '<branch>' refspec
  // would push the local branch of the UPSTREAM's name, which is another
  // branch (or none) when the names differ (topic tracking origin/main)
  const run = await runGitScm(workFolder, ['push', status.upstream.remote, `HEAD:refs/heads/${status.upstream.branch}`], new Set([0]), SCM_NET_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: '0' })
  if (run === null) return { ok: false, error: 'git is not available (or the push timed out)' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true, output: sliceOut(run) }
}

export async function scmPull(workFolder: string): Promise<ScmResult> {
  const run = await runGitScm(workFolder, ['pull', '--no-edit'], new Set([0]), SCM_NET_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: '0' })
  if (run === null) return { ok: false, error: 'git is not available (or the pull timed out)' }
  if (run.code !== 0) return { ok: false, error: sliceError(run) }
  return { ok: true, output: sliceOut(run) }
}

/** owner 2026-12-18 (VS Code-style graph): the commits of the Graph section.
    `git log --topo-order` HEAD first, the ref names per commit from
    for-each-ref, and the outgoing set from `rev-list @{upstream}..HEAD` when
    the branch has an upstream (the same upstream the status reads). */
const SCM_LOG_LIMIT = 80

export async function scmLog(workFolder: string): Promise<ScmLog> {
  const empty: ScmLog = { available: false, head: null, commits: [] }
  if (!(await gitAvailable())) return { ...empty, gitMissing: true }
  if (!(await isRepo(workFolder))) return empty
  const headRun = await runGitScm(workFolder, ['rev-parse', 'HEAD'])
  const head = headRun !== null && headRun.code === 0 && headRun.out.trim() !== '' ? headRun.out.trim() : null
  // a repository without commits yet: git log exits non-zero, the panel shows
  // an empty graph instead of an error
  const logRun = await runGitScm(workFolder, ['log', `--max-count=${SCM_LOG_LIMIT}`, '--topo-order', '--pretty=format:%H%x1f%an%x1f%s'])
  if (logRun === null || logRun.code !== 0) return { available: true, head, commits: [] }
  const refsRun = await runGitScm(workFolder, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(*objectname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
  const byHash = refsRun !== null && refsRun.code === 0 ? parseScmRefs(refsRun.out) : new Map<string, string[]>()
  let outgoingSet: Set<string> | null = null
  const upRun = await runGitScm(workFolder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upRun !== null && upRun.code === 0) {
    const rl = await runGitScm(workFolder, ['rev-list', '@{upstream}..HEAD'])
    if (rl !== null && rl.code === 0) outgoingSet = new Set(rl.out.split('\n').filter((h) => h !== ''))
  }
  const commits: ScmCommit[] = parseScmLogLines(logRun.out).map((r) => ({
    hash: r.hash,
    short: r.hash.slice(0, 7),
    author: r.author,
    subject: r.subject,
    refs: byHash.get(r.hash) ?? [],
    outgoing: outgoingSet?.has(r.hash) ?? false,
  }))
  return { available: true, head, commits }
}