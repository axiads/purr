/* Row 45 part 4: the source-control grouping and display helpers shared by
   the main process (src/main/gitScm.ts) and the renderer panel
   (src/renderer/src/sourceControl.ts). Pure module: one definition for one
   piece of logic. */

import type { ScmChange, ScmCommit } from './contracts/types'

/** Splits the raw status changes into the panel's three groups. A file with
    both staged and unstaged edits ('MM') appears in staged AND unstaged,
    like VS Code does. Untracked ('??') is its own group. */
export function groupScmChanges(changes: ScmChange[]): { staged: ScmChange[]; unstaged: ScmChange[]; untracked: ScmChange[] } {
  const staged: ScmChange[] = []
  const unstaged: ScmChange[] = []
  const untracked: ScmChange[] = []
  for (const c of changes) {
    if (c.x === '?' && c.y === '?') { untracked.push(c); continue }
    if (c.x !== ' ' && c.x !== '!') staged.push(c)
    if (c.y !== ' ' && c.y !== '!') unstaged.push(c)
  }
  return { staged, unstaged, untracked }
}

/** The letter a group row shows: the staged group the index char, the
    unstaged group the worktree char, untracked 'U' (VS Code's letters). */
export function scmLetter(c: ScmChange, group: 'staged' | 'unstaged' | 'untracked'): string {
  if (group === 'untracked') return 'U'
  const letter = group === 'staged' ? c.x : c.y
  // review 1 F2/F9: an unmerged record is the conflict C (the Explorer's
  // letter too); checked before D/A, which AA/DD also carry
  if (c.x === 'U' || c.y === 'U' || (c.x === 'A' && c.y === 'A') || (c.x === 'D' && c.y === 'D')) return 'C'
  if (letter === 'D') return 'D'
  if (letter === 'A') return 'A'
  if (letter === 'R' || letter === 'C') return 'R'
  return 'M'
}

/** The row 43 colour of a change letter: modified --warn, added/untracked
    --ok, deleted --bad (a rename colours like a modification). */
export function scmColorVar(letter: string): string {
  if (letter === 'D' || letter === 'C') return '--bad'
  if (letter === 'A' || letter === 'U') return '--ok'
  return '--warn'
}

/** Row 45 part 10 (owner addition, VS Code style): the status letter and
    its colour right-aligned on an Explorer row. M modified (--warn),
    U untracked (--ok), A added/staged-new (--ok), D deleted (--bad),
    R renamed (--accent), C conflict (--bad). The letters come from the
    same git status --porcelain=v1 -z parse; the untracked/conflicted
    flags refine the collapsed GitChangeStatus, and the files the agent
    changed outside git carry a plain status (an edit reads M). */
export function treeStatusGlyph(c: { status: string; untracked?: boolean; conflicted?: boolean }): { letter: string; colorVar: string } {
  if (c.conflicted) return { letter: 'C', colorVar: '--bad' }
  if (c.untracked) return { letter: 'U', colorVar: '--ok' }
  if (c.status === 'modified') return { letter: 'M', colorVar: '--warn' }
  if (c.status === 'added') return { letter: 'A', colorVar: '--ok' }
  if (c.status === 'deleted') return { letter: 'D', colorVar: '--bad' }
  if (c.status === 'renamed') return { letter: 'R', colorVar: '--accent' }
  return { letter: '', colorVar: '--warn' }
}

/** Severity for the folder dot: the most severe child below decides its
    colour (VS Code). Conflict and deleted --bad outrank modified --warn,
    which outranks renamed --accent, which outranks added/untracked --ok. */
export function treeStatusSeverity(c: { status: string; untracked?: boolean; conflicted?: boolean }): number {
  if (c.conflicted || c.status === 'deleted') return 4
  if (c.status === 'modified') return 3
  if (c.status === 'renamed') return 2
  return 1
}
/** Row 47 part 3: true for purr's own folder (`.purr` or anything under it,
    '/'-separated, relative to the work folder). The Explorer and the Source
    control list skip these defensively, even in a repository whose .purr/
    has no .gitignore yet. */
export function isPurrInternalRel(rel: string): boolean {
  const r = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  return r === '.purr' || r === '.purr/' || r.startsWith('.purr/')
}

