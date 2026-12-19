/* shell: public API (layout, panels, theme, DOM helpers, the UI event bus) */
export { on, emit } from './bus'
export { setPersistBody, schedulePersist, flushPersist } from './persist'
export { api, toast, $$, esc, CHECK_SVG, fmtSize, LOGO_SVG, basename, dirname, $ } from './dom'
export { settings, setSettings } from './settings'
export { applySplitLayout, leaveExpandedEditor, closeEditorView, openEditorView, setEditorExpanded, editorExpanded, editorSplitRatio, initSplitDivider, chatDockWidth, setEditorSplitRatio, setChatDockWidth } from './split'
export { applyExpandedGeometry, positionDragHandle, applyRightPanelWidth, initRightPanelDrag, syncRightPanelVisibility } from './layout'
export { setLayoutHooks, renderAll, setRenderAll } from './hooks'
export { initTooltips, hideTip } from './tooltip'
