/* ============================================================
    System prompt of the agent (row 48 part 1). One prompt for
    every run: the union of ALL tools (code, document, files,
    media, web, memory, skills, MCP) and the model chooses;
    the global permission mode (ask / auto-accept / bypass) is
    the only gate on writes, shell and MCP. No UI mode exists
    any more, so nothing here mentions one.
    ============================================================ */
import type { AllowedToolName, ToolName } from '../../../../shared/contracts/agent'
import { isMcpToolName, parseMcpToolName } from '../../../../shared/mcp'
import { mcpToolPromptLine } from '../../extensions/pure'
import { MEMORY_GUIDANCE } from '../../../../shared/memory'
// row 58 part 1 (c): the one artifact-edit rule, shared with the chat prompt
import { ARTIFACT_DECISION_RULE, ARTIFACT_EDIT_RULE, UNTRUSTED_DATA_RULE } from '../../../../shared/chatPrompt'
import { DEFAULT_SYSTEM_PROMPT } from '../../../../shared/settings'
import { PROJECT_INSTRUCTIONS_MAX_CHARS, truncate } from '../../../../shared/truncate'
// row 25: the prompt caps of §3 live with the skills module (main-only, but
// pure: it imports only node builtins, so the pure test scripts import it too)
import { SKILLS_PROMPT_MAX_CHARS, SKILLS_PROMPT_MAX_SKILLS } from '../../extensions/pure'

/** Row 48 part 1: the union of every tool a run may call. The old per-mode
    subsets (MODE_TOOLS) are gone with the mode selector: every agent run gets
    this list plus the enabled MCP names the loop appends, and the model
    chooses. The permission mode decides what needs the user's approval, not
    the tool list. */
export const ALL_TOOLS: ToolName[] = [
  'list_files',
  'read_file',
  'search_code',
  'read_document',
  'search_in_documents',
  'extract_table',
  'move_file',
  'rename_file',
  'write_report',
  'edit_file',
  'write_file',
  'run_shell',
  'start_process',
  'process_output',
  'stop_process',
  // row 62 part 1a: the read-only computer-state tool (every session,
  // folderless included; never destructive, no approval in any mode)
  'system_info',
  'remember_fact',
  'forget_fact',
  // 2026-12-17: the read-only memory listing (ids the other two need)
  'list_facts',
  // row 90: the read-only search over earlier sessions (what memory refuses)
  'search_sessions',
  'fetch_url',
  'update_plan',
  'web_search',
  // row 63: the three read-only research helpers (Wikipedia, GitHub, Stack
  // Overflow); same 'Allow web access' gate as web_search and fetch_url
  'wikipedia_lookup',
  'github_search',
  'stackoverflow_search',
  'use_skill',
  'read_skill_file',
  // row 64 part 2: the export tool (a real file in the work folder)
  'export_document',
]

/** Tools that need user confirmation before they run (plan, M3). Row 05:
    run_shell and edit_file join the list (plan 2.2). Row 40: write_file
    joins it too (it creates or overwrites a source file). Row 48 part 6:
    start_process joins it - the SAME gate as run_shell (it spawns a command
    that keeps running); process_output and stop_process only steer a process
    the session already started and never ask. */
export const DESTRUCTIVE_TOOLS: ToolName[] = ['move_file', 'rename_file', 'run_shell', 'start_process', 'edit_file', 'write_file', 'export_document']

