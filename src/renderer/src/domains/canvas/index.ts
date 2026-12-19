/* canvas: public API (the only module other domains import) */
export { leaveExpandedCanvas, canvasExpanded, applyCanvasViewport } from './internal/viewport'
export { renderArtifactsList, setRightView, canvasViewOpen } from './internal/view'
export { syncMessageArtifacts, toggleChatCanvas, openRunFileInCanvas } from './internal/controller'
// row 87 item 6: the editor's html preview serves through this path
export { servedInline, serveArtifacts } from './internal/serve'
