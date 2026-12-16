/* Row 77 (pdf-preview): the URL shape of the read-only purr-pdf: protocol.
   Pure (no electron, no DOM): main builds the URL it hands the renderer and
   parses every request with the same two functions, and the unit gate
   imports them directly.

   purr-pdf://work/<sessionId>/<rel segment>/<rel segment>...

   The host is the constant 'work' (a standard scheme lower-cases the host,
   and a session id is case-sensitive, so the id rides in the path). Each
   segment is percent-encoded on the way out; on the way in a segment that
   decodes to '', '.', '..' or to anything holding '/', '\' or NUL is
   refused here, before main resolves the path. The containment itself
   (inside the session's work folder, never .purr, no symlink below the
   folder, real path still inside) is main's, on the real path. */

export const PDF_SCHEME = 'purr-pdf'
export const PDF_HOST = 'work'

/** Chromium's built-in PDF viewer runs as this component extension (its id
    is fixed in Chromium, extension_misc::kPdfExtensionId). The main
    window's frame-navigation guard lets a frame under a purr-pdf: frame
    load this origin and nothing else. Observed on Electron 45.7.0: the
    viewer frame navigates to chrome-extension://<this id>/<uuid>. */
export const PDF_VIEWER_EXTENSION_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

function badSegment(seg: string): boolean {
  return seg === '' || seg === '.' || seg === '..' || /[\\/\u0000]/.test(seg)
}

/** The viewer URL of `rel` (a '/'-separated path relative to the session's
    work folder), or null when the input cannot name a file. */
export function pdfViewUrl(sessionId: string, rel: string): string | null {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof rel !== 'string') return null
  const segs = rel.split('/')
  if (segs.some(badSegment) || badSegment(sessionId)) return null
  return `${PDF_SCHEME}://${PDF_HOST}/${encodeURIComponent(sessionId)}/${segs.map(encodeURIComponent).join('/')}`
}

/** The request URL back to { sessionId, rel }, or null for anything that is
    not exactly the shape pdfViewUrl builds (another host, a query, an
    encoded separator, a dot segment, an empty segment). */
export function parsePdfViewUrl(raw: string): { sessionId: string; rel: string } | null {
  if (typeof raw !== 'string') return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== `${PDF_SCHEME}:` || url.host !== PDF_HOST) return null
  if (url.username || url.password || url.port || url.search || url.hash) return null
  const rawSegs = url.pathname.split('/').slice(1)
  if (rawSegs.length < 2) return null
  const decoded: string[] = []
  for (const s of rawSegs) {
    let d: string
    try {
      d = decodeURIComponent(s)
    } catch {
      return null
    }
    if (badSegment(d)) return null
    decoded.push(d)
  }
  const [sessionId, ...relSegs] = decoded
  return { sessionId, rel: relSegs.join('/') }
}

/** The main window's rule for a sub-frame navigation (will-frame-navigate,
    non-main frames). Row 24: a purr-artifact: frame. Row 77: a purr-pdf:
    frame, and Chromium's PDF viewer extension, only as the child of a
    purr-pdf: frame. A canvas artifact frame never navigates a child to
    purr-pdf: (its own CSP has no frame-src either). Everything else is
    prevented (never opened externally). */
export function allowSubframeNavigation(url: string, parentUrl: string | null): boolean {
  if (typeof url !== 'string') return false
  if (url.startsWith('purr-artifact:')) return true
  if (url.startsWith(`${PDF_SCHEME}:`)) return !(typeof parentUrl === 'string' && parentUrl.startsWith('purr-artifact:'))
  if (url.startsWith(PDF_VIEWER_EXTENSION_ORIGIN)) return typeof parentUrl === 'string' && parentUrl.startsWith(`${PDF_SCHEME}:`)
  return false
}