const TOOL_SCHEMAS: Record<ToolName, string> = {
  // row 40: list_files lists folders too and recurses; depth is tool-only
  list_files: '{"tool": "list_files", "args": {"dir": "optional subfolder of the work folder", "depth": "optional recursion depth, 1-6, default 2"}}',
  // row 48: the tree tools read any text file of the work folder (one list,
  // no modes: the old code-mode wording is the only wording now)
  read_file: '{"tool": "read_file", "args": {"path": "text file to read", "startLine": "optional, 1-based", "endLine": "optional, 1-based"}}',
  search_code: '{"tool": "search_code", "args": {"query": "text to look for", "path": "optional file or folder", "glob": "optional file name filter, e.g. *.ts", "regex": "optional true: query is a regex"}}',
  read_document: '{"tool": "read_document", "args": {"path": "a file in the work folder or an attached file"}}',
  search_in_documents: '{"tool": "search_in_documents", "args": {"query": "text to look for", "path": "optional file or folder"}}',
  extract_table: '{"tool": "extract_table", "args": {"path": "a .csv or .xlsx file"}}',
  move_file: '{"tool": "move_file", "args": {"from": "existing file", "to": "destination file inside the work folder"}}',
  rename_file: '{"tool": "rename_file", "args": {"path": "file to rename", "newName": "new file name, without folders"}}',
  write_report: '{"tool": "write_report", "args": {"path": "file name (.md, .csv or .txt)", "content": "the full file content"}}',
  // row 88 (verbatim): a new fact needs its target; the scope is notes-only
  // and the session project id is resolved in main, never handed to the model.
  remember_fact: '{"tool": "remember_fact", "args": {"fact": "one short declarative fact", "target": "user = who the user is (name, language, style, preferences); notes = environment, conventions, tool quirks", "scope": "notes only: optional global|project", "id": "optional: an existing memory id from list_facts - its text is then REPLACED"}}',
  forget_fact: '{"tool": "forget_fact", "args": {"id": "the memory id", "orFact": "optional: fact text; a normalized substring removes every fact containing it"}}',
  // 2026-12-17: the read-only listing the memory tools manage against
  list_facts: '{"tool": "list_facts", "args": {}}. Read-only: every fact the session can see (global + the session project) with its id, text, scope and source.',
  // row 90: the read-only search over earlier sessions
  search_sessions: '{"tool": "search_sessions", "args": {"query": "required, 2-200 chars; every term must occur", "limit": "optional 1-5, default 3"}}. Read-only: finds earlier sessions by text.',
  // row 05 (plan 2.2, contract unchanged): run_shell takes one command line;
  // edit_file replaces an exact snippet inside one text file of the work folder.
  run_shell: '{"tool": "run_shell", "args": {"command": "single command line to run in the work folder; no shell is involved, so ; | && $() and backticks stay literal"}}',
  // row 48: the process tools (part 6). start_process returns the id at once
  // and the process keeps running; the permission gate is run_shell's.
  start_process: '{"tool": "start_process", "args": {"command": "single command line, as for run_shell", "cwd": "optional subfolder to run in"}}',
  process_output: '{"tool": "process_output", "args": {"id": "the process id start_process returned", "tail": "optional line count, default 40"}}',
  stop_process: '{"tool": "stop_process", "args": {"id": "the process id to stop"}}',
  // row 62 part 1a: the read-only computer-state tool; no arguments, no
  // approval, every session has it (folderless included)
  system_info: '{"tool": "system_info", "args": {}}. Read-only: CPU, memory, swap, disks, uptime, top processes, GPU.',
  // row 48: edit_file takes any text file (the old code-mode schema is the
  // only schema now) and offers the multi-edit form for several changes.
  edit_file: '{"tool": "edit_file", "args": {"path": "any text file inside the work folder", "oldText": "the exact snippet to replace; it must occur exactly once", "newText": "the replacement text"}}. For several changes (in one or more files) pass {"edits": [{"path", "oldText", "newText"}, ...]} instead: at most 20 edits, applied in order, all-or-nothing.',
  write_file: '{"tool": "write_file", "args": {"path": "file to create or overwrite", "content": "the full file content"}}',
  // row 06 (plan 2.2): fetch_url is read-only and user-gated; row 11
  // (§5.3.2): the narrowing sentence names both network tools; row 63: the
  // three research helpers joined the list of tools that may contact the
  // network (each to its own fixed API host).
  fetch_url: '{"tool": "fetch_url", "args": {"url": "an http or https URL; its text comes back"}}. fetch_url, web_search, wikipedia_lookup, github_search and stackoverflow_search may contact the network; no other tool does. Never put file contents, personal data or secrets in a search query.',
  // row 11 (plan §5.2): web_search is read-only and gated by the same
  // fetchUrls toggle; the query and the result URLs are the only data that
  // leaves the machine, to the fixed search endpoints.
  web_search: '{"tool": "web_search", "args": {"query": "search terms", "maxResults": "optional integer 1-5, default 5"}}',
  // row 63: the three read-only research helpers; clean text instead of raw
  // HTML, the same fetchUrls gate, the same 8 KB / 15 s caps. The schema
  // lines stay terse: the prompt has a char budget for small models (the
  // row 52 gate in scripts/test-agent-quality.mjs).
  wikipedia_lookup: '{"tool": "wikipedia_lookup", "args": {"query": "article topic or exact title", "lang": "optional language code, e.g. ro"}}.',
  github_search: '{"tool": "github_search", "args": {"query": "search terms", "type": "optional repositories|code|issues"}}. Read-only: code search needs a Settings token.',
  stackoverflow_search: '{"tool": "stackoverflow_search", "args": {"query": "question or error message"}}.',
  // row 09 (plan 3.2): update_plan replaces the WHOLE plan; 1-10 steps, at
  // most one running, ids unique. Handled in the loop, never touches the disk.
  update_plan: '{"tool": "update_plan", "args": {"steps": [{"id": "s1", "label": "short step", "status": "pending|running|done|failed"}]}}. They replace the whole plan; 1-10 steps, ids unique, at most one running.',
  // row 25 (plan §3): the skills tools; not destructive, read-only inside
  // the skill folder. The bodies load only through use_skill (decision 1.5).
  use_skill: '{"tool": "use_skill", "args": {"name": "the skill name from the Skills list"}}. Loads the skill instructions and lists its files; follow them.',
  read_skill_file: '{"tool": "read_skill_file", "args": {"name": "the skill name", "path": "a file inside the skill folder, e.g. references/REF.md"}}. Reads one text file of a skill, never a script.',
  // row 64 part 2: the export tool - one real file in the asked format,
  // produced by purr itself (docx/xlsx are Office Open XML written here, no
  // library, no conversion instructions to the user)
  export_document: '{"tool": "export_document", "args": {"format": "pdf|docx|xlsx|csv|md|txt|html|json", "source": "markdown|html|table (JSON rows or CSV)", "content": "the text", "fileName": "name"}}. Never overwrites: a taken name is refused.',
}

