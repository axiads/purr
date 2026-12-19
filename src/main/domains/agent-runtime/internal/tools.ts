/* ============================================================
   Tool implementations for the agent loop (M3). Every path passes
   resolveContainedPath (work folder or explicitly attached files)
   and assertSafePath before any fs call. Row 05 added run_shell
   and edit_file. The loop wraps executeTool in the per-call
   timeout.
   ============================================================ */
import type { ToolCall } from '../../../../shared/contracts/agent'
import { type ContainmentContext } from '../../safety/index'
import { type RunCheckpoint } from '../../safety/index'
import { webSearch } from './webSearch'
import { type ToolResult, fail } from './tools/common'
import { extractTable, listFiles, readDocument, readFileTool, searchCode, searchInDocuments } from './tools/readTools'
import { moveFile, renameFile, writeFileTool, writeReport } from './tools/fileTools'
import { exportDocumentTool } from './tools/exportTool'
import { processOutputTool, runShell, startProcessTool, stopProcessTool } from './tools/shellTools'
import { editFile } from './tools/editTools'
import { forgetFact, listFactsTool, readSkillFile, rememberFact, useSkill } from './tools/skillMemoryTools'
import { searchSessions } from './tools/searchSessions'
import { fetchUrlTool } from './tools/fetchUrl'
import { systemInfoTool } from './tools/systemInfo'
import { githubSearch, stackoverflowSearch, webResearchBasesFromEnv, wikipediaLookup, type WebResearchOptions } from './tools/webResearch'
export { EDIT_FILE_MAX_BYTES, FETCH_URL_MAX_BYTES, FETCH_URL_MAX_REDIRECTS, FETCH_URL_TIMEOUT_MS, READ_FILE_MAX_BYTES, RUN_SHELL_MAX_OUTPUT_BYTES, RUN_SHELL_TIMEOUT_MS, WRITE_FILE_MAX_BYTES } from './tools/common'
export type { ToolResult } from './tools/common'
export { EDIT_FILE_MAX_EDITS } from './tools/editTools'
export { cleanHtmlToText, fetchUrlTool } from './tools/fetchUrl'
export { GITHUB_SEARCH_TYPES, RESEARCH_MAX_RESULTS, RESEARCH_MAX_RESULTS_CAP, SO_EXCERPT_MAX_CHARS, webResearchBasesFromEnv, wikiLangFromLocale, githubSearch, stackoverflowSearch, wikipediaLookup } from './tools/webResearch'

/** Row 63: the options the three research helpers read from the run context
    (the same gate as web_search: Settings.fetchUrls travels with ctx) plus
    the test-only base overrides (honoured only with PURR_TEST_HIDDEN=1). */
function researchOptions(ctx: ContainmentContext): WebResearchOptions {
  return {
    enabled: ctx.fetchUrls !== false,
    githubToken: ctx.githubToken ?? '',
    userLanguage: ctx.userLanguage,
    ...webResearchBasesFromEnv(process.env),
  }
}


/** Dispatches one validated tool call; never throws, every failure is an observation.
    Row 10 (§4.2): the optional RunCheckpoint records the mutating tools
    (edit_file, write_report, move_file, rename_file, run_shell) so undo can
    take the run back; without one the tools behave exactly as before. */
export async function executeTool(call: ToolCall, ctx: ContainmentContext, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  try {
    ctx.signal?.throwIfAborted()
    switch (call.name) {
      case 'list_files': return await listFiles(ctx, call.args)
      case 'read_document': return await readDocument(ctx, call.args)
      case 'search_in_documents': return await searchInDocuments(ctx, call.args)
      case 'extract_table': return await extractTable(ctx, call.args)
      case 'move_file': return await moveFile(ctx, call.args, checkpoint)
      case 'rename_file': return await renameFile(ctx, call.args, checkpoint)
      case 'write_report': return await writeReport(ctx, call.args, checkpoint)
      // row 64 part 2: the export tool (a real file in the work folder;
      // the write_file gate applies - it is in DESTRUCTIVE_TOOLS)
      case 'export_document': return await exportDocumentTool(ctx, call.args, checkpoint)
      // row 05: the files-mode shell/edit tools
      case 'run_shell': return await runShell(ctx, call.args, checkpoint)
      case 'edit_file': return await editFile(ctx, call.args, checkpoint)
      // row 40: the code-mode tree tools
      case 'read_file': return await readFileTool(ctx, call.args)
      case 'search_code': return await searchCode(ctx, call.args)
      case 'write_file': return await writeFileTool(ctx, call.args, checkpoint)
      // row 48 part 6: the background process tools
      case 'start_process': return await startProcessTool(ctx, call.args, checkpoint)
      case 'process_output': return await processOutputTool(ctx, call.args)
      case 'stop_process': return await stopProcessTool(ctx, call.args)
      // row 62 part 1a: the read-only computer-state tool (every session,
      // no approval, never in DESTRUCTIVE_TOOLS)
      case 'system_info': return await systemInfoTool(ctx, call.args)
      case 'remember_fact': return await rememberFact(ctx, call.args)
      case 'forget_fact': return await forgetFact(ctx, call.args)
      // 2026-12-17: the read-only memory listing (the ids the other two use)
      case 'list_facts': return await listFactsTool(ctx, call.args)
      // row 90: the read-only search over earlier sessions
      case 'search_sessions': return await searchSessions(ctx, call.args)
      // row 06: the user-gated web fetch tool (every mode)
      case 'fetch_url': return await fetchUrlTool(ctx, call.args)
      // row 11 (§5.3.1): the user-gated web search tool (every mode);
      // webSearch never throws, so its result is returned as it is and
      // fail() is not involved
      case 'web_search': return await webSearch(call.args, {
        enabled: ctx.fetchUrls !== false,
        endpoint: ctx.searchEndpoint ?? '',
      })
      // row 25 (plan §3): the skills tools (every mode, not destructive)
      case 'use_skill': return await useSkill(ctx, call.args)
      case 'read_skill_file': return await readSkillFile(ctx, call.args)
      // row 63: the three read-only research helpers (every session when the
      // 'Allow web access' toggle is on); like web_search they never throw,
      // so their result is returned as it is and fail() is not involved
      case 'wikipedia_lookup': return await wikipediaLookup(call.args, researchOptions(ctx))
      case 'github_search': return await githubSearch(call.args, researchOptions(ctx))
      case 'stackoverflow_search': return await stackoverflowSearch(call.args, researchOptions(ctx))
      default: return fail(new Error(`Unknown tool: ${String((call as { name?: unknown }).name)}`))
    }
  } catch (err) {
    return fail(err)
  }
}