/** Row 57 part 1: the project-level files under .purr that a user may
    commit (the generated .purr/.gitignore un-ignores exactly these):
    .purr/instructions.md and everything under .purr/skills/. */
export function isPurrCommittableRel(rel: string): boolean {
  const r = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  return r === '.purr/instructions.md' || r === '.purr/skills' || r === '.purr/skills/' || r.startsWith('.purr/skills/')
}

/** Row 57 part 1: purr's local state under .purr (undo snapshots, caches,
    the generated .gitignore): .purr itself or anything under it EXCEPT the
    committable project files. The Explorer letters and the Source control
    list skip these; instructions.md and skills/ show like any other file. */
export function isPurrStateRel(rel: string): boolean {
  return isPurrInternalRel(rel) && !isPurrCommittableRel(rel)
}

/** Row 47 part 3 (c): an SCM row shows the file name, then its folder muted
    (VS Code style), so two files with one name in different folders never
    look like duplicates. dir is '' for a file at the work folder root. */
export function scmPathParts(rel: string): { name: string; dir: string } {
  const r = rel.endsWith('/') ? rel.slice(0, -1) : rel
  const i = r.lastIndexOf('/')
  return i >= 0 ? { name: r.slice(i + 1), dir: r.slice(0, i) } : { name: r, dir: '' }
}

/** owner 2026-12-18 (VS Code-style graph): the PURE parser of
    `git log --pretty=format:%H%x1f%an%x1f%s` lines. The unit separator can
    not appear in a subject, so the third field and everything after it is
    the subject; malformed lines are skipped. */
export function parseScmLogLines(out: string): Array<{ hash: string; author: string; subject: string }> {
  const rows: Array<{ hash: string; author: string; subject: string }> = []
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue
    const parts = line.split('\x1f')
    if (parts.length < 3 || parts[0] === '') continue
    rows.push({ hash: parts[0], author: parts[1], subject: parts.slice(2).join('\x1f') })
  }
  return rows
}

/** The PURE parser of `git for-each-ref --format=%(refname)%09%(objectname)`
    output: the short ref names per object hash. Heads, remote heads and tags
    keep git's refname order (heads before remotes before tags); the
    '<remote>/HEAD' pseudo-refs are skipped. */
export function parseScmRefs(out: string): Map<string, string[]> {
  const byHash = new Map<string, string[]>()
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const ref = line.slice(0, tab)
    // an annotated tag names its tag object; the third column (%(*objectname),
    // empty for anything else) is the commit it points at
    const [object = '', peeled = ''] = line.slice(tab + 1).split('\t').map((h) => h.trim())
    const hash = peeled !== '' ? peeled : object
    if (hash === '' || ref === '' || ref.endsWith('/HEAD')) continue
    let short = ''
    if (ref.startsWith('refs/heads/')) short = ref.slice('refs/heads/'.length)
    else if (ref.startsWith('refs/remotes/')) short = ref.slice('refs/remotes/'.length)
    else if (ref.startsWith('refs/tags/')) short = ref.slice('refs/tags/'.length)
    else continue
    const list = byHash.get(hash) ?? []
    list.push(short)
    byHash.set(hash, list)
  }
  return byHash
}

/** One Graph row of the panel: a commit, or the 'Outgoing Changes' head row. */
export type ScmGraphRow =
  | { kind: 'commit'; commit: ScmCommit }
  | { kind: 'head'; label: string; branch: string }

/** The Graph rows (owner 2026-12-18, VS Code style): the commits in log
    order; before the first outgoing commit an 'Outgoing Changes' head row
    naming the branch, only when an upstream exists and the branch is ahead
    of it (the same counts the repo row shows). */
export function scmGraphRows(
  commits: readonly ScmCommit[],
  opts: { ahead: number | null; upstream: boolean; branch: string },
): ScmGraphRow[] {
  const rows: ScmGraphRow[] = []
  const hasOutgoing = opts.upstream && (opts.ahead ?? 0) > 0 && commits.some((c) => c.outgoing)
  let placed = false
  for (const c of commits) {
    if (hasOutgoing && !placed && c.outgoing) {
      rows.push({ kind: 'head', label: 'Outgoing Changes', branch: opts.branch })
      placed = true
    }
    rows.push({ kind: 'commit', commit: c })
  }
  return rows
}