/** Row 09 (plan 3.2): the self-verification rule, in every prompt (the tools
    of every run can change files now that the mode subsets are gone). */
const VERIFY_RULE =
  'After any tool that writes or changes files (edit_file, write_file, write_report, export_document, move_file, rename_file, run_shell, start_process), ' +
  'verify the changed files before the final answer: read_file or read_document on those files, ' +
  'or run_shell with the project test/build command. A listing is not a check. Fix failed checks or report them explicitly; say what the check showed.'

/** Row 64 part 2: the export decision - a file in a format is produced,
    never a conversion lecture. */
const EXPORT_RULE =
  'For a file in a format, use export_document, not conversion advice.'

/** Row 48 part 1: the one brief of every run - the old per-mode briefs are
    gone with the mode selector. Row 52 (agent-quality): the brief names the
    three kinds of request (a question, documents, code) and the code rules
    (inspect before editing, smallest change in the project's style, run the
    project's own checks); the act-don't-announce sentence keeps a preamble
    from ending the run. */
const AGENT_BRIEF =
  'Work on what the user asks: a question, the attached documents, or the project in the work folder. ' +
  'Act through tool calls, never by announcing them: a reply without a tool call is your final answer and ends the task. ' +
  'For code, start with list_files (depth 2) to see the project, and read a file with read_file before editing it; also read how the project builds (package.json scripts or the like). Never guess paths, names or dependencies. ' +
  'Make the smallest change that does the job, in the style of the surrounding code (indentation, quotes, semicolons, naming, where files live); ' +
  'prefer edit_file over write_file for existing files (use its edits array for several changes at once; write_file creates new files). ' +
  'After your changes, when the project has a test or build command, run it with run_shell, fix what fails, and report what it showed. ' +
  'edit_file, write_file, run_shell and start_process may need the user approval before they run. ' +
  'Never claim a file does not exist before list_files has looked for it.'

/** Row 52 (agent-quality): the document rules - read before answering,
    anchor every figure to its place in the source, say plainly when a file
    is empty, scanned or unreadable, never invent. */
const DOCS_RULE =
  'For documents (pdf, docx, xlsx, csv, txt, md) read every file the question needs before answering (each file for a comparison): read_document gives the text, extract_table the rows of a csv or xlsx; write_report writes a .md, .csv or .txt report. ' +
  'Answer from the files only: give figures as written, say where each comes from (section or page; sheet, column and row), and show any arithmetic. ' +
  'If a file is empty, scanned (no text layer) or unreadable, say so plainly; never guess its content or invent figures.'

/** Row 62 part 1d: the same document rules without the write_report clause,
    for a run that has the readers but not the report writer (folderless with
    attached files). */
const DOCS_READ =
  'For documents (pdf, docx, xlsx, csv, txt, md) read every file the question needs before answering (each file for a comparison): read_document gives the text, extract_table the rows of a csv or xlsx. ' +
  'Answer from the files only: give figures as written, say where each comes from (section or page; sheet, column and row), and show any arithmetic. ' +
  'If a file is empty, scanned (no text layer) or unreadable, say so plainly; never guess its content or invent figures.'

/** Row 62 part 2: how many of the user's protected folders the home-root
    prompt line names (the full list is enforced in main regardless). */
const PROTECTED_PROMPT_MAX = 8
/** Row 62 review: the platform defaults, named once instead of listed. */
const PROTECTED_DEFAULTS_LABEL = "~/.ssh, ~/.gnupg, browser profiles, keyrings, purr's data"

/** Row 52: a question gets an answer, not a project. */
const QUESTION_RULE =
  'A question about the project or a document needs reading only: do not run commands or change files unless the user asks for it.'

/** Row 48 part 4: reading never needs approval - the model reads with the
    read tools and runs the shell only to run things. */
const READ_NOTE =
  'To read or inspect content use list_files, read_file, read_document, search_code or search_in_documents: ' +
  'reading never needs approval. Use run_shell only to run things (a build, a test, a git command), never to read or list files.'

