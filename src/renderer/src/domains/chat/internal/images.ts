/* chat: images in the composer (paste, drop, downscale, the pending list) */
import { toast, $, api } from '../../../shell'
import { nid, attachPathsToSession } from '../../workspace'
import { selectedModel } from '../../providers'
import { renderActiveFiles } from './attachments'
/* ---------------- row 48 part 7: images in the composer ---------------- */

// Limits (row 48 part 7): png/jpeg/webp/gif, 10 MB each, max 5 per message;
// downscaled to max 2048 px side in the renderer (canvas API, zero
// dependencies) before sending. Thumbnails are small data URLs (the bubble
// keeps them with the session); the full image leaves as base64 with the
// request and is never persisted.
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
const IMAGE_MAX_PER_MESSAGE = 5
const IMAGE_MAX_SIDE = 2048
const THUMB_MAX_SIDE = 256

interface PendingImage {
  id: string
  /** the full image, downscaled to 2048 px side, as a PNG data URL */
  dataUrl: string
  /** the small thumbnail data URL, kept with the message for the bubble */
  thumb: string
  name: string
}

// Renderer-only state (never persisted): the images waiting for the next send.
export let pendingImages: PendingImage[] = []

/** Downscales one image file to a data URL (max side px) with the canvas API
    (DOM only, zero dependencies). A gif flattens to its first frame (the
    canvas cannot keep animation); that is the trade the row's downscale
    rule implies. Returns null when the image cannot be decoded. */
async function imageFileToDataUrl(file: File, maxSide: number): Promise<string | null> {
  try {
    const bmp = await createImageBitmap(file)
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bmp, 0, 0, w, h)
    bmp.close()
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

/** Adds one image file (paste or drop) as a chip. The limits above decide;
    every refusal says so in a toast. */
async function addImageFile(file: File): Promise<boolean> {
  if (!IMAGE_MIMES.has(file.type)) {
    toast(`Unsupported image type: ${file.type || 'unknown'}`, '!')
    return false
  }
  if (file.size > IMAGE_MAX_BYTES) {
    toast('Image is larger than 10 MB', '!')
    return false
  }
  if (pendingImages.length >= IMAGE_MAX_PER_MESSAGE) {
    toast('At most 5 images per message', '!')
    return false
  }
  const dataUrl = await imageFileToDataUrl(file, IMAGE_MAX_SIDE)
  if (!dataUrl) {
    toast('The image could not be read', '!')
    return false
  }
  const thumb = (await imageFileToDataUrl(file, THUMB_MAX_SIDE)) ?? dataUrl
  pendingImages.push({ id: nid('img'), dataUrl, thumb, name: file.name || 'image' })
  void renderActiveFiles()
  return true
}

/** Row 48 part 7: the pending images for the next send - the base64 (no
    prefix) of the full images and their thumbnails for the bubble. A model
    without vision sends NOTHING hidden (the chip warned already); the
    thumbnails still show in the bubble. Clears the chips. */
export function takePendingImages(): { images: string[]; thumbs: string[] } {
  const imgs = pendingImages
  pendingImages = []
  void renderActiveFiles()
  if (imgs.length === 0) return { images: [], thumbs: [] }
  const thumbs = imgs.map((im) => im.thumb)
  if (selectedModel()?.vision !== true) {
    toast('This model cannot see images', '!')
    return { images: [], thumbs }
  }
  return { images: imgs.map((im) => im.dataUrl.slice(im.dataUrl.indexOf(',') + 1)), thumbs }
}

// Ctrl/Cmd+V an image: the paste becomes a chip (text pastes normally).
$<HTMLTextAreaElement>('#composerInput').addEventListener('paste', (ev) => {
  const items = ev.clipboardData?.items
  if (!items) return
  const files: File[] = []
  for (const it of Array.from(items)) {
    if (it.kind === 'file' && IMAGE_MIMES.has(it.type)) {
      const f = it.getAsFile()
      if (f) files.push(f)
    }
  }
  if (files.length === 0) return
  ev.preventDefault()
  void (async () => {
    for (const f of files) await addImageFile(f)
  })()
})

// Drag and drop on the composer: image files become chips, every other file
// attaches like the paperclip (Electron removed File.path; the preload's
// webUtils.getPathForFile gives the path).
const composerFrame = document.querySelector('.composer')
if (composerFrame) {
  composerFrame.addEventListener('dragover', (ev) => { ev.preventDefault() })
  composerFrame.addEventListener('drop', (ev) => {
    ev.preventDefault()
    const dt = (ev as DragEvent).dataTransfer
    if (!dt) return
    const files: File[] = dt.files ? Array.from(dt.files) : []
    if (files.length === 0) return
    const images = files.filter((f) => IMAGE_MIMES.has(f.type))
    const others = files.filter((f) => !IMAGE_MIMES.has(f.type))
    void (async () => {
      for (const f of images) await addImageFile(f)
      const paths: string[] = []
      for (const f of others) {
        try {
          const p = api.fs.getPathForFile(f)
          if (typeof p === 'string' && p !== '') paths.push(p)
        } catch { /* a path the platform will not give: skipped */ }
      }
      if (paths.length > 0) await attachPathsToSession(paths)
    })()
  })
}
export function setPendingImages(v: PendingImage[]): void { pendingImages = v }
