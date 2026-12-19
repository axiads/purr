/* Public API of the memory domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { AGENT_LINE_MAX_CHARS, EXTRACT_MAX_TOKENS, EXTRACT_PROMPT, addFact, buildConversation, applyOps, extractThrottleAllows, factsForScope, formatMemoryBlock, initMemoryDir, listFacts, loadMemory, memoryV1Backup, parseOps, pendingMemoryWrites, meetsExtractThreshold, normalizeFactKey, removeFact, updateFact } from './internal/memory'
export type { AddFactOutcome, AddFactStatus, BudgetRefusal, GroundedFact, UpdateFactOutcome } from './internal/memory'
export type { MemoryFact, MemoryTarget } from './internal/memory'
export { currentState, getApprovals, getProjects, getSettings, getWindowBounds, loadState, normalizeWindowBounds, onSettingsSaved, pendingStoreWrites, protectedFolders, recordApprovals, setProjects, setSettings, setWindowBounds } from './internal/store'
export { UnapprovedFolderError, fileApproved, folderApproved, unapprovedFolderMessage } from './internal/approvals'
export type { Approvals } from './internal/approvals'
