/**
 * Row 24 (extensions design §2.3): serving canvas artifacts over the private
 * purr-artifact:// protocol.
 *
 * The renderer registers the CURRENT session's artifact versions through
 * artifacts:serve; main keeps them in a map keyed `${id}/${n}` and the
 * protocol handler answers GET requests for exactly what is in the map -
 * anything else (unknown id, unknown version, another method) is refused.
 * The map is replaced whole on every serve call, which is the "cleared on
 * session switch" semantic: the renderer serves the new session's artifacts
 * (or nothing, on a switch) and main never merges across sessions.
 *
 * Security (plan §5): the served document carries its own no-network CSP in
 * the response header; the sandboxed iframe plus the will-frame-navigate
 * guard in index.ts keep the artifact from navigating the app or reaching
 * the network. Nothing here reads or writes the owner's files.
 */
import { ipcMain, protocol, type Session, type WebContents } from 'electron'
import { ARTIFACT_MAX_BYTES } from '../../../../shared/artifacts'
import { PDF_SCHEME } from '../../../../shared/pdfView'
import {
  validateArtifactThemeStyle,
  injectArtifactThemeStyle,
  type ArtifactThemeStyle,
} from './artifactStyle'

/** the private scheme; registered once, before app.whenReady, nowhere else */
export const ARTIFACT_SCHEME = 'purr-artifact'

/**
 * The artifact's own CSP, verbatim from row 24: no network, no subresources
 * except data:/blob: images, fonts and media; inline script and style are
 * allowed (that is the point of a canvas artifact). Row 24: if this header
 * turns out not to be enforced, the same policy is also injected as the
 * first <meta http-equiv> of the served document - verify-runtime V39
 * decides (its 0-hits probe check).
 */
export const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:"

/**
 * registerSchemesAsPrivileged ONCE, before app.whenReady, with standard and
 * secure privileges and nothing else (row 24, verified against Electron
 * 45.7.0 docs): standard makes the URL parse as a normal origin URL (host =
 * artifact id), secure keeps it out of mixed-content and insecure-context
 * complaints. No fetch-API, CSP-bypass or streaming privilege: the
 * artifact document must stay under its own CSP.
 */
export function registerArtifactScheme(): void {
  // row 77: protocol.registerSchemesAsPrivileged "can be called only once"
  // (Electron 45.7.0 docs/api/protocol.md), so the read-only PDF scheme is
  // registered in the same call, with the same two privileges and nothing
  // else (no fetch API, no CSP bypass, no CORS: the renderer cannot read
  // its bytes, only a frame can display them)
  protocol.registerSchemesAsPrivileged([
    { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } },
    { scheme: PDF_SCHEME, privileges: { standard: true, secure: true } },
  ])
}

/** `${id}/${n}` -> content; replaced whole by every artifacts:serve call */
const serveMap = new Map<string, string>()

/** Row 64 part 4: the theme of the LAST artifacts:serve call (null when the
    renderer sent no theme); the protocol handler injects it into every
    served document. Replaced whole with the map: a session switch serves
    nothing, so nothing stale can leak between sessions. */
let serveTheme: ArtifactThemeStyle | null = null

/**
 * protocol.handle on the default session, after app is ready. GET only; the
 * id comes from the URL host (a standard scheme lower-cases it) and the
 * version from the pathname. An id/version not registered for the current
 * session - the map only ever holds the current session's - is a 404.
 */
export function setupArtifactProtocol(): void {
  protocol.handle(ARTIFACT_SCHEME, (request) => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('Not found', { status: 404 })
    }
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
    const id = url.host
    const version = url.pathname.replace(/^\/+/, '')
    const content = id && version ? serveMap.get(`${id}/${version}`) : undefined
    if (content === undefined) return new Response('Not found', { status: 404 })
    // row 64 part 4: the theme style block goes in BEFORE the page's own CSS
    // (no !important: a page that defines its own scrollbar rules still wins)
    const html = serveTheme ? injectArtifactThemeStyle(content, serveTheme) : content
    return new Response(html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': ARTIFACT_CSP,
      },
    })
  })
}

/** artifacts:serve - the renderer's registration of the session's versions.
    The optional `theme` (row 64 part 4) is the app's resolved scrollbar
    colours + color-scheme; validated here, next to the data. */
