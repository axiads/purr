/* ============================================================
   Row 79 (O5): the PATH of purr started from Finder / the Dock on macOS.

   An app started from Finder inherits the environment of launchd, not of
   the user's login shell, so the lines a shell config adds (Homebrew's
   installer asks the user to add `eval "$(<prefix>/bin/brew shellenv)"`
   to the shell's config file, docs.brew.sh/Installation) never reach it:
   node, npm, git or python installed by Homebrew were "not found" in
   run_shell, start_process and MCP stdio servers, while the same command
   worked in Terminal. Homebrew's default prefixes are /opt/homebrew on
   Apple Silicon and /usr/local on Intel (docs.brew.sh/Installation,
   docs.brew.sh/FAQ).

   At startup, on macOS only, the two bin folders are appended to PATH
   when missing: appended, so whatever PATH already orders first (a PATH
   purr was started with from a terminal) keeps winning. Pure apart from
   the caller assigning the result: importable from the unit tests.
   ============================================================ */

/** The folders added on macOS, in this order. */
export const MAC_EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin'] as const

/** PATH with MAC_EXTRA_PATH appended where missing (macOS only; any other
    platform gets `current` back unchanged). An empty PATH gets the folders
    alone. Entries compare after dropping one trailing '/'. */
export function withMacToolPaths(current: string | undefined, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'darwin') return current
  const parts = (current ?? '').split(':').filter((p) => p !== '')
  const have = new Set(parts.map((p) => (p.length > 1 ? p.replace(/\/$/, '') : p)))
  for (const dir of MAC_EXTRA_PATH) if (!have.has(dir)) parts.push(dir)
  return parts.join(':')
}
