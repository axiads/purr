/**
 * Row 64 part 2: the PDF renderer and the file-placement helpers of the
 * export. The PDF is Electron's printToPDF in a HIDDEN window - the same
 * pattern export:pdf (run reports) already uses in index.ts; the row asks
 * for A4, background graphics on and no header/footer, which is what the
 * options below pin. The helpers (existsPath, uniquePath) serve the
 * "never overwriting without asking" rule of the Save as path.
 */
import { promises as fs } from 'node:fs'
import { join, parse } from 'node:path'

/** Renders one html document to PDF bytes: a hidden sandboxed window
    loads the document from a temp file, printToPDF answers, both are gone
    afterwards. A4, backgrounds on, no header/footer (row 64 part 2).
    Electron is loaded INSIDE the function: this module sits behind the
    documents domain index, which the pure unit scripts import (the
    electron package is not importable outside the main process). */
export async function renderPdfFromHtml(html: string): Promise<Buffer> {
  const { BrowserWindow, app } = await import('electron')
  // row 85 (F20): a private folder (mkdtemp, 0700) and an exclusive create,
  // never a guessable name in the shared temp folder that a planted symlink
  // could redirect
  const dir = await fs.mkdtemp(join(app.getPath('temp'), 'purr-export-'))
  const tmp = join(dir, 'export.html')
  try {
    await fs.writeFile(tmp, html, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (e) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  try {
    await win.loadFile(tmp)
    return await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      displayHeaderFooter: false,
    })
  } finally {
    if (!win.isDestroyed()) win.destroy()
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function existsPath(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** 'name (2).ext', 'name (3).ext', ...: the first free name next to a
    taken one (the Save as path's "Save a copy" answer). */
export async function uniquePath(p: string): Promise<string> {
  const { dir, name, ext } = parse(p)
  for (let i = 2; i < 1000; i++) {
    const candidate = join(dir, `${name} (${i})${ext}`)
    if (!(await existsPath(candidate))) return candidate
  }
  throw new Error('Could not find a free file name')
}