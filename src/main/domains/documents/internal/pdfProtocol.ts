/**
 * Row 77 (pdf-preview): the read-only purr-pdf:// protocol that feeds
 * Chromium's built-in PDF viewer in the editor tab.
 *
 * purr-pdf://work/<sessionId>/<rel...> serves exactly one kind of thing: a
 * regular .pdf file (bytes starting with '%PDF-') inside the work folder of
 * a persisted session, resolved by main (workFolderForSession, the same
 * approved-folder rule as every explorer:* channel) and contained by the
 * Explorer's rules on the real path (readPdfForView: never .purr, never a
 * protected folder, no symlink below the folder, ../ and absolute paths
 * refused). GET only; nothing is ever written; the renderer never sends an
 * absolute path. Anything else is a 404 (403 for a refused path), with no
 * detail that names a file outside the folder.
 *
 * Verified on Electron 45.7.0 (scratch probe, REPORT.md): the viewer loads
 * in an <iframe> of the sandboxed main window with webPreferences.plugins
 * left at its default (false), the frame and the viewer each run in their
 * own renderer process, and the iframe `sandbox` attribute stops the viewer
 * from loading at all, so isolation comes from the separate origin and
 * process, the no-fetch scheme and the main window's navigation guard.
 */
import { ipcMain, net, protocol } from 'electron'
import { PDF_SCHEME, parsePdfViewUrl } from '../../../../shared/pdfView'
import { readPdfForView } from './explorer'
import { workFolderForSession } from './explorerIpc'

/** Response headers of every served PDF. nosniff keeps the type what main
    says it is; no-store makes a re-exported file show its new bytes. */
export const PDF_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'application/pdf',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'",
}

/** The handler body, separated from protocol.handle for the runtime checks. */
export async function servePdfRequest(method: string, rawUrl: string): Promise<Response> {
  if (method !== 'GET') return new Response('Method not allowed', { status: 405 })
  const parsed = parsePdfViewUrl(rawUrl)
  if (!parsed) return new Response('Not found', { status: 404 })
  let workFolder: string | null
  try {
    workFolder = await workFolderForSession(parsed.sessionId)
  } catch {
    return new Response('Forbidden', { status: 403 })
  }
  if (workFolder === null) return new Response('Not found', { status: 404 })
  let bytes: Buffer
  try {
    bytes = await readPdfForView(workFolder, parsed.rel)
  } catch {
    return new Response('Forbidden', { status: 403 })
  }
  return new Response(new Uint8Array(bytes), { status: 200, headers: { ...PDF_RESPONSE_HEADERS } })
}

/** protocol.handle on the default session, after app is ready. */
export function setupPdfProtocol(): void {
  protocol.handle(PDF_SCHEME, (request) => servePdfRequest(request.method, request.url))
}

/** Row 77 runtime checks, registered ONLY under PURR_TEST_HIDDEN=1 (the
    artifacts:test-served pattern): pdf:test-fetch runs a purr-pdf: URL
    through the real protocol (net.fetch reaches custom protocols, Electron
    45.7.0 docs/api/net.md) and answers status, Content-Type and the first
    5 bytes; pdf:test-frames lists the sender window's frames, so the check
    sees Chromium's viewer frame under the purr-pdf: frame. */
export function regPdfTest(hiddenTestMode: boolean): void {
  if (!hiddenTestMode) return
  ipcMain.handle('pdf:test-fetch', async (_ev, url: unknown): Promise<{ status: number; contentType: string | null; head: string }> => {
    if (typeof url !== 'string' || !url.startsWith(`${PDF_SCHEME}:`)) throw new Error('Invalid pdf:test-fetch payload')
    const res = await net.fetch(url)
    const buf = Buffer.from(await res.arrayBuffer())
    return { status: res.status, contentType: res.headers.get('content-type'), head: buf.subarray(0, 5).toString('latin1') }
  })
  ipcMain.handle('pdf:test-frames', (ev): Array<{ url: string; parentUrl: string | null; pid: number }> =>
    ev.sender.mainFrame.framesInSubtree.map((f) => ({ url: f.url, parentUrl: f.parent?.url ?? null, pid: f.osProcessId })),
  )
}
