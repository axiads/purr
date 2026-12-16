/**
 * Operatii reale cu sistemul de fișe, expuse rendererului prin IPC.
 * Toate căile vin din dialoguri native (nu din input liber al rendererului)
 * sau din folderul de lucru ales de utilizator; oricum, fiecare cale este
 * verificată aici: trebuie să fie o cale absolută existentă.
 */
import { dialog, BrowserWindow } from 'electron'
import { promises as fs } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type { FileInfo, FileReadResult, ParsedDocument } from '../../../../shared/contracts/types'
import { parsePdf } from './parsers/pdf'
import { parseDocx } from './parsers/docx'
import { parseXlsx } from './parsers/xlsx'
import { parseCsv } from './parsers/csv'
import { readTextFile } from './parsers/text'
import { readImageFile } from './parsers/images'
import { ParseCache, type ParseCacheStats } from './parsers/parseCache'
import { writeUserFileAtomic } from '../../../lib/atomicWrite'

/** Extensii acceptate de dialogul de fișiere (cerința taskului). */
export const ALLOWED_EXTENSIONS = ['pdf', 'txt', 'md', 'csv', 'json', 'png', 'jpg', 'docx', 'xlsx']

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'csv', 'json'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg'])
const OFFICE_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx'])
const MAX_DOC_BYTES = 10 * 1024 * 1024

export function assertSafePath(path: string): void {
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
    throw new Error(`Invalid path: ${String(path).slice(0, 120)}`)
  }
}

export function extOf(name: string): string {
  return extname(name).replace('.', '').toLowerCase()
}

export async function statFile(path: string): Promise<FileInfo> {
  assertSafePath(path)
  const st = await fs.stat(path)
  if (!st.isFile()) throw new Error(`Not a file: ${path}`)
  return { path, name: basename(path), ext: extOf(path), size: st.size }
}

