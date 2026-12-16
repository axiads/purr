/* Public API of the memory domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { EXTRACT_MAX_TOKENS, EXTRACT_PROMPT, addFact, extractThrottleAllows, factsForContext, initMemoryDir, listFacts, loadMemory, pendingMemoryWrites, meetsExtractThreshold, normalizeFactKey, parseExtracted, removeFact } from './internal/memory'
export type { MemoryFact } from './internal/memory'
export { currentState, getApprovals, getProjects, getSettings, loadState, onSettingsSaved, pendingStoreWrites, protectedFolders, recordApprovals, setProjects, setSettings } from './internal/store'
export { UnapprovedFolderError, fileApproved, folderApproved, unapprovedFolderMessage } from './internal/approvals'
export type { Approvals } from './internal/approvals'
