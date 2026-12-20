/* Public API of the safety domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { RUN_ID_PATTERN, RunCheckpoint, diffRunFile, isInternalPath, isPurrSegment, pruneUndo, readRunFile, undoDir, undoRun } from './internal/checkpoints'
export { CALL_TIMEOUT_MS, IdenticalCallGuard, MAX_TURN_TOKENS, STEP_TIMEOUT_MS, assertShellArgv, isSensitiveFileName, noSymlinkBelow, resolveContainedPath, tokenizeCommand } from './internal/guards'
export type { ContainmentContext, ShellPurrException } from './internal/guards'
export { CASE_INSENSITIVE_FS, argvProtectedHit, buildProtectedList, crossesProtected, defaultProtectedFolders, isProtectedPath, protectedBelowRoot } from './internal/protectedPaths'
export { firstSegmentBelow, realPathWithin } from './internal/readContainment'