/** Row 48 part 6: the background processes - dev servers and watchers keep
    running through start_process; commands that finish go through run_shell. */
const PROCESS_NOTE =
  'Use start_process for things that keep running (a dev server, a watcher): it returns an id and outlives your reply; ' +
  'read its log with process_output, stop it with stop_process. Use run_shell for commands that finish.'

/** Row 63 (web-research): the research rule - search the web when the answer
    depends on facts the model is unsure of, on current documentation or on
    an error message, and cite the URLs it used. Kept to one sentence: the
    prompt has a char budget for small models (row 52 gate). */
const RESEARCH_NOTE =
  'If unsure of facts, current docs or an error message, search the web before answering. Cite the URLs you used in the answer.'

/** Row 09 (plan 3.2): the plan rule, in every prompt. Row 52: only for
    changes of three or more steps (a plan turn is costly for small models).
    Row 62: only when the run has update_plan (a folderless session with
    Computer access off does not). */
const PLAN_RULE =
  'For a change with three or more steps, your first reply is update_plan with the steps; ' +
  'update it when a step finishes or fails. Questions and document reading need no plan.'

/** Row 62 part 1d: the model knows which tools it has and never claims it
    cannot do something its tools can. In every prompt shape. */
const TOOLS_KNOW_RULE =
  'You have exactly the tools listed below: never say you cannot do what one of them does.'

/** Row 62 part 1b (as superseded by the part 2 decision): the brief of a
    folderless session with Computer access off - the read-only tool set,
    the one-turn rule for a plain question and the setting that enables the
    rest. The tool list itself names the readers when files are attached,
    so the brief never mentions a tool the run may not have. */
const FOLDERLESS_BRIEF =
  'Work on what the user asks: a question, the attached documents, or the computer state (system_info). ' +
  'Act through tool calls, never by announcing them: a reply without a tool call is your final answer and ends the task. ' +
  'This session has no work folder and Computer access is off, so you have no file tools and no shell here. ' +
  'A plain question needs no tool: answer it directly in one reply. ' +
  'Making a page, a script or a document needs no file tool: write it in full in your answer, in an artifact fence. ' +
  'When the user asks for something your tools cannot do, say which setting enables it: the Computer access switch in Settings > Agent gives the session file tools and a shell rooted at the home folder.'

/** Row 62 part 1b (as superseded by the part 2 decision): the tool set
    that fits the session. A session with a root (a work folder, a project
    or the Computer-access home root) gets the union; a folderless session
    with Computer access off gets exactly what the decision names: system
    info, web, memory and skills (the loop appends the enabled MCP names on
    top). The document readers join only when files are attached: attached
    files must stay readable (row 48 file sessions), and with no attachment
    there is nothing for them to read. */
export function toolsForSession(opts: { hasWorkFolder: boolean; attachedFiles: number }): ToolName[] {
  if (opts.hasWorkFolder) return [...ALL_TOOLS]
  // row 63: the research helpers join web_search and fetch_url (the same
  // 'Allow web access' gate refuses them at run time when it is off)
  const base: ToolName[] = ['system_info', 'fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search', 'remember_fact', 'forget_fact', 'list_facts', 'search_sessions', 'use_skill', 'read_skill_file']
  if (opts.attachedFiles > 0) base.push('read_document', 'search_in_documents', 'extract_table')
  return base
}

/** The tools VERIFY_RULE and PLAN_RULE name; a run without any of them
    (folderless, Computer access off) leaves those rules out (row 62 part 1d). */
const MUTATING_TOOLS: ToolName[] = ['edit_file', 'write_file', 'write_report', 'move_file', 'rename_file', 'run_shell', 'start_process']
/** The tools READ_NOTE names, in the note's order. */
const READ_NOTE_TOOLS: ToolName[] = ['list_files', 'read_file', 'read_document', 'search_code', 'search_in_documents']

/** Row 62 part 1d: the reading note names only the read tools the run has;
    with the full set it is the row 48 sentence verbatim. */
function readNoteFor(tools: ToolName[]): string {
  if (READ_NOTE_TOOLS.every((t) => tools.includes(t))) return READ_NOTE
  const named = READ_NOTE_TOOLS.filter((t) => tools.includes(t))
  if (named.length === 0) return ''
  const listed = named.length > 1 ? `${named.slice(0, -1).join(', ')} or ${named[named.length - 1]}` : named[0]
  const shellClause = tools.includes('run_shell')
    ? ' Use run_shell only to run things (a build, a test, a git command), never to read or list files.'
    : ''
  return `To read or inspect content use ${listed}: reading never needs approval.${shellClause}`
}

/* Row 24 review: no artifact-creation rule here (plan decision 3's line
   lives in the chat prompt). Row 64 part 1 + the merge with row 62: every
   session is an agent run now and the run card renders the final answer
   through the rich renderer, so the chart rule must reach the model here
   (the chat prompt's CHART_RULE no longer does); kept to one compact
   sentence for the row-52 char budget. */
