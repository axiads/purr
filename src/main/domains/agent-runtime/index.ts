/* Public API of the agent-runtime domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { handleRunDiffRequest, handleRunFileRequest, handleUndoRequest } from './internal/agentUndo'
export { confirmAgentRun, startAgentRun, steerAgentRun, stopAgentRun } from './internal/loop'
export { dropMemorySnapshot, invalidateMemorySnapshots, memorySnapshotFor } from './internal/memorySnapshot'
export { extractFactsForSession } from './internal/memoryExtract'
export { processRegistry } from './internal/processes'
export { SenderRuns, type RunRoute } from './internal/senderRuns'
export { applyChatSummary } from './internal/sessionCompact'
