/* shell: what the layout reads from the domains, set once by the composition
   root (main.ts). The shell never imports a domain; these late-bound reads
   keep the original checks (the canvas expanded, the project view shown)
   where the layout code makes them. */
export interface LayoutHooks {
  /** the canvas section is expanded over the main area */
  canvasExpanded(): boolean
  /** the right panel is being dragged: the canvas body re-measures */
  rightPanelDragged(): void
  /** the main area shows a project view (no session chat) */
  projectViewShown(): boolean
}

export const layoutHooks: LayoutHooks = {
  canvasExpanded: () => false,
  rightPanelDragged: () => undefined,
  projectViewShown: () => false,
}

export function setLayoutHooks(h: LayoutHooks): void {
  Object.assign(layoutHooks, h)
}

/** The full re-render (sidebar, header, chat, panels) lives in the
    composition root; the domains call it through here. */
let renderAllImpl: () => Promise<void> = () => Promise.resolve()
export function setRenderAll(fn: () => Promise<void>): void {
  renderAllImpl = fn
}
export function renderAll(): Promise<void> {
  return renderAllImpl()
}
