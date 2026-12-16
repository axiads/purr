/* Row 45 part 4: the source-control grouping and display helpers shared by
   the main process (src/main/gitScm.ts) and the renderer panel
   (src/renderer/src/sourceControl.ts). Pure module: one definition for one
   piece of logic. */

import type { ScmChange } from './contracts/types'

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
