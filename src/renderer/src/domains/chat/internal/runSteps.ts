/* chat: the live "what the run does right now" line under a run card's bar
   (owner 2026-12-18, re-scoped same day after the first version): the open
   tool call in present tense ("Reading solar.html…", "Editing tasky.php…"),
   or 'Thinking…' while the model composes the next call. Pure module
   (types only at import time, no DOM), unit-tested in tests/runSteps.test.mjs. */

/** The glyph family a tool call belongs to (the run card's rows, the
    trajectory rows and the live line share one mapping); unknown tools
    keep their family. */
export const TOOL_ICON_KINDS: Record<string, string> = {
  read_file: 'read', read_document: 'read', read_skill_file: 'read',
  list_files: 'list',
  search_code: 'search', search_in_documents: 'search', web_search: 'search',
  github_search: 'search', stackoverflow_search: 'search', wikipedia_lookup: 'search',
  fetch_url: 'web',
  edit_file: 'edit', write_file: 'edit', write_report: 'edit', export_document: 'edit',
  move_file: 'edit', rename_file: 'edit',
  run_shell: 'run', start_process: 'run', stop_process: 'run', process_output: 'run',
}

/** One call the live line reads: the tool name, the family and the label. */
export interface StepCall {
  tool: string
  family: string
  label?: string
  ok?: boolean | null
}

/** The kind (glyph family) of a call: the mapping above, the family as
    fallback for tools the table does not know. */
export function stepKind(c: StepCall): string {
  return TOOL_ICON_KINDS[c.tool] ?? c.family
}

/** The open call: the last one still running (ok === null), if any. */
export function openStepCall(m: { calls?: StepCall[] }): StepCall | null {
  const calls = m.calls ?? []
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i].ok === null) return calls[i]
  return null
}

const PROGRESSIVE: Record<string, string> = {
  read: 'Reading',
  search: 'Searching',
  list: 'Listing',
  web: 'Fetching',
  edit: 'Editing',
  run: 'Running',
}

/** The line's text: the open call in present tense ("Reading solar.html…"),
    or 'Thinking…' while no call is open (the model composes the next one).
    The label's own past verb drops out; what follows names the target. */
export function currentStepText(m: { calls?: StepCall[] }): string {
  const open = openStepCall(m)
  if (!open) return 'Thinking…'
  const verb = PROGRESSIVE[stepKind(open)] ?? 'Working on'
  const rest = (open.label ?? '').replace(/^(Read|Searched|Listed|Fetched|Edited|Ran)\s*/, '').trim()
  return rest ? `${verb} ${rest}…` : `${verb}…`
}