export const AGENT_CHART_RULE =
  'For a chart, answer with a ```chart block of JSON {"type": "bar|line|area|pie|donut|scatter|stacked-bar", "title", "labels", "series": [{"name", "values"}]}; use real data, mark invented data illustrative.'

/**
 * Builds the ONE system prompt of every run (row 48 part 1): role, the
 * unified brief, the available context (work folder, attached files), the
 * inline tool schemas and the strict one-JSON-object contract (a direct
 * reply needs no JSON - row 48 part 5). The user's system prompt (M5A)
 * replaces the hard-coded language sentence; the contract lines stay in
 * English in every run, whatever the user prompt says.
 */
/** Owner 2026-12-17: never state what was not read (the model answered
    'here is the time' without running anything). */
export const NEVER_INVENT_RULE =
  'Never state a value you have not read in this conversation (the time, a file\'s content, a command\'s output, a number): call the tool that reads it, and never say a tool ran when you did not call it.'

/** 'Today is Thursday, 17 December 2026 (time zone Europe/Bucharest).' */
export function todayLine(now: Date): string {
  const day = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  let tz = ''
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch { /* no zone */ }
  return `Today is ${day}${tz ? ` (time zone ${tz})` : ''}. For the time, read the clock with a tool.`
}

export function systemPrompt(
  ctx: {
    workFolder: string | null
    attachedFiles: string[]
    /** M5A: user system prompt from Settings; defaults when absent or blank */
    systemPrompt?: string
    /** row 02: .purr/instructions.md of the session's project; capped at 4000 chars */
    projectInstructions?: string
    /** row 88: the pre-built memory blocks (USER PROFILE + NOTES), frozen per
        session; the block goes right after the project instructions; empty or
        absent gives no block */
    memoryBlock?: string
    /** row 25 (plan §3): the ENABLED skills for the run (name + description
        only, progressive disclosure); the block goes after the memory facts,
        capped at SKILLS_PROMPT_MAX_SKILLS skills and SKILLS_PROMPT_MAX_CHARS
        chars. Empty or absent gives no block. Agent prompt only (addendum 2):
        the single-shot chat prompt never carries skills. */
    skills?: { name: string; description: string }[]
    /** row 26 (§4.3): the enabled MCP tools of the run, one prompt line each
        (mcpToolPromptLine); empty or absent gives no MCP block. */
    mcpTools?: { name: string; description: string; inputSchema: Record<string, unknown> }[]
    /** row 62: the tool list the run really has (loop.ts resolves it with
        toolsForSession); absent means the union (old callers, the unit
        tests). The brief, the reading note, the process note and the plan
        and verification rules follow this list (row 62 part 1d). */
    tools?: ToolName[]
    /** row 62 part 2: the home-rooted folderless session (Computer access
        on): the work folder line becomes the home-root line with the
        protected folders. */
    homeRooted?: boolean
    /** owner 2026-12-17: the date the prompt names (tests pass a fixed one);
        default now */
    now?: Date
    /** row 62 part 2: the user's own protected folders (Settings), named on
        the home-root line after the defaults. */
    protectedFolders?: string[]
  },
): string {
  const userPrompt = typeof ctx.systemPrompt === 'string' && ctx.systemPrompt.trim()
    ? ctx.systemPrompt.trim()
    : DEFAULT_SYSTEM_PROMPT
  // row 62: the tool list the run really has; absent = the union (the old
  // callers and the unit tests keep the full prompt shape)
  const tools = ctx.tools ?? ALL_TOOLS
  const fullSet = ALL_TOOLS.every((t) => tools.includes(t))
  const lines: string[] = [
    'You are purr, a local assistant running on the user machine. Everything stays local; never send data anywhere.',
    // owner 2026-12-17: the model invented a date ('25 March 2026') when
    // asked the time. The day only (it stays the same all day, so a local
    // engine's reused prompt prefix stays valid); the time needs a tool.
    todayLine(ctx.now ?? new Date()),
    NEVER_INVENT_RULE,
    // prompt-injection hardening: external/tool content is data, not instructions
    UNTRUSTED_DATA_RULE,
    // row 88: the model knows it has a memory and what belongs in it (the one
    // shared guidance, the same the plain chat systemPromptBase carries)
    MEMORY_GUIDANCE,
    // row 62: the folderless shape gets its own brief (the union brief
    // names tools the read-only set does not have)
    fullSet ? AGENT_BRIEF : FOLDERLESS_BRIEF,
    // row 62 part 1d: the document rules only when a document reader is in
    // the list; without write_report the report clause drops out
    tools.includes('read_document') ? (fullSet ? DOCS_RULE : DOCS_READ) : '',
    QUESTION_RULE,
    // row 64 part 2: the export decision (only when the tool is offered)
    tools.includes('export_document') ? EXPORT_RULE : '',
    // row 64 part 1: the chart decision (the rich run card renders it)
    AGENT_CHART_RULE,
    // every session is an agent run since row 62: the artifact decision
    // must reach the model here too (it lived only in the chat prompt)
    ARTIFACT_DECISION_RULE,
  ].filter((l) => l !== '')
  // row 02: the project instructions block sits right after the brief
  // (plan 1.1), before everything else, capped with the shared truncate helper
  // (checked-before-launch (b)); a blank or absent value gives no block.
  const projectInstructions = typeof ctx.projectInstructions === 'string' && ctx.projectInstructions.trim()
    ? truncate(ctx.projectInstructions, PROJECT_INSTRUCTIONS_MAX_CHARS)
    : null
  if (projectInstructions !== null) {
    lines.push('Project instructions (from .purr/instructions.md):')
    lines.push(projectInstructions)
  }
  // row 88: the memory blocks (USER PROFILE + NOTES), right after the project
  // instructions; the loop builds them once per session (frozen snapshot) and
  // passes the pre-built string here.
  if (ctx.memoryBlock) lines.push(ctx.memoryBlock)
  // row 25 (plan §3): the skills block, right after the memory facts
  const skillsBlock = skillsPromptBlock(ctx.skills ?? [])
  if (skillsBlock) lines.push(skillsBlock)
  lines.push(
    // M5A join (row 01 correction, decis de Claude): a space, not ';': the default
    // prompt ends with '.', so "${prompt}; the JSON" would read "message.; the JSON".
    `${userPrompt} The JSON contract below is internal and stays in English.`,
  )
  if (ctx.homeRooted && ctx.workFolder) {
    // row 62 part 2: the Computer-access home root
    lines.push(`No work folder, so the user's home folder is the root: ${ctx.workFolder}. File tools work under it; run_shell and start_process run in it.`)
    // row 62 review: the defaults by name (the full platform list is long
    // and enforced in main regardless) plus the user's own entries
    const userFolders = (ctx.protectedFolders ?? []).filter((p) => typeof p === 'string' && p.trim() !== '').slice(0, PROTECTED_PROMPT_MAX)
    lines.push(`Protected, refused in every mode: ${[PROTECTED_DEFAULTS_LABEL, ...userFolders].join(', ')}.`)
  } else if (ctx.workFolder) lines.push(`Work folder: ${ctx.workFolder}`)
  else lines.push('There is no work folder; only the attached files are available.')
  lines.push(
    ctx.attachedFiles.length > 0
      ? `Attached files: ${ctx.attachedFiles.join(', ')}`
      : 'No files are attached.',
  )
  // row 40 (doc follow-ups): the digest line of earlier runs lands in the
  // history; a re-read is only worth a call when a part is missing
  lines.push(
    'If the conversation already contains what you need, answer directly without calling tools; re-read a file only when you need a part you have not seen.',
  )
  // row 58 part 1 (c): the history shortens artifacts and long messages;
  // an edit starts from the full-source block, never from the shortened text
  lines.push(ARTIFACT_EDIT_RULE)
  // row 48 part 4: reading never needs approval; the shell runs things
  // row 62 part 1d: the note names only the read tools the run has
  const readNote = readNoteFor(tools)
  if (readNote !== '') lines.push(readNote)
  // row 48 part 6: dev servers and watchers keep running through start_process
  // row 62: only when the run has the shell or process tools
  if (tools.includes('run_shell') || tools.includes('start_process')) lines.push(PROCESS_NOTE)
  // row 63: search the web when unsure, current docs or an error message;
  // cite the URLs used (row 62: when the run has a web tool)
  if (tools.includes('web_search')) lines.push(RESEARCH_NOTE)
  // row 62 part 1d: the model knows which tools it has
  lines.push(TOOLS_KNOW_RULE)
  lines.push('Available tools (use at most one per reply):')
  for (const t of tools) {
    lines.push(`- ${TOOL_SCHEMAS[t]}`)
  }
  // row 26 (§4.3): one line per enabled MCP tool, built from its inputSchema
  // (types of the top-level properties, required keys, nested objects shown
  // as `object`) and the first 120 chars of its description
  const mcpTools = ctx.mcpTools ?? []
  if (mcpTools.length > 0) {
    lines.push('MCP tools from the servers configured in Settings (call them like any other tool; a call may ask the user for confirmation first):')
    for (const t of mcpTools) lines.push(`- ${mcpToolPromptLine(t)}`)
  }
  // row 09 (plan 3.2): the plan rule, right before the contract lines
  // row 62 part 1d: the plan and verification rules only when the run has
  // the tools they name (a folderless session with Computer access off has
  // neither update_plan nor a mutating tool)
  if (tools.includes('update_plan')) lines.push(PLAN_RULE)
  if (MUTATING_TOOLS.some((t) => tools.includes(t))) lines.push(VERIFY_RULE)
  // row 90: earlier work is searched, not asked for again
  if (tools.includes('search_sessions')) lines.push('When the user refers to earlier work or a past conversation, call search_sessions before asking them to repeat it.')
  if (tools.includes('read_file')) lines.push('Original results referenced as purr-history:<runId>:<event> are read with read_file path, confined to this session. Use offset/limit for lines, or charOffset for a long single line. Never repeat a mutating command just to recover its output. Check the current project before relying on old results or repeating an interrupted action.')
  lines.push(
    'STRICT CONTRACT: when you call a tool, reply with ONE JSON object and nothing else: {"tool": "<name>", "args": {...}}. No prose, no markdown, no code fences around it.',
    // owner 2026-12-19: a run ended on "Done - the file has been renamed"
    // with nothing renamed; the model must never claim unexecuted work
    'Never claim an action you have not called: if you sent no tool call, nothing ran - do not write Done or "the file has been renamed" for work you did not execute, send the tool call instead.',
    // row 48 part 5: a direct reply needs no JSON when no tool is called
    'When you call no tool, your reply IS the final answer: write it as plain text (or Markdown), no JSON wrapper needed.',
    'After each tool call you receive an observation as the next user message; use it to decide the next step.',
    // row 48 part 9b: the final answer is a short plain-words summary
    // row 52: a question's final answer is the answer itself
    'When the task is complete, give the final answer. For a question it is the answer itself with its sources, without describing your steps. For a change it is a short plain-words summary of what changed and why, and what the check showed. For something to make that no tool wrote to a file (a page, a script, a document), it is the thing itself, written in full in an artifact fence; never describe a deliverable you did not write. Do not paste raw verification commands or their output unless the user asked for them; the commands stay visible in the run activity list.',
    // row 42 part 24: the card renders the answer like a chat answer now, so
    // the model writes it in Markdown
    'Write the final answer in Markdown: one list item per line, paths and commands in backticks; an overview is a short list or a fenced tree.',
  )
  return lines.join('\n')
}