export function regArtifacts(hiddenTestMode: boolean): void {
  ipcMain.handle('artifacts:serve', (_ev, req: unknown): boolean => {
    // validation lives next to the data (the plan §1.4 pattern): a wrong
    // payload is refused here, never guessed or stored
    if (!req || typeof req !== 'object') throw new Error('Invalid artifacts:serve payload')
    const r = req as { sessionId?: unknown; entries?: unknown; theme?: unknown }
    if (typeof r.sessionId !== 'string' || r.sessionId === '') throw new Error('Invalid artifacts:serve payload')
    if (!Array.isArray(r.entries) || r.entries.length > 64) throw new Error('Invalid artifacts:serve payload')
    // row 64 part 4: the theme is optional; when present it must validate
    const theme = r.theme === undefined ? null : validateArtifactThemeStyle(r.theme)
    if (r.theme !== undefined && theme === null) throw new Error('Invalid artifacts:serve payload')
    const next = new Map<string, string>()
    for (const entry of r.entries) {
      if (!entry || typeof entry !== 'object') throw new Error('Invalid artifacts:serve payload')
      const { id, n, content } = entry as { id?: unknown; n?: unknown; content?: unknown }
      if (typeof id !== 'string' || !/^art-[0-9a-zA-Z-]+$/.test(id)) throw new Error('Invalid artifacts:serve payload')
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error('Invalid artifacts:serve payload')
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > ARTIFACT_MAX_BYTES) {
        throw new Error('Invalid artifacts:serve payload')
      }
      next.set(`${id}/${n}`, content)
    }
    // replace whole: this is what makes a session switch (serve with empty
    // entries) clear the map, and an old session's artifacts unreachable
    serveMap.clear()
    for (const [key, value] of next) serveMap.set(key, value)
    serveTheme = theme
    return true
  })
  // row 64 part 4 (test-only, the row 39 pattern): the FINAL served
  // document of one entry, theme injection included, so the runtime check
  // can see the injected rule and its position without crossing into the
  // sandboxed frame. Registered ONLY under PURR_TEST_HIDDEN=1.
  if (hiddenTestMode) {
    ipcMain.handle('artifacts:test-served', (_ev, req: unknown): { html: string | null; theme: ArtifactThemeStyle | null } => {
      if (!req || typeof req !== 'object') throw new Error('Invalid artifacts:test-served payload')
      const r = req as { id?: unknown; n?: unknown }
      if (typeof r.id !== 'string' || !/^art-[0-9a-zA-Z-]+$/.test(r.id)) throw new Error('Invalid artifacts:test-served payload')
      if (typeof r.n !== 'number' || !Number.isInteger(r.n) || r.n < 1) throw new Error('Invalid artifacts:test-served payload')
      const content = serveMap.get(`${r.id}/${r.n}`)
      return {
        html: content === undefined ? null : serveTheme ? injectArtifactThemeStyle(content, serveTheme) : content,
        theme: serveTheme,
      }
    })
  }
}

/**
 * Row 24 review (F2): the artifact CSP cannot stop WebRTC - Chromium has no
 * CSP directive for it (`webrtc 'block'` is reported as unrecognized on
 * Electron 45) and an RTCPeerConnection's STUN (UDP) and TURN-over-TCP
 * candidates left the machine from a sandboxed purr-artifact:// iframe
 * under the no-network header (probe 2026-12-15: 5 UDP packets, 1 TCP
 * connection to a non-loopback listener). An injected shim is bypassed by
 * an about:srcdoc child frame, so the block is made below the page:
 *
 * - the window's WebRTC policy is disable_non_proxied_udp (no UDP unless a
 *   proxy carries it, and the proxy below carries nothing);
 * - the default session (the app window's) uses a proxy that does not
 *   exist, so every non-loopback request of the Chromium network stack -
 *   TURN over TCP included - fails. Loopback stays direct (Chromium's
 *   implicit bypass): the dev server and local listeners still work and
 *   nothing leaves the machine. Main's own network (fetch_url, web_search,
 *   engines, setup downloads) is Node's, not this session's, and is not
 *   affected; the renderer itself never fetches the network (page CSP).
 *
 * Decided by Claude in the row 24 review, to be confirmed by the owner.
 */
export const RENDERER_DEAD_PROXY = 'http://127.0.0.1:9'

export async function lockRendererNetwork(ses: Session): Promise<void> {
  await ses.setProxy({ mode: 'fixed_servers', proxyRules: RENDERER_DEAD_PROXY })
}

export function lockWebRtc(wc: WebContents): void {
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
}
