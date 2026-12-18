/* Public API of the memory domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { EXTRACT_MAX_TOKENS, EXTRACT_PROMPT, addFact, applyOps, curatorEditableIds, extractThrottleAllows, factsForContext, formatMemoryBlock, initMemoryDir, listFacts, loadMemory, parseOps, pendingMemoryWrites, meetsExtractThreshold, normalizeFactKey, removeFact, updateFact } from './internal/memory'
export type { MemoryOp } from './internal/memory'
export type { MemoryFact } from './internal/memory'
export { currentState, getApprovals, getProjects, getSettings, getWindowBounds, loadState, normalizeWindowBounds, onSettingsSaved, pendingStoreWrites, protectedFolders, recordApprovals, setProjects, setSettings, setWindowBounds } from './internal/store'
export { UnapprovedFolderError, fileApproved, folderApproved, unapprovedFolderMessage } from './internal/approvals'
export type { Approvals } from './internal/approvals'