/** Listează fișierele dintr-un folder (doar nivel unic), cu dimensiuni reale. */
export async function listFolder(dir: string): Promise<FileInfo[]> {
  assertSafePath(dir)
  const st = await fs.stat(dir)
  if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`)
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const out: FileInfo[] = []
  for (const e of entries) {
    if (!e.isFile()) continue
    if (!ALLOWED_EXTENSIONS.includes(extOf(e.name))) continue
    const full = join(dir, e.name)
    try {
      const s = await fs.stat(full)
      out.push({ path: full, name: e.name, ext: extOf(e.name), size: s.size })
    } catch {
      // fișier șters între readdir și stat: sărim peste el
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

/** Citește conținutul real: text (brut sau parseat) sau imagine ca data URL. */
export async function readFileContent(path: string): Promise<FileReadResult> {
  assertSafePath(path)
  const st = await fs.stat(path)
  if (!st.isFile()) throw new Error(`Not a file: ${path}`)
  const ext = extOf(path)
  if (TEXT_EXTENSIONS.has(ext)) {
    return { kind: 'text', text: await readTextFile(path) }
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    const { dataUrl } = await readImageFile(path)
    return { kind: 'image', dataUrl }
  }
  if (OFFICE_EXTENSIONS.has(ext)) {
    if (st.size > MAX_DOC_BYTES) throw new Error(`File too large for preview (max ${MAX_DOC_BYTES / (1024 * 1024)} MB)`)
    const doc = await parseDocumentFile(path)
    if (doc.scanned) {
      throw new Error(`Scanned PDF (${doc.pages ?? '?'} pages): no embedded text layer; OCR is out of scope`)
    }
    if (doc.text.trim().length === 0) throw new Error(`No extractable text in ${basename(path)}`)
    return { kind: 'text', text: doc.text }
  }
  throw new Error(`Unsupported file type: .${ext}`)
}

/** Row 40 (doc follow-ups): one parse cache per app session, keyed by
    absolute path + size + mtime, LRU under the 64 MB total text cap. Every
    consumer goes through parseDocumentFile below: read_document,
    extract_table, search_in_documents (tools.ts) and the chat path's file
    context (the docs:parse IPC). */
const parseCache = new ParseCache()

/** Row 40 test-only stats (exposed through a PURR_TEST_HIDDEN-only IPC); the
    counters let the runtime checks prove a second read came from the cache. */
export function parseCacheStats(): ParseCacheStats {
  return parseCache.stats()
}

/**
 * Parsează un document pentru canalul docs:parse: text curat plus metadate
 * (pagini, foi, randuri). Fișierele scanate nu aruncă aici: contractul
 * poartă scanned: true, iar UI-ul spune ce s-a întâmplat.
 * Row 40: the result is cached by (path, size, mtime); a file whose size or
 * mtime changed is parsed again and the stale entry dropped.
 */
export async function parseDocumentFile(path: string): Promise<ParsedDocument> {
  assertSafePath(path)
  const st = await fs.stat(path)
  if (!st.isFile()) throw new Error(`Not a file: ${path}`)
  const cached = parseCache.get(path, st.size, st.mtimeMs)
  if (cached) return cached
  const ext = extOf(path)
  let doc: ParsedDocument
  if (TEXT_EXTENSIONS.has(ext)) {
    const text = await readTextFile(path)
    doc = { text }
    if (ext === 'csv') doc.rows = parseCsv(text)
  } else if (OFFICE_EXTENSIONS.has(ext)) {
    if (st.size > MAX_DOC_BYTES) throw new Error(`File too large (max ${MAX_DOC_BYTES / (1024 * 1024)} MB)`)
    const buf = await fs.readFile(path)
    if (ext === 'pdf') {
      const r = await parsePdf(buf, path)
      doc = { text: r.text, pages: r.pages, scanned: r.scanned }
    } else if (ext === 'docx') {
      doc = { text: parseDocx(buf).text }
    } else {
      const x = parseXlsx(buf)
      doc = { text: x.text, sheets: x.sheets, sheetNames: x.sheetList.map((sh) => sh.name), rows: x.rows }
    }
  } else {
    throw new Error(`Unsupported file type for docs:parse: .${ext}`)
  }
  parseCache.set(path, st.size, st.mtimeMs, doc)
  return doc
}

export async function writeFileContent(path: string, content: string): Promise<void> {
  assertSafePath(path)
  await fs.mkdir(dirname(path), { recursive: true })
  // audit 55 zone 3 (F14a): temp + fsync + rename, so a crash mid-write
  // never leaves the user's document truncated
  await writeUserFileAtomic(path, content)
}

function winOf(sender: Electron.IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(sender.sender) ?? undefined
}

function showOpen(
  sender: Electron.IpcMainInvokeEvent,
  options: Electron.OpenDialogOptions,
): Promise<Electron.OpenDialogReturnValue> {
  const win = winOf(sender)
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
}

function showSave(
  sender: Electron.IpcMainInvokeEvent,
  options: Electron.SaveDialogOptions,
): Promise<Electron.SaveDialogReturnValue> {
  const win = winOf(sender)
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}

export async function pickFolder(sender: Electron.IpcMainInvokeEvent, title = 'Choose the work folder'): Promise<string | null> {
  const { canceled, filePaths } = await showOpen(sender, {
    title,
    properties: ['openDirectory', 'createDirectory'],
  })
  if (canceled || filePaths.length === 0) return null
  return filePaths[0]
}

export async function pickFiles(sender: Electron.IpcMainInvokeEvent): Promise<string[]> {
  const { canceled, filePaths } = await showOpen(sender, {
    title: 'Choose files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Documents and data', extensions: ALLOWED_EXTENSIONS },
      { name: 'All files', extensions: ['*'] },
    ],
  })
  if (canceled) return []
  return filePaths
}

export async function saveAs(sender: Electron.IpcMainInvokeEvent, defaultName: string): Promise<string | null> {
  const { canceled, filePath } = await showSave(sender, {
    title: 'Save',
    defaultPath: defaultName,
    filters: [{ name: 'All files', extensions: ['*'] }],
  })
  if (canceled || !filePath) return null
  return filePath
}