/* canvas: the toolbar buttons, Download / Save to folder, the artifact sync
   of a finalized answer, the richRender card hooks and the bus subscriptions
   (theme, resize, session change) */
import { api, toast, $, schedulePersist, on } from '../../../shell'
import { cur, saveTextFile, nid } from '../../workspace'
import type { Session } from '../../workspace'
import { artifactByteLength, ARTIFACT_MAX_BYTES, upsertArtifactVersion, newArtifactId } from '../../../../../shared/artifacts'
import type { Artifact } from '../../../../../shared/artifacts'
import { applyCanvasViewport, canvasExpanded } from './viewport'
import { canvasState, currentCanvasVersion, artifactFileName, canvasViewOpen, setRightView, renderCanvas, closeCanvasView, renderArtifactsList, openCanvas, artifactColorScheme, syncArtifactFrameColorScheme } from './view'
import { transientInlineIds, servedInline, serveArtifacts, clearServedArtifacts } from './serve'
import { parseRichBlocks, setArtifactHooks } from '../../../richRender'
/** Download: the existing dialog:save + fs:write-file pair (row 24); the
    dialog opens in the session's work folder when it has one. */
async function downloadArtifact(): Promise<void> {
  const a = canvasState?.artifact
  const v = currentCanvasVersion()
  if (!a || !v) return
  const name = artifactFileName(a, v)
  let chosen: string | null
  try {
    chosen = await api.fs.saveDialog(name, cur()?.workFolder ?? null)
  } catch (err) {
    toast(`Could not open the save dialog: ${err instanceof Error ? err.message : String(err)}`, '!')
    return
  }
  if (!chosen) { toast('Save cancelled'); return }
  try {
    await api.fs.writeFile(chosen, v.content)
    toast(`Saved: ${chosen}`)
  } catch (err) {
    toast(`Write error: ${err instanceof Error ? err.message : String(err)}`, '!')
  }
}

/** Save to folder: the existing saveTextFile pattern (work folder first,
    the dialog as fallback). */
async function saveArtifactToFolder(): Promise<void> {
  const a = canvasState?.artifact
  const v = currentCanvasVersion()
  if (!a || !v) return
  await saveTextFile(artifactFileName(a, v), v.content)
}

$('#btnCanvasOpen').addEventListener('click', () => {
  if (canvasViewOpen) setRightView('normal')
  else { setRightView('canvas'); renderCanvas() }
})
$('#canvasCloseBtn').addEventListener('click', closeCanvasView)
$('#canvasPrevBtn').addEventListener('click', () => {
  if (!canvasState || canvasState.versionIdx === 0) return
  canvasState.versionIdx -= 1
  renderCanvas()
})
$('#canvasNextBtn').addEventListener('click', () => {
  if (!canvasState || canvasState.versionIdx >= canvasState.artifact.versions.length - 1) return
  canvasState.versionIdx += 1
  renderCanvas()
})
$('#canvasCodeBtn').addEventListener('click', () => {
  if (!canvasState) return
  canvasState.mode = 'code'
  renderCanvas()
})
$('#canvasPreviewBtn').addEventListener('click', () => {
  if (!canvasState || canvasState.artifact.kind === 'code') return
  canvasState.mode = 'preview'
  renderCanvas()
})
$('#canvasCopyBtn').addEventListener('click', () => {
  const v = currentCanvasVersion()
  if (!v) return
  void (async () => {
    try {
      await navigator.clipboard.writeText(v.content)
      toast('Artifact copied to clipboard')
    } catch {
      toast('Could not copy to clipboard', '!')
    }
  })()
})
$('#canvasDownloadBtn').addEventListener('click', () => { void downloadArtifact() })
$('#canvasSaveBtn').addEventListener('click', () => { void saveArtifactToFolder() })

/** Row 24 (§2.3): one finalized agent answer may carry artifact fences.
    Each is upserted into the session by title (same title -> a new version,
    max ARTIFACT_MAX_VERSIONS, oldest dropped; over ARTIFACT_MAX_BYTES the
    fence stays a code block and gets the row's toast). Runs once per
    finalized message (the stream done handler; row 49 part 2 removed the
    demo stream end that used to call it too); a re-render never re-registers. */
