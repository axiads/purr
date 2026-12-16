/**
 * Row 39: test-only override of the default engine probe ports.
 *
 * The runtime tests must not use the default engine ports (11434, 1234,
 * 8080): every fake server listens on an ephemeral port and the harnesses
 * pass the actual ports to the app under test through PURR_TEST_PROBE_PORTS,
 * a comma-separated list of `defaultPort=actualPort` pairs, for example
 * `11434=41234,1234=41235,8080=41236`. A JSON object (`{"11434":41234}`) is
 * accepted too.
 *
 * Like PURR_TEST_NO_AUTO_PROBE (row 21) and PURR_SETUP_TEST_ORIGIN (row 18),
 * the override is honoured ONLY when PURR_TEST_HIDDEN=1: production never
 * reads it, and the production probe list stays 11434/1234/8080. Only the
 * port of a candidate baseUrl changes; the auto provider ids stay
 * `auto-ollama`, `auto-openai`, `auto-openai-8080`, so stored
 * selectedProvider values and `<provider>::<model>` keys keep working.
 */

/** Hidden test mode on (the same gate as PURR_TEST_NO_AUTO_PROBE, row 21). */
function hiddenTestMode(env: Record<string, string | undefined>): boolean {
  return env['PURR_TEST_HIDDEN'] === '1'
}

/**
 * Parses the PURR_TEST_PROBE_PORTS value into a map of default port ->
 * actual port. Accepts `11434=41234,1234=41235` or a JSON object
 * `{"11434":41234}`. Entries that are not a port pair with two valid ports
 * (1..65535) are ignored; an empty or unparseable value yields an empty map.
 */
export function parseProbePortMap(raw: unknown): Map<string, number> {
  const map = new Map<string, number>()
  const text = String(raw ?? '').trim()
  if (!text) return map
  const addEntry = (key: unknown, value: unknown) => {
    const k = String(key ?? '').trim()
    const v = String(value ?? '').trim()
    if (!/^\d{1,5}$/.test(k) || !/^\d{1,5}$/.test(v)) return
    const from = Number(k)
    const to = Number(v)
    if (from < 1 || from > 65535 || to < 1 || to > 65535) return
    map.set(k, to)
  }
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) addEntry(k, v)
      }
    } catch {
      /* an unparseable value is ignored, like every other invalid value */
    }
    return map
  }
  for (const part of text.split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    addEntry(part.slice(0, eq), part.slice(eq + 1))
  }
  return map
}

/**
 * The probe-port override of an environment, or null when it does not
 * apply: only with PURR_TEST_HIDDEN=1, and only when PURR_TEST_PROBE_PORTS
 * carries at least one valid pair. Production (no hidden mode) always gets
 * null, so the probe list stays 11434/1234/8080. The env is a parameter (the
 * callers pass process.env) so this shared module never touches node's
 * globals: src/shared compiles in the renderer project too.
 */
export function probePortsFromEnv(
  env: Record<string, string | undefined>,
): Map<string, number> | null {
  if (!hiddenTestMode(env)) return null
  const map = parseProbePortMap(env['PURR_TEST_PROBE_PORTS'])
  return map.size > 0 ? map : null
}

/**
 * Replaces the port of a baseUrl when it is one of the overridden default
 * ports; every other URL (host, path, ids) is untouched and an unknown port
 * is left as it is. The provider ID is the caller's business and never
 * changes here: only the baseUrl moves.
 */
export function applyProbePortOverride(baseUrl: string, map: Map<string, number> | null): string {
  if (!map || map.size === 0) return baseUrl
  // string-level port swap: URL.href would add a trailing slash to a bare
  // origin ('http://localhost:11434' -> 'http://localhost:41234/'), and the
  // probe would then build '<baseUrl>/api/tags' with a doubled slash
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^:/?#]+):(\d{1,5})(?=[/?#]|$)/i.exec(baseUrl)
  if (!m) return baseUrl
  const actual = map.get(m[2])
  if (actual === undefined) return baseUrl
  return `${m[1]}:${actual}${baseUrl.slice(m[0].length)}`
}