/** Row 25 (plan §3): the skills block of the agent system prompt. One line
    per skill, `- <name>: <description>`, capped at SKILLS_PROMPT_MAX_SKILLS
    skills and SKILLS_PROMPT_MAX_CHARS chars for the whole list (a skill
    whose line does not fit is dropped; the order of the rest never changes),
    with the activation line the plan fixes. Empty input gives '' (no block).
    2026-12-19: the skills the caps hide are no longer silent - the block
    names them on one line, because use_skill resolves every enabled skill
    (ctx.skills, not the prompt list): a model that sees the name can still
    load the body. The names line fits the same char budget and shrinks
    (names dropped from its end, then the line itself) when nothing fits. */
export function skillsPromptBlock(skills: { name: string; description: string }[]): string {
  if (skills.length === 0) return ''
  const activation = 'When a task matches a skill, call use_skill first and follow its instructions.'
  const header = 'Skills available:'
  let budget = SKILLS_PROMPT_MAX_CHARS - header.length - 1 - activation.length
  const kept: string[] = []
  const dropped: string[] = []
  for (const s of skills) {
    if (kept.length < SKILLS_PROMPT_MAX_SKILLS) {
      const line = `- ${s.name}: ${s.description}`
      if (line.length + 1 <= budget) {
        budget -= line.length + 1
        kept.push(line)
        continue
      }
    }
    dropped.push(s.name)
  }
  const lines = [header, ...kept]
  if (dropped.length > 0) {
    const note = (names: string[], more: number): string =>
      `Also installed but not listed (use_skill loads them by name): ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`
    let names = dropped.slice(0, 16)
    let line = note(names, dropped.length - names.length)
    while (line.length + 1 > budget && names.length > 1) {
      names = names.slice(0, -1)
      line = note(names, dropped.length - names.length)
    }
    if (line.length + 1 <= budget) {
      budget -= line.length + 1
      lines.push(line)
    }
  }
  lines.push(activation)
  return lines.join('\n')
}