export function syncMessageArtifacts(s: Session, m: { id?: string; text: string }): void {
  if (!m.text.includes('```artifact')) return // cheap gate: no fence, nothing to do
  if (!m.id) m.id = nid('m')
  const blocks = parseRichBlocks(m.text)
  for (const b of blocks) {
    if (b.kind !== 'artifact') continue
    // row 58 part 1 (d): an unclosed fence or a body with the truncation
    // marker is never a version (the card says it is incomplete)
    if (b.incomplete) continue
    if (artifactByteLength(b.text) > ARTIFACT_MAX_BYTES) {
      toast('Too large for the canvas', '!')
      continue
    }
    const r = upsertArtifactVersion(s.artifacts ??= [], {
      sessionId: s.id,
      title: b.meta.title,
      kind: b.meta.kind,
      ...(b.meta.lang !== undefined ? { lang: b.meta.lang } : {}),
      content: b.text,
      msgId: m.id,
    })
    if (r.tooLarge) { toast('Too large for the canvas', '!'); continue }
    // "the canvas jumps to it": an open canvas for this artifact follows the
    // new version (plan §2.3 failure table)
    if (canvasState && canvasState.artifact === r.artifact) {
      canvasState.versionIdx = r.artifact.versions.length - 1
      renderCanvas()
    }
  }
  // row 42 part 10: the right panel's list shows the new version count
  renderArtifactsList()
}

// row 24: the card and the html code block reach the session state through
// these hooks (the setRichNotifier pattern): richRender stays pure, the
// renderer owns the artifacts
function openFenceArtifact(meta: { kind: Artifact['kind']; lang?: string; title: string }, text: string): void {
  const s = cur()
  if (!s) return
  s.artifacts ??= []
  const existing = s.artifacts.find((x) => x.title === meta.title)
  if (existing) { openCanvas(existing); return }
  // a card whose artifact was never registered (a persisted session from
  // before the feature, or an answer finalized before this code existed):
  // register it now, from the card's own text
  const r = upsertArtifactVersion(s.artifacts, {
    sessionId: s.id, title: meta.title, kind: meta.kind,
    ...(meta.lang !== undefined ? { lang: meta.lang } : {}),
    content: text, msgId: '',
  })
  if (r.tooLarge) { toast('Too large for the canvas', '!'); return }
  schedulePersist()
  openCanvas(r.artifact!)
}

function openHtmlCodeArtifact(text: string): void {
  // decision (QUESTIONS.md): an ordinary html code block opens as a
  // TRANSIENT artifact - not stored on the session, one version, gone on
  // restart; only an explicit Save/Download writes it anywhere
  const artifact: Artifact = {
    id: newArtifactId(),
    sessionId: cur()?.id ?? '',
    title: 'HTML snippet',
    kind: 'html',
    versions: [{ n: 1, content: text, createdAt: Date.now(), msgId: '' }],
  }
  openCanvas(artifact)
}

setArtifactHooks({
  versionInfo: (title) => {
    const a = cur()?.artifacts?.find((x) => x.title === title)
    if (!a || !a.versions.length) return null
    return { version: a.versions[a.versions.length - 1].n, total: a.versions.length }
  },
  openFence: (meta, text) => openFenceArtifact(meta, text),
  openHtmlCode: (text) => openHtmlCodeArtifact(text),
  // row 64 part 2: the cards' 'Save as' - one real file in the asked
  // format, produced by main (the same builders as the export_document
  // tool): the session work folder when there is one, else the save
  // dialog; main never overwrites without asking
  saveAs: (meta, text, format, extra) => {
    void (async () => {
      const s = cur()
      // csv/xlsx of a chart take its table; any other format of a chart
      // takes the markdown rendering of the same data (markdown source,
      // never read as html); an artifact's own text keeps its kind
      const isTable = (format === 'csv' || format === 'xlsx') && !!extra?.tableContent
      const source = isTable ? 'table' : extra?.markdown ? 'markdown' : meta.kind === 'html' || meta.kind === 'svg' ? 'html' : 'markdown'
      const content = isTable ? (extra?.tableContent ?? '') : (extra?.markdown ?? text)
      try {
        const saved = await api.export.document({ format, source, content, fileName: meta.title, baseDir: s?.workFolder ?? null })
        if (saved) toast(`Saved: ${saved}`)
        else toast('Save cancelled')
      } catch (err) {
        toast(`Export error: ${err instanceof Error ? err.message : String(err)}`, '!')
      }
    })()
  },
  // row 42 part 10: the artifact inline block's Download - the same
  // dialog:save + fs:write-file pair as the canvas Download
  download: (meta, text) => {
    void (async () => {
      const s = cur()
      const a = s?.artifacts?.find((x) => x.title === meta.title)
      const v = a?.versions[a.versions.length - 1]
      const name = a && v ? artifactFileName(a, v) : `${meta.title}`
      let chosen: string | null
      try {
        chosen = await api.fs.saveDialog(name, s?.workFolder ?? null)
      } catch (err) {
        toast(`Could not open the save dialog: ${err instanceof Error ? err.message : String(err)}`, '!')
        return
      }
      if (!chosen) { toast('Save cancelled'); return }
      try {
        await api.fs.writeFile(chosen, text)
        toast(`Saved: ${chosen}`)
      } catch (err) {
        toast(`Write error: ${err instanceof Error ? err.message : String(err)}`, '!')
      }
    })()
  },
  // row 42 part 10: the html inline preview reuses the canvas's serving
  // path - the version is registered with main (api.artifacts.serve) and the
  // sandboxed iframe points at purr-artifact://<id>/<n>, so the same CSP,
  // network and navigation guards apply (row 24); a fixed height stands in
  // for the canvas body.
  // Review 1 F1: the preview shows THIS message's version (same title, same
  // content), never the newest one of the title; rendering registers nothing
  // on the session (a streaming answer re-renders every 150 ms and the
  // finalized message registers its version itself) - a fence with no
  // registered version yet previews through a transient id; and the serve
  // call sends the union with the canvas and the other previews
  // (serveArtifacts), since main's map is replaced whole by every call.
  inlineHtml: (meta, text) => {
    const s = cur()
    if (!s) return null
    if (artifactByteLength(text) > ARTIFACT_MAX_BYTES) return null
    const a = s.artifacts?.find((x) => x.title === meta.title) ?? null
    const own = a ? [...a.versions].reverse().find((ver) => ver.content === text) ?? null : null
    let servedId: string
    let servedN: number
    if (a && own) {
      servedId = a.id
      servedN = own.n
    } else {
      servedId = transientInlineIds.get(text) ?? newArtifactId()
      transientInlineIds.set(text, servedId)
      servedN = 1
    }
    const sessionId = s.id
    const wrap = document.createElement('div')
    wrap.style.display = 'flex'
    wrap.style.flexDirection = 'column'
    wrap.style.gap = '6px'
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    // owner 2026-12-18: aria-label, not title: the title attribute popped a
    // browser tooltip over the canvas on hover
    frame.setAttribute('aria-label', `Artifact preview: ${meta.title}`)
    // row 45 part 6 (owner fix 2026-12-15): the preview iframe IS the ONE
    // frame of an html artifact - it keeps its own edge, the toolbar above
    // it stays unbordered
    // owner 2026-12-18: the preview iframe keeps no frame line
    frame.style.border = 'none'
    frame.style.borderRadius = '8px'
    frame.style.width = '100%'
    frame.style.height = '320px'
    // row 45 part 6: the preview frame's scrollbars follow the app theme
    frame.dataset.artifactFrame = '1'
    frame.style.colorScheme = artifactColorScheme()
    wrap.appendChild(frame)
    // row 45 part 6: the duplicate bottom 'Open in canvas' is gone; the
    // card keeps ONE open control (the title row's, top right)
    servedInline.delete(`${servedId}/${servedN}`)
    servedInline.set(`${servedId}/${servedN}`, { id: servedId, n: servedN, content: text })
    void (async () => {
      try {
        await serveArtifacts(sessionId)
      } catch (err) {
        frame.remove()
        const hint = document.createElement('div')
        hint.className = 'empty-hint'
        hint.textContent = `Could not register the artifact for serving: ${err instanceof Error ? err.message : String(err)}`
        wrap.appendChild(hint)
        return
      }
      if (!document.body.contains(frame)) return // the message re-rendered meanwhile
      frame.src = `purr-artifact://${servedId}/${servedN}`
    })()
    return wrap
  },
})


// the shell's window resize, split in two around the split re-measure (the
// order of the single handler it was)
on('layout:resize-start', () => {
  if (canvasExpanded && canvasViewOpen) {
    const sec = $('#canvasSection')
    const main = $('main')
    if (sec && main) sec.style.left = `${Math.round(main.getBoundingClientRect().left)}px`
  }
})
on('layout:resized', () => {
  if (canvasViewOpen) applyCanvasViewport()
})
// Row 45 part 6: the preview frames follow the theme
on('theme:changed', () => { syncArtifactFrameColorScheme() })
// the shown session changes: its canvas closes (a switch also empties the
// served map, so the old session's artifacts stay unreachable)
on('session:leaving', ({ reason }) => {
  closeCanvasView()
  if (reason === 'switch') clearServedArtifacts()
})
// row 24: an open canvas for a deleted session closes with it
on('session:deleted', ({ id }) => {
  if (canvasState?.artifact.sessionId === id) closeCanvasView()
})
