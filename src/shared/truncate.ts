/**
 * The one truncation helper shared by main, preload-safe code and renderer
 * (row 02, checked-before-launch (b)): one marker and one cap, so the
 * project instructions are cut the same way in loadInstructions, in the
 * agent system prompt (prompts.ts) and in the tools' observations
 * (row 62: the single-shot user context is gone with sendReal). The
 * marker is the one the agent loop already used
 * (' [...truncated]', leading space included); the plan's '[... truncated]'
 * wording is superseded by the row. Pure: no node/electron imports.
 */

/** The marker appended when a string had to be cut. */
export const TRUNCATION_MARKER = ' [...truncated]'

/** Max characters of .purr/instructions.md kept anywhere (row 02). */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 4000

/** Cuts s to max characters, appending the marker only when it was longer. */
export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + TRUNCATION_MARKER : s
}