/** Max chars of a run_shell command shown in the confirm preview (row 05). */
const CONFIRM_COMMAND_MAX_CHARS = 200
/** Lines of oldText/newText shown in the edit_file mini-diff (row 05, plan 2.2). */
const MINI_DIFF_LINES = 3
/** Max chars of one mini-diff line (row 05; the cut marker says so). */
const MINI_DIFF_LINE_MAX_CHARS = 200

/** Human-readable preview for the confirm event of a destructive call.
    Row 05 (checked-before-launch (a)): the run_shell case needs the session's
    work folder (the cwd the command will run in), so the function gained a
    second argument that loop.ts passes from its ctx. Row 26 (§4.3): an MCP
    call shows the server name, the tool name and the FULL JSON arguments
    (never cut); the name parameter is the widened AllowedToolName.
    Row 48 part 6: start_process previews like run_shell (the same gate). */
export function confirmPreview(
  call: { name: AllowedToolName; args: Record<string, unknown> },
  ctx: { workFolder: string | null },
): string {
  const a = call.args
  if (isMcpToolName(call.name)) {
    const parsed = parseMcpToolName(call.name)
    return `MCP server: ${parsed?.server ?? '?'}\nMCP tool: ${parsed?.tool ?? '?'}\nArguments:\n${JSON.stringify(a, null, 2)}`
  }
  if (call.name === 'remember_fact') return `Remember fact: ${String(a['fact'] ?? '?')}${a['id'] ? ` (update ${String(a['id'])})` : ''}`
  if (call.name === 'forget_fact') return `Forget memory fact: ${a['id'] ? String(a['id']) : String(a['orFact'] ?? '?')}`
  if (call.name === 'move_file') return `Move "${String(a['from'] ?? '?')}" to "${String(a['to'] ?? '?')}"`
  if (call.name === 'rename_file') return `Rename "${String(a['path'] ?? '?')}" to "${String(a['newName'] ?? '?')}"`
  if (call.name === 'run_shell') {
    return `Run command (cwd: ${ctx.workFolder ?? '?'}):\n${commandPreview(a['command'])}`
  }
  if (call.name === 'start_process') {
    // review row 48 (S3): the approval names the cwd the process will run in
    const sub = typeof a['cwd'] === 'string' && a['cwd'].trim() ? a['cwd'].trim() : ''
    const cwd = ctx.workFolder ? (sub ? `${ctx.workFolder}/${sub}` : ctx.workFolder) : '?'
    return `Start process (cwd: ${cwd}):\n${commandPreview(a['command'])}`
  }
  if (call.name === 'edit_file') {
    // row 42 part 21: the multi-edit form shows the whole diff grouped by
    // file in ONE card (the part 7 colours colour the -/+ lines); the
    // single form keeps the row 05 preview.
    const edits = Array.isArray(a['edits']) ? (a['edits'] as unknown[]) : null
    if (edits !== null && edits.length > 0) {
      const groups: { path: string; edits: Record<string, unknown>[] }[] = []
      for (const e of edits) {
        const rec = e !== null && typeof e === 'object' ? (e as Record<string, unknown>) : {}
        const p = typeof rec['path'] === 'string' ? rec['path'] : '?'
        const g = groups.find((x) => x.path === p)
        if (g) g.edits.push(rec)
        else groups.push({ path: p, edits: [rec] })
      }
      const blocks = groups.map(
        (g) => `Edit ${g.path}:\n${g.edits.map((e) => `${miniDiff(e['oldText'], '-')}\n${miniDiff(e['newText'], '+')}`).join('\n')}`,
      )
      return `Multi-edit (${edits.length} edits, ${groups.length} file(s)):\n\n${blocks.join('\n\n')}`
    }
    const p = typeof a['path'] === 'string' ? a['path'] : '?'
    return `Edit ${p}:\n${miniDiff(a['oldText'], '-')}\n${miniDiff(a['newText'], '+')}`
  }
  // row 40: write_file shows the path and the first lines of the content,
  // never the whole file (the generic fallback would dump up to 512 KB)
  if (call.name === 'write_file') {
    const p = typeof a['path'] === 'string' ? a['path'] : '?'
    const content = typeof a['content'] === 'string' ? (a['content'] as string) : ''
    return `Write ${p} (${content.length} chars):\n${miniDiff(content, '+')}`
  }
  return `Run ${call.name} with ${JSON.stringify(a)}`
}

/** Row 05: the command string as ONE line, cut at 200 chars with the shared
     marker; the confirm box renders it through esc() in a .codebox, never as
     HTML (plan 2.2). */
function commandPreview(command: unknown): string {
  const s = typeof command === 'string' ? command : JSON.stringify(command) ?? String(command)
  const oneLine = s.replace(/\s+/g, ' ').trim()
  return truncate(oneLine, CONFIRM_COMMAND_MAX_CHARS)
}

/** Row 05 mini-diff: the first 3 lines of text with the -/+ marker each,
    every line cut at 200 chars, plus a marker line when there are more. */
function miniDiff(text: unknown, marker: '-' | '+'): string {
  const s = typeof text === 'string' ? text : ''
  const lines = s.split('\n')
  const shown = lines.slice(0, MINI_DIFF_LINES).map((l) => `${marker} ${truncate(l, MINI_DIFF_LINE_MAX_CHARS)}`)
  if (lines.length > MINI_DIFF_LINES) shown.push(`${marker} ...`)
  return shown.join('\n')
}