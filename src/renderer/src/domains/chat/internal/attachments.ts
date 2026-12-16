/* chat: the session's attached files as composer chips, and the file preview
   modal */
import { cur, ensureMeta } from '../../workspace'
import { $, renderAll, toast, schedulePersist, fmtSize, api, esc } from '../../../shell'
import type { FileInfo } from '../../../../../shared/contracts/types'
import { attachmentChip } from '../../../../../shared/layoutUx'
import { fileIconSvg, fileIcon } from '../../../fileIcons'
import { selectedModel } from '../../providers'
import { pendingImages, setPendingImages } from './images'
import { refreshFilesCtxCache, updateComposerCtx } from './meter'
// row 45 part 5: renderCapabilities is gone with the 'Current mode
// capabilities' section; the mode stays visible in the composer dropdown
// (syncModeUI) and on the run card ('Auto: Code', agentView).

/* row 42 part 5: the suggestion chips above the composer are gone entirely
   (with their code); the empty-session state keeps its existing text. */

/* ---------------- real files ---------------- */

/** Row 47 part 5: the session's attached files as chips inside the composer
    frame, right above the input (the 'Files in context' section of the right
    panel is gone): the row 43 file icon, the name, the muted size, the full
    path in the title, an x that removes the file from the session. A click
    on the chip opens the preview, as the old row did. */
export async function renderActiveFiles(): Promise<void> {
  const s = cur()
  const box = $('#composerFiles')
  if (!box) return
  const chips: HTMLElement[] = []
  for (const fid of s.files) {
    let f: FileInfo | null = null
    try {
      f = await ensureMeta(fid)
    } catch {
      f = null
    }
    const model = attachmentChip(fid, f ? f.size : null)
    const chip = document.createElement('span')
    // the row 43 tab chip look (.act + .etab: icon, name, x)
    chip.className = 'act etab'
    chip.dataset.path = fid
    chip.title = model.title
    chip.setAttribute('role', 'button')
    chip.tabIndex = 0
    chip.style.cursor = 'pointer'
    chip.style.maxWidth = '240px'
    const ico = document.createElement('span')
    ico.className = 'etab-ico'
    ico.innerHTML = fileIconSvg(fileIcon(model.name), 14)
    const nameEl = document.createElement('span')
    nameEl.className = 'etab-name'
    nameEl.textContent = model.name
    chip.append(ico, nameEl)
    if (model.size) {
      const size = document.createElement('span')
      size.className = 'mono'
      size.style.color = 'var(--text-3)'
      size.style.fontSize = '9.5px'
      size.style.flex = 'none'
      size.textContent = model.size
      chip.appendChild(size)
    }
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'etab-x'
    x.textContent = '\u00d7'
    x.title = model.removeLabel
    x.setAttribute('aria-label', model.removeLabel)
    chip.appendChild(x)
    const info = f
    chip.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('.etab-x')) return
      if (info) void openPreview(info)
    })
    x.addEventListener('click', (ev) => {
      ev.stopPropagation()
      s.files = s.files.filter((p) => p !== fid)
      void renderAll()
      toast(`Detached: ${model.name}`)
      schedulePersist()
    })
    chips.push(chip)
  }
  // row 48 part 7: the pending images as chips (row 47 part 5 chip look:
  // thumbnail + name + x); a model without vision says so ON the chip and
  // the send sends nothing hidden
  const visionOk = selectedModel()?.vision === true
  for (const im of pendingImages) {
    const chip = document.createElement('span')
    chip.className = 'act etab'
    chip.style.cssText = 'max-width:200px;'
    chip.title = visionOk ? im.name : `${im.name} - this model cannot see images`
    const ico = document.createElement('span')
    ico.className = 'etab-ico'
    const thumb = document.createElement('img')
    thumb.src = im.thumb
    thumb.alt = im.name
    thumb.style.cssText = 'width:14px;height:14px;object-fit:cover;border-radius:2px;display:block;'
    ico.appendChild(thumb)
    const nameEl = document.createElement('span')
    nameEl.className = 'etab-name'
    nameEl.textContent = im.name
    chip.append(ico, nameEl)
    if (!visionOk) {
      const warn = document.createElement('span')
      warn.style.cssText = 'font-size:9.5px;color:var(--warn);flex:none;white-space:nowrap;'
      warn.textContent = 'cannot see images'
      chip.appendChild(warn)
    }
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'etab-x'
    x.textContent = '\u00d7'
    x.title = 'Remove the image'
    x.setAttribute('aria-label', 'Remove the image')
    x.addEventListener('click', (ev) => {
      ev.stopPropagation()
      setPendingImages(pendingImages.filter((p) => p.id !== im.id))
      void renderActiveFiles()
    })
    chip.appendChild(x)
    chips.push(chip)
  }
  box.textContent = ''
  for (const c of chips) box.appendChild(c)
  box.style.display = chips.length > 0 ? 'flex' : 'none'
  // row 23: refresh the meter's files part (parsed once per file change),
  // then the meter itself (file attach/detach is one of its triggers)
  await refreshFilesCtxCache(s)
  updateComposerCtx()
}

/** row 77 part 3: the attached DOCX/XLSX the modal's 'Open in the default
    app' opens (null: the button is hidden) */
let previewOpenPath: string | null = null

async function openPreview(f: FileInfo): Promise<void> {
  $('#previewTitle').textContent = `${f.name} · ${fmtSize(f.size)}`
  previewOpenPath = /\.(docx|xlsx)$/i.test(f.name) ? f.path : null
  $('#btnPreviewOpenDefault').style.display = previewOpenPath ? '' : 'none'
  const box = $('#previewContent')
  box.innerHTML = '<div class="empty-hint">Reading file...</div>'
  $('#previewModal').classList.add('open')
  try {
    const r = await api.fs.readFile(f.path)
    if (r.kind === 'image') {
      box.innerHTML = `<img class="preview-img" src="${r.dataUrl}" alt="Preview of ${esc(f.name)}">`
    } else {
      box.innerHTML = `<div class="codebox" style="margin:0;">${esc(r.text)}</div>`
    }
  } catch (err) {
    box.innerHTML = `<div class="empty-hint">${esc(err instanceof Error ? err.message : String(err))}</div>`
  }
}
$('#btnPreviewClose').addEventListener('click', () => $('#previewModal').classList.remove('open'))
$('#btnPreviewOpenDefault').addEventListener('click', () => {
  const p = previewOpenPath
  if (!p) return
  void api.fs.openDefault(p).then(
    (r) => { if (!r.ok) toast(r.error ?? 'The file could not be opened.', '!') },
    () => toast('The file could not be opened.', '!'),
  )
})
$('#previewModal').addEventListener('click', (ev) => { if (ev.target === $('#previewModal')) $('#previewModal').classList.remove('open') })
