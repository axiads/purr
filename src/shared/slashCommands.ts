/* Row 45 part 9: the composer slash commands. Pure module (node builtins
   only, no DOM) so scripts/test-ux-batch2.mjs can unit-test the parser and
   the filter without Electron.

   The menu opens while the composer text starts with '/' and the first
   token (up to the first space) is still being typed. Enter or Tab picks the
   highlighted command; Esc closes; an unknown /word is sent as normal text
   (resolveSlash returns null and the caller sends it verbatim). */

export interface SlashCommand {
  name: string
  hint: string
  desc: string
  /** true when the command takes an argument (<name> / <level>) */
  args: boolean
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: '/compact', hint: '/compact', desc: 'Summarize the older messages of this conversation', args: false },
  { name: '/clear', hint: '/clear', desc: 'Start a new empty session in this project', args: false },
  // row 48 part 1: /mode is gone with the mode selector; every run gets the
  // union of all tools and the permission mode is the only gate
  { name: '/model', hint: '/model <name>', desc: 'Select a model by name', args: true },
  { name: '/think', hint: '/think <off|low|medium|high|auto>', desc: 'Set the reasoning level', args: true },
]

export interface SlashPrefix {
  /** the text starts with '/' and the first token has no space yet */
  active: boolean
  /** the token typed so far ('/' included), '' when only '/' was typed */
  token: string
}

/** True while the suggestion menu should be open: the text starts with '/'
    and the first token is still incomplete (no space typed yet). A newline
    closes it (the text is no longer a single command line). */
export function slashPrefix(text: string): SlashPrefix {
  if (!text.startsWith('/')) return { active: false, token: '' }
  if (text.includes('\n')) return { active: false, token: '' }
  const firstLine = text.split('\n', 1)[0]
  const space = firstLine.indexOf(' ')
  if (space !== -1) return { active: false, token: '' }
  return { active: true, token: firstLine }
}

/** The commands whose name starts with the typed token (case-insensitive).
    An empty token ('/' alone) lists every command. */
export function filterSlash(token: string): SlashCommand[] {
  const t = token.toLowerCase()
  return SLASH_COMMANDS.filter((c) => c.name.toLowerCase().startsWith(t))
}

export interface ResolvedSlash {
  /** the command name without the leading '/' ('compact', 'model', ...) */
  command: 'compact' | 'clear' | 'model' | 'think'
  /** the argument after the command ('' when none was typed) */
  arg: string
}

/** Resolves the composer text to a command + argument. Returns null when the
    text is not a slash command or the word is unknown: the caller then sends
    the text as a normal message. Only the first line is considered; the rest
    of a multi-line text makes it a normal message. */
export function resolveSlash(text: string): ResolvedSlash | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  if (trimmed.includes('\n')) return null
  const space = trimmed.indexOf(' ')
  const word = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase()
  const arg = (space === -1 ? '' : trimmed.slice(space + 1)).trim()
  const found = SLASH_COMMANDS.find((c) => c.name === word)
  if (!found) return null
  switch (word) {
    case '/compact': return { command: 'compact', arg: '' }
    case '/clear': return { command: 'clear', arg: '' }
    case '/model': return { command: 'model', arg }
    case '/think': return { command: 'think', arg }
    default: return null
  }
}