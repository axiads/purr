/**
 * Row 18 (setup design §6 + clarifications of the row): regulile
 * sursei de download, partajate de download.ts si releases.ts - doar HTTPS,
 * allowlist-ul de hosturi (verificat la fiecare hop de redirect) si
 * suprascrierea exclusiv pentru teste PURR_SETUP_TEST_ORIGIN.
 *
 * PURR_SETUP_TEST_ORIGIN este onorat DOAR cand valoarea este un origin valid
 * http://127.0.0.1:<port>; orice alta valoare este ignorata (G20). Cu
 * suprascriere activa, fiecare origin-sursa (api.github.com, github.com,
 * huggingface.co, ...) este inlocuit cu ea, http simplu catre acel origin e
 * acceptat, allowlist-ul admite doar acel origin, iar un redirect catre alt
 * host sau port e refuzat cu hostul numit.
 */

/** §4.1: redirect-urile urmate manual, cel mult 5 hopuri. */
export const MAX_REDIRECTS = 5

/** §6: allowlist-ul de download (fiecare hop de redirect e verificat). */
const ALLOWED_EXACT_HOSTS = [
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'huggingface.co',
]

/** §6: *.hf.co - CDN-ul si gazele xet (ex. us.aws.cdn.hf.co). */
const ALLOWED_HOST_SUFFIXES = ['.hf.co']

export function isAllowedHost(host: string): boolean {
  const h = String(host ?? '').toLowerCase()
  if (ALLOWED_EXACT_HOSTS.includes(h)) return true
  return ALLOWED_HOST_SUFFIXES.some((s) => h.length > s.length && h.endsWith(s))
}

/**
 * O valoare de PURR_SETUP_TEST_ORIGIN e valida doar cand e exact
 * http://127.0.0.1:<port> (port 1..65535); orice altceva -> null (ignorata).
 */
export function testOriginFromEnv(raw: unknown): string | null {
  const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(String(raw ?? '').trim())
  if (!m) return null
  const port = Number(m[1])
  return port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : null
}

export function currentTestOrigin(): string | null {
  return testOriginFromEnv(process.env['PURR_SETUP_TEST_ORIGIN'])
}

/**
 * Inlocuieste un origin-sursa (host din allowlist) cu origin-ul de test cand
 * suprascrierea e activa. URL-urile care nu sunt pe un host din allowlist
 * rămân neschimbate (ele vor fi refuzate de assertFetchable).
 */
export function applyTestOrigin(url: string, testOrigin: string | null = currentTestOrigin()): string {
  // orice valoare invalida e ignorata (G20), indiferent de caller
  const t = testOrigin ? testOriginFromEnv(testOrigin) : null
  if (!t) return url
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  if (!isAllowedHost(u.hostname)) return url
  const tu = new URL(t)
  u.protocol = tu.protocol
  u.hostname = tu.hostname
  u.port = tu.port
  return u.href
}

/** True cand URL-ul poate fi descărcat: regulile de protocol + host. */
/**
 * Origin-ul normalizat al override-ului: URL.origin omite portul implicit
 * (http://127.0.0.1:80 -> http://127.0.0.1), deci comparatia se face pe el.
 */
function originOf(t: string): string {
  return new URL(t).origin
}

export function isFetchable(url: URL, testOrigin: string | null = currentTestOrigin()): boolean {
  const t = testOrigin ? testOriginFromEnv(testOrigin) : null
  if (t) return url.origin === originOf(t)
  return url.protocol === 'https:' && isAllowedHost(url.hostname)
}

/** Aruncă o eroare care numește host-ul cand URL-ul încalcă regulile. */
export function assertFetchable(url: URL, testOrigin: string | null = currentTestOrigin()): void {
  const t = testOrigin ? testOriginFromEnv(testOrigin) : null
  if (t) {
    if (url.origin !== originOf(t)) {
      throw new Error(
        `Refused to fetch ${url.host}: the PURR_SETUP_TEST_ORIGIN override admits only ${t}`,
      )
    }
    return
  }
  if (url.protocol !== 'https:') {
    throw new Error(`Refused to fetch ${url.host}: downloads must use HTTPS`)
  }
  if (!isAllowedHost(url.hostname)) {
    throw new Error(`Refused to fetch ${url.hostname}: the host is not in the download allowlist`)
  }
}

/** Header-e cu credentiale: nu trec la un redirect catre alt origin. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

/**
 * Review row 18 F4: ca fetch-ul cu redirect automat, un redirect catre alt
 * origin nu mai poarta Authorization/Cookie (tokenul HF nu ajunge la CDN sau
 * la alt host din allowlist).
 */
export function headersForHop(
  headers: Record<string, string>,
  fromOrigin: string,
  toOrigin: string,
): Record<string, string> {
  if (fromOrigin === toOrigin) return { ...headers }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(k.toLowerCase())) out[k] = v
  }
  return out
}

export interface SourceFetchOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  /** default: currentTestOrigin() */
  testOrigin?: string | null
}

/**
 * fetch cu regulile sursei: URL-ul (si fiecare hop de redirect) trece prin
 * assertFetchable, redirect-urile sunt urmate manual (redirect: 'manual',
 * cel mult MAX_REDIRECTS hopuri), un Location relativ se rezolva fata de
 * URL-ul curent. Raspunsul final (non-3xx) se intoarce callerului, care
 * verifica statusul.
 */
export async function fetchSource(input: string, options: SourceFetchOptions = {}): Promise<Response> {
  const testOrigin =
    options.testOrigin === undefined ? currentTestOrigin() : testOriginFromEnv(options.testOrigin)
  let url = applyTestOrigin(input, testOrigin)
  // ca in spec-ul fetch: odata scoase la o schimbare de origin, raman scoase
  let hopHeaders: Record<string, string> = { ...(options.headers ?? {}) }
  let prevOrigin: string | null = null
  for (let hops = 0; ; hops++) {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new Error(`Refused to fetch ${input}: not a valid URL`)
    }
    assertFetchable(u, testOrigin)
    options.signal?.throwIfAborted()
    if (prevOrigin !== null) hopHeaders = headersForHop(hopHeaders, prevOrigin, u.origin)
    prevOrigin = u.origin
    const res = await fetch(u, {
      headers: hopHeaders,
      redirect: 'manual',
      signal: options.signal,
    })
    const location = res.headers.get('location')
    const isRedirect = res.status >= 300 && res.status < 400 && !!location
    if (!isRedirect) return res
    // corpul unui 3xx nu se citeste: eliberat, ca sa nu tina conexiunea
    await res.body?.cancel().catch(() => undefined)
    if (hops >= MAX_REDIRECTS) {
      throw new Error(`Too many redirects: more than ${MAX_REDIRECTS} hops for ${input}`)
    }
    url = applyTestOrigin(new URL(location, u).href, testOrigin)
  }
}