/* canvas: public API (the only module other domains import) */
export { leaveExpandedCanvas, canvasExpanded, applyCanvasViewport } from './internal/viewport'
export { renderArtifactsList, setRightView, canvasViewOpen } from './internal/view'
export { syncMessageArtifacts } from './internal/controller'
