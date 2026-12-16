/* Public API of the documents domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { LIST_DEPTH_DEFAULT, LIST_DEPTH_MAX, RegexFileSearcher, SEARCH_FILE_MAX_BYTES, SEARCH_MAX_HITS, SEARCH_WALK_MAX_ENTRIES, formatNotListedLine, formatNumberedRead, formatTreeLines, isBinaryBuffer, isBinaryExt, matchesGlob, walkTree } from './internal/codeTools'
export * as files from './internal/files'
export { ALLOWED_EXTENSIONS, assertSafePath, extOf, listFolder, parseDocumentFile, writeFileContent } from './internal/files'
export { buildDocDigest } from './internal/parsers/digest'
export { loadInstructions } from './internal/projects'
export { writeGate } from './internal/writeGate'
export { persistedReadRoots, persistedWorkRoots } from './internal/writeRoots'
export { readGate, readRefusal } from './internal/readGate'
export { assertReadAllowed, readAllowed } from './internal/readAccess'
export { approvePickedFiles, approvePickedFolder, isFolderApproved, requireApprovedFolder } from './internal/approvalActions'
// row 64 part 2: real-file export (the agent tool, the export:document IPC
// and the artifact cards' Save as share these)
export { EXPORT_EXTENSION, EXPORT_FORMATS, EXPORT_SOURCES, blocksToHtmlDocument, buildExportDocument, parseExportContent, sanitizeFileName } from './internal/exportDoc'
export type { ExportDoc, ExportFormat, ExportSource } from './internal/exportDoc'
export { existsPath, renderPdfFromHtml, uniquePath } from './internal/exportPlace'
