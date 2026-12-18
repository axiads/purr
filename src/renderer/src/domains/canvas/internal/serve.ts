/* canvas: the served-artifacts map main keeps for the purr-artifact: scheme,
   and the html preview frame */
import { api } from '../../../shell'
import type { Artifact, ArtifactVersion } from '../../../../../shared/artifacts'
import { applyCanvasViewport } from './viewport'
import { artifactColorScheme } from './view'
/* row 42 review 1 F1: main keeps ONE served map and every artifacts:serve
   call replaces it whole (row 24). The canvas and the inline html previews of
   row 42 part 10 share it, so every call serves the union: the canvas
   artifact's versions first, then the inline previews of this session, newest
   first, within main's 64-entry cap. A session switch clears both. */
const ARTIFACT_SERVE_MAX_ENTRIES = 64
let servedCanvas: { id: string; n: number; content: string }[] = []
export const servedInline = new Map<string, { id: string; n: number; content: string }>()
/** content -> a transient id, for an inline preview whose fence is not (yet)
    a registered version: an answer still streaming, or one from before the
    artifact registry. Never stored on the session. */
export const transientInlineIds = new Map<string, string>()

/** Row 64 part 4: the theme the served document follows, resolved from the
    app's own CSS variables so both themes work without hard-coded colours.
    The thumb is --text-3 (the app's scrollbar-range grey); the hover step
    is --text-2: darker in the light theme (the row's "hover darker") and
    the app's own lighter-in-dark convention in the dark theme. */
function artifactTheme(): { colorScheme: 'light' | 'dark'; thumb: string; thumbHover: string } {
  const scheme = artifactColorScheme()
  const cs = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback
  return {
    colorScheme: scheme,
    thumb: read('--text-3', scheme === 'light' ? '#8A93A2' : '#5B6479'),
    thumbHover: read('--text-2', scheme === 'light' ? '#5F6673' : '#8A93A2'),
  }
}

export function serveArtifacts(sessionId: string): Promise<boolean> {
  const entries = [...servedCanvas]
  const inline = [...servedInline.values()].reverse()
  for (const e of inline) {
    if (entries.length >= ARTIFACT_SERVE_MAX_ENTRIES) break
    if (!entries.some((x) => x.id === e.id && x.n === e.n)) entries.push(e)
  }
  return api.artifacts.serve({ sessionId, entries, theme: artifactTheme() })
}

export function clearServedArtifacts(): void {
  servedCanvas = []
  servedInline.clear()
  transientInlineIds.clear()
}

/** The html preview: register the artifact's versions with main, then point
    a sandboxed iframe at purr-artifact://<id>/<n>. The iframe exists before
    the await so a re-render meanwhile can drop it (the contains() check). */
export async function renderHtmlCanvasPreview(body: HTMLElement, a: Artifact, v: ArtifactVersion): Promise<void> {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts')
  // owner 2026-12-18: aria-label, not title: the title attribute popped a
  // browser tooltip over the canvas on hover
  frame.setAttribute('aria-label', `Artifact preview: ${a.title}`)
  // owner 2026-12-18: the preview iframe keeps no frame line
  frame.style.border = 'none'
  frame.style.borderRadius = '8px'
  // row 45 part 6: the preview frame's scrollbars follow the app theme
  frame.dataset.artifactFrame = '1'
  frame.style.colorScheme = artifactColorScheme()
  body.appendChild(frame)
  // row 58 part 3 (was row 34 A3): the frame always fills the body, the
  // panel width; never a fixed height
  applyCanvasViewport()
  servedCanvas = a.versions.map((ver) => ({ id: a.id, n: ver.n, content: ver.content }))
  try {
    await serveArtifacts(a.sessionId)
  } catch (err) {
    frame.remove()
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.textContent = `Could not register the artifact for serving: ${err instanceof Error ? err.message : String(err)}`
    body.appendChild(hint)
    return
  }
  if (!document.body.contains(frame)) return // the canvas re-rendered meanwhile
  frame.src = `purr-artifact://${a.id}/${v.n}`
}
