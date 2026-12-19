/**
 * Setarile utilizatorului (M5 din implementation design): endpoint-uri locale
 * manualiste, model implicit si bugete/limite configurabile ale buclei de agent
 * si ale chunker-ului. Tipuri pure + default-uri + normalizare; fara importuri
 * runtime, sigure pentru main, preload si renderer.
 *
 * Toate valorile din tabelul de guards din planul sectiunii 4 traiesc aici,
 * cu exact default-urile cerute (reserve 1024, divisor 4, max steps 12).
 */
import type { ProviderInfo, ProviderKind } from './contracts/providers'
import { isProviderPreset, presetSpec } from './providerPresets'
import { normalizeModelConfigs, type ModelConfig } from './modelConfig'
import { normalizeSplitRatio } from './layoutUx'
import type { PermMode } from './contracts/agent'
import type { ManagedEngine } from './engineBoot'
import type { EngineId } from './contracts/setup'

export interface Settings {
  /** endpoint-uri adaugate manual de utilizator; detectia ii sondeaza la fiecare probe */
  endpoints: ProviderInfo[]
  /** model preselectat cand utilizatorul nu a ales nimic (numele modelului) */
  defaultModel: string | null
  /** @deprecated Retained for old profiles; runtime uses automatic context safety. */
  contextReserveTokens: number
  /** @deprecated Retained for old profiles; runtime uses the shared token estimator. */
  speedDivisor: number
  /** Row 58 part 2: legacy mirror of permMode (true exactly when permMode is
   *  'ask'); kept so older readers and writers still work. A writer that
   *  flips only this field moves permMode (store.setSettings). */
  confirmDestructive: boolean
  /** Row 58 part 2: THE permission mode (Ask / Auto-accept edits / Bypass),
   *  global and remembered: chosen in the composer or in Settings > Agent,
   *  it applies to every session, existing and new, until changed. The
   *  agent loop reads only this field (no per-session mode any more). */
  permMode: PermMode
  /** plafon de pasi (randuri de model) intr-o rulare de agent (plan: 12) */
  maxSteps: number
  /** row 42 part 22: plafon de pasi pentru rulările în mod code (default 40);
   *  celelalte moduri rămân pe maxSteps (12). */
  maxStepsCode: number
  /** prompt-ul de sistem editabil de utilizator (M5A, plan §1.1); default-ul
   *  auto-language pastreaza raspunsurile in limba utilizatorului. Max 2000
   *  caractere dupa trim; gol sau lipsa -> DEFAULT_SYSTEM_PROMPT. */
  systemPrompt: string
  /** row 06 (plan §2.2): accesul la retea pentru fetch_url; default true,
   *  utilizatorul il opreste din popover-ul de setari. */
  fetchUrls: boolean
  /** row 62 part 2: the 'Computer access' switch (Settings > Agent, off by
    *  default). On: a session without a work folder runs the agent with the
    *  home folder as its root (file tools, shell, system_info), with the
    *  protected folders always refusing. Off: the folderless session keeps
    *  the read-only tool set (no file tools, no shell). */
  computerAccess: boolean
  /** row 62 part 2: the user's additions to the protected-folders list.
    *  Absolute paths only (the modelsDir rule), deduped, at most
    *  PROTECTED_FOLDERS_CAP entries; the platform defaults always apply on
    *  top (safety/internal/protectedPaths.ts). */
  protectedFolders: string[]
  /** row 13 (model controls design §1.1): configuratii per-model, fiecare cu
   *  key = modelKey(providerId, model); default [] (fara override) */
  modelConfigs: ModelConfig[]
  /** M5C row 11 (plan §5.1): SearXNG-compatible JSON search endpoint
   *  (e.g. http://localhost:8888/search); '' = DuckDuckGo HTML Lite.
   *  Only http(s), max 300 chars; anything else falls back to ''. */
  searchEndpoint: string
  /** M5E row 17 (plan §2.3): wizard-ul de instalare a fost inchis de
   *  utilizator (Skip); default false, deci wizard-ul apare la prima rulare
   *  cand niciun provider nu e online. */
  setupDismissed: boolean
  /** Row 69: the setup reached its Ready step once. With a saved connection
   *  or a managed engine the wizard never opens by itself again. A file
   *  without the field counts a purr-registered endpoint (id purr:*) as a
   *  finished setup (silent migration). */
  setupCompleted: boolean
  /** Row 69: the local engine purr itself started for the active
   *  connection (engine + catalog model); purr starts it again at launch
   *  when it is not answering. null = none. */
  managedEngine: ManagedEngine | null
  /** M5E row 17 (plan §2.3): folderul de modele; null = <userData>/models.
   *  Se seteaza doar din picker-ul de folder, si doar ca cale absoluta. */
  modelsDir: string | null
  /** M5E row 17 (plan §2.3, decizia 1.5): motoarele pornite de purr supravietuiesc
   *  inchiderii; default false (sunt oprite la quit). */
  keepEnginesRunning: boolean
  /** M5E row 17 (plan §2.3): token Hugging Face pentru repo-uri gated;
   *  pastrat ca apiKey-ul unui endpoint (acelasi fisier, aceeasi rezerva).
   *  Default ''. */
  hfToken: string
  /** Row 59 part 1: what the renderer sees instead of hfToken (redactSettings
   *  sends hfToken '' and this flag); never stored. */
  hasHfToken?: boolean
  /** Row 59 part 1: write-only, renderer -> main: remove the stored token.
   *  Never stored, never sent back. */
  clearHfToken?: boolean
  /** Row 63: optional GitHub token for github_search (row 63: "optional
   *  token in Settings kept main-only"). Unauthenticated GitHub search is
   *  rate-limited (10 requests/minute) and code search needs a token; the
   *  token raises the limit and is sent ONLY to api.github.com as a Bearer
   *  header. Same main-only shape as hfToken (row 57/59): the renderer
   *  never sees it. Default ''. */
  githubToken: string
  /** Row 63: what the renderer sees instead of githubToken (redactSettings
   *  sends githubToken '' and this flag); never stored. */
  hasGithubToken?: boolean
  /** Row 63: write-only, renderer -> main: remove the stored GitHub token.
   *  Never stored, never sent back. */
  clearGithubToken?: boolean
  /** M5F row 25 (plan §3, addendum 3): skill-urile DESDEZACTIVE, intrari
   *  `global:<nume>` / `project:<nume>`, fiecare nume verificat cu regula
   *  de nume de skill; max 200 intrari. Default []: un skill valid gasit
   *  este activ cat nu are intrarea sa aici. */
  disabledSkills: string[]
  /** row 26 (extensions design §4.1): MCP servers added by the user in the
   *  settings popover; default [], max MCP_SERVERS_CAP entries. The agent
   *  sees the tools of the ENABLED servers, and only the tools listed in
   *  each server's enabledTools (per-tool opt-in), capped at
   *  MCP_TOOLS_CAP across all servers. */
  mcpServers: McpServerConfig[]
  /** row 34 (A4): latimea persistata a panoului din dreapta, in px (drag
      handle pe marginea stanga); null = default-ul 280px din --w-right.
      Runtime-ul il invaluieste la [280, 60% din fereastra]; normalizarea
      pastreaza un numar finit (rotunjit, cel putin 280), orice altceva cade
      pe null. */
  rightPanelWidth: number | null
  /** row 42 part 12: the persisted width of the left sidebar. Row 49 part
      14 made the sidebar FIXED at 288px (the resize handle is gone), so the
      renderer ignores this value; the field stays so an older file keeps
      normalizing (the runtime still clamps it, nothing reads it). */
  leftPanelWidth: number | null
  /** row 47 part 4: the editor's share of the main area when the editor
      and the chat sit stacked; null = the default 0.5. Normalizing clamps
      a finite number into [0.2, 0.8], anything else falls to null.
      Row 49 part 13: the side-by-side layout no longer uses this ratio -
      the chat column takes chatDockWidth instead. */
  editorSplitRatio: number | null
  /** row 49 part 13: the width of the docked chat column (side by side with
      the editor), in px; null = the default 420px. The divider drag keeps
      it inside [360, 600]; normalizing clamps a finite number into the same
      range (rounded), anything else falls to null. */
  chatDockWidth: number | null
  /** row 67: the update check (Settings > About, on by default). Off stops
      every request to the releases endpoint at once. */
  checkUpdates: boolean
  /** row 67: 'Skip this version' in the update dialog: the version
      ('0.2.0', no leading v) the title-bar pill no longer offers; null =
      nothing skipped. */
  skippedUpdateVersion: string | null
  /** row 84 part 1: 'Open purr when you log in' (default off). Main applies
      it wherever it changes: Electron app.setLoginItemSettings on macOS and
      Windows, an XDG autostart .desktop file on Linux (main/lib/loginItem.ts).
      The stored value is the truth; the OS state is synced at start and
      after every settings save. */
  openAtLogin: boolean
  /** row 84: 'Start <engine> when purr opens', per managed engine (key =
      engine id). Absent = on (the default); false = the boot decision
      (shared/engineBoot.ts) leaves that engine stopped at launch. */
  engineStartOnOpen: Partial<Record<EngineId, boolean>>
  /** owner 2026-12-17: the model an engine starts with (its switch, the
      launch at open), per engine (key = engine id, value = the model id of
      the engine's models list). Absent = the last model started, else the
      first one on disk. */
  engineDefaultModel: Partial<Record<EngineId, string>>
  /** row 83: Settings > Memory > 'Remember things automatically' (default
      on); off, main extracts no fact by itself (an explicit 'remember ...'
      and remember_fact still save) */
  memoryAuto: boolean
  /** row 89: the Settings > Memory migration notice ('Older automatic facts
      were removed...; a copy is in memory.v1.json') has been dismissed by the
      user; default false, so the notice shows while a memory.v1.json exists */
  memoryMigrationDismissed: boolean
}

/** Row 49 part 2: an address typed with the API path (http://host:1234/v1)
 *  loses its trailing /v1 before it is saved or tested - the probe appends
 *  the shape path itself, so the stored baseUrl is the server root. Only a
 *  trailing /v1 (with an optional single slash) is stripped. */
export function stripTrailingV1(url: string): string {
  return url.replace(/\/v1\/?$/i, '')
}

/** Row 82 part 1: the identity of a server address for deduplication: the
 *  host (localhost, 127.0.0.1 and ::1 are one loopback host) and the port
 *  (the scheme's default when none is written), without any trailing /v1 or
 *  slash. Two connections with the same key are the same server. null when
 *  the address is not a URL. */
export function serverKey(url: unknown): string | null {
  if (typeof url !== 'string' || url.trim() === '') return null
  let u: URL
  try {
    u = new URL(stripTrailingV1(url.trim().replace(/\/+$/, '')))
  } catch {
    return null
  }
  let host = u.hostname.toLowerCase()
  if (host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host)) host = '127.0.0.1'
  const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '')
  return `${host}:${port}`
}

/** Row 82 part 1: an auto-detected server that a saved (or purr-managed)
 *  connection already covers - the same server key - is not listed or
 *  offered as a second connection. Preset (cloud) connections never cover a
 *  local auto candidate: they are told apart by their preset. */
export function autoCoveredBySaved(autoBaseUrl: string, saved: readonly { baseUrl: string; preset?: unknown }[]): boolean {
  const key = serverKey(autoBaseUrl)
  if (key === null) return false
  return saved.some((e) => e.preset === undefined && serverKey(e.baseUrl) === key)
}

/** Row 49 part 5 ("local ones ... are auto-checked first", review 1): the
 *  wizard tiles of the local engines purr already probes on its own default
 *  ports (detect.ts DEFAULT_CANDIDATES: 11434, 1234, 8080; PURR_OLLAMA_URL),
 *  by the auto provider id of that probe. The ids stay the same when the
 *  hidden test mode moves the ports (row 39), so the mapping holds there too.
 *  llama.cpp and Strata share 8080 (setup/engines.ts maps Strata there). */
export const WIZARD_TILE_AUTO_IDS: Record<string, readonly string[]> = {
  // row 82 part 1: the purr-managed connection of the same server replaces
  // the auto candidate (detect.ts drops the duplicate), so it counts too
  ollama: ['auto-ollama', 'auto-ollama-env', 'purr:ollama'],
  lmstudio: ['auto-openai'],
  llamacpp: ['auto-openai-8080', 'purr:llamacpp'],
  strata: ['auto-openai-8080', 'purr:strata'],
}

/** The wizard tiles (in the order given) whose local engine the last probe
 *  found online - the wizard marks them 'Running on this computer' and
 *  preselects the first one. */
export function runningWizardTiles(tileIds: readonly string[], providers: readonly { id: string; online: boolean }[]): string[] {
  const online = new Set(providers.filter((p) => p.online === true).map((p) => p.id))
  return tileIds.filter((t) => (WIZARD_TILE_AUTO_IDS[t] ?? []).some((id) => online.has(id)))
}

/** row 26 (§4.1): one MCP server as configured in settings. `id` is
 *  'mcp-' + a random suffix, never derived from the name (the name is
 *  editable; stored references must survive an edit). env (stdio) and
 *  headers (http) are kept like an endpoint apiKey: same file, same reserve,
 *  never shown in logs. */
export interface McpServerConfig {
  id: string
  /** 1..32 chars [a-z0-9-]; used inside mcp__<server>__<tool> names */
  name: string
  transport: 'stdio' | 'http'
  /** stdio: the executable to spawn (shell is never involved) */
  command?: string
  /** stdio: argv after the command */
  args?: string[]
  /** stdio: extra environment (merged over the inherited env) */
  env?: Record<string, string>
  /** http: endpoint URL (row 27 implements the transport) */
  url?: string
  /** http: extra request headers */
  headers?: Record<string, string>
  /** Row 59 part 1: what the renderer sees instead of env / headers: the
   *  names that have a stored value, each `set: true`, never the value.
   *  Never stored. In settings:set, env / headers carry only NEW values
   *  (write-only, merged over the stored ones by main). */
  envSet?: McpSecretName[]
  headersSet?: McpSecretName[]
  /** Row 59 part 1: write-only, renderer -> main: names whose stored env /
   *  header value is removed. Never stored, never sent back. */
  clearEnv?: string[]
  clearHeaders?: string[]
  enabled: boolean
  /** a trusted server skips confirmation ONLY for readOnlyHint tools;
   *  default false (annotations of other servers are untrusted) */
  trusted: boolean
  /** per-tool opt-in: tool names (as the server reports them) the agent may
   *  call; empty = no tool of this server is enabled */
  enabledTools: string[]
}

/** Row 59 part 1: one stored MCP env / header name, without its value. */
export interface McpSecretName {
  name: string
  set: true
}

/** Default-ul auto-language: raspunsurile raman in limba mesajului utilizatorului. */
export const DEFAULT_SYSTEM_PROMPT = "Reply in the same language as the user's message."

/** Presetele afisate ca chips in popover-ul de setari (M5A, plan §1.1). */
/** Row 42 part 22: the step budget of a run, per mode. Code mode takes
    maxStepsCode (default 40); every other mode keeps maxSteps (default 12).
    Pure on purpose: the loop calls it, the unit test table calls it. */
export function stepBudgetForMode(
  mode: string,
  settings: { maxSteps: number; maxStepsCode?: number },
): number {
  if (mode === 'code') {
    const n = typeof settings.maxStepsCode === 'number' ? settings.maxStepsCode : DEFAULT_SETTINGS.maxStepsCode
    return Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : DEFAULT_SETTINGS.maxStepsCode
  }
  return settings.maxSteps
}

export const PROMPT_PRESETS: { id: string; label: string; prompt: string }[] = [
  { id: 'default', label: 'Default', prompt: DEFAULT_SYSTEM_PROMPT },
  { id: 'concise', label: 'Concise', prompt: 'Reply in the same language as the user\'s message. Be concise: short answers, no filler, at most a few sentences unless asked for more.' },
  { id: 'analyst', label: 'Strict Analyst', prompt: 'Reply in the same language as the user\'s message. Act as a strict analyst: cite the evidence you used, distinguish facts from assumptions, flag uncertainty explicitly.' },
]

export const DEFAULT_SETTINGS: Settings = {
  endpoints: [],
  defaultModel: null,
  contextReserveTokens: 1024,
  speedDivisor: 4,
  confirmDestructive: true,
  permMode: 'ask',
  maxSteps: 12,
  maxStepsCode: 40,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  fetchUrls: true,
  // owner 2026-12-17: on by default (the protected folders stay off-limits)
  computerAccess: true,
  protectedFolders: [],
  modelConfigs: [],
  searchEndpoint: '',
  setupDismissed: false,
  setupCompleted: false,
  managedEngine: null,
  modelsDir: null,
  keepEnginesRunning: false,
  hfToken: '',
  githubToken: '',
  disabledSkills: [],
  mcpServers: [],
  rightPanelWidth: null,
  leftPanelWidth: null,
  editorSplitRatio: null,
  chatDockWidth: null,
  checkUpdates: true,
  skippedUpdateVersion: null,
  // row 84 part 1: off by default (the owner's setting, never assumed)
  openAtLogin: false,
  // row 84: every engine starts with purr unless switched off
  engineStartOnOpen: {},
  engineDefaultModel: {},
  memoryAuto: true,
  memoryMigrationDismissed: false,
}

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return def
  return Math.min(max, Math.max(min, Math.round(n)))
}

function normalizeEndpoint(raw: unknown): ProviderInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Record<string, unknown>
  // row 51 part 1: a preset is kept only when it is one of the four known
  // ids; an unknown preset value is dropped (the endpoint stays a plain kind)
  const preset = isProviderPreset(e.preset) ? e.preset : undefined
  // row 51 part 1: 'anthropic' joins the kinds a stored endpoint may carry;
  // a preset connection always carries its preset's kind (the wizard saves
  // it from the spec; a hand-edited file gets it corrected here)
  const storedKind =
    e.kind === 'ollama' || e.kind === 'openai' || e.kind === 'anthropic' ? e.kind : null
  const kind: ProviderKind | null = preset ? presetSpec(preset).kind : storedKind
  // row 49 part 2: a trailing /v1 the user typed is stripped on every
  // normalize (the saved path and the probe path must agree). Row 51 part 1:
  // the strip applies only to non-preset kinds - the OpenAI and OpenRouter
  // roots END in /v1 and are stored as documented.
  // Review 1 R6: a preset connection always carries its documented root (the
  // key of an OpenAI connection never goes to another host, even from a
  // hand-edited settings file)
  const baseUrl = preset
    ? presetSpec(preset).root
    : typeof e.baseUrl === 'string' ? stripTrailingV1(e.baseUrl.trim()) : ''
  if (!kind || !/^https?:\/\/\S+$/i.test(baseUrl)) return null
  const id = typeof e.id === 'string' && e.id.trim() ? e.id.trim() : `manual:${baseUrl}`
  const label = typeof e.label === 'string' && e.label.trim() ? e.label.trim() : baseUrl
  const apiKey = typeof e.apiKey === 'string' ? e.apiKey.trim() : ''
  return {
    id,
    kind,
    baseUrl,
    label,
    detected: 'manual',
    online: e.online === true,
    ...(preset ? { preset } : {}),
    ...(apiKey ? { apiKey } : {}),
  }
}

/* ---------------- row 57 part 5b: API keys live only in main ----------------
   Main keeps every endpoint's apiKey; what it sends to the renderer carries
   `hasKey: true` instead (settings:get, settings:set's answer, store:get,
   engine:probe / engine:status). The renderer sends a NEW key once, as the
   endpoint's apiKey in settings:set, or `clearKey: true` to remove it; an
   endpoint sent without either keeps the key main has stored for the same
   id, as long as the key's target did not change (the same preset, or the
   same origin for a plain address), so a stored key is never carried to
   another host. Pure: main's store and the unit tests call them. */

/** A copy of one provider without its key: `hasKey: true` when it had one. */
export function redactProvider(p: ProviderInfo): ProviderInfo {
  const out: ProviderInfo = { ...p }
  const had = typeof out.apiKey === 'string' && out.apiKey !== ''
  delete out.apiKey
  delete out.clearKey
  if (had) out.hasKey = true
  else delete out.hasKey
  return out
}

/** Row 59 part 1: a copy of one MCP server without its env / header
    values: the names with a stored value come as envSet / headersSet
    (`set: true`), the values stay in main. */
export function redactMcpServer(c: McpServerConfig): McpServerConfig {
  const out: McpServerConfig = { ...c, args: [...(c.args ?? [])], enabledTools: [...(c.enabledTools ?? [])] }
  delete out.env
  delete out.headers
  delete out.envSet
  delete out.headersSet
  delete out.clearEnv
  delete out.clearHeaders
  const names = (m: Record<string, string> | undefined): McpSecretName[] =>
    Object.keys(m ?? {}).map((name) => ({ name, set: true as const }))
  const env = names(c.env)
  const headers = names(c.headers)
  if (env.length > 0) out.envSet = env
  if (headers.length > 0) out.headersSet = headers
  return out
}

/** A copy of the settings with every secret redacted: endpoint keys
    (redactProvider, row 57), the Hugging Face token (hfToken '' and
    hasHfToken) and MCP env / header values (redactMcpServer), row 59. */
export function redactSettings(s: Settings): Settings {
  const out: Settings = {
    ...s,
    endpoints: s.endpoints.map(redactProvider),
    hfToken: '',
    githubToken: '',
    mcpServers: (s.mcpServers ?? []).map(redactMcpServer),
  }
  delete out.clearHfToken
  delete out.clearGithubToken
  if (typeof s.hfToken === 'string' && s.hfToken !== '') out.hasHfToken = true
  else delete out.hasHfToken
  // row 63: the same flag shape as the Hugging Face token
  if (typeof s.githubToken === 'string' && s.githubToken !== '') out.hasGithubToken = true
  else delete out.hasGithubToken
  return out
}

/** The origin (scheme://host:port) of an address, or null when it is not a URL. */
function originOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    return new URL(stripTrailingV1(url.trim())).origin
  } catch {
    return null
  }
}

/** True when a stored key may stay with the incoming endpoint: the same
    preset (a preset always talks to its documented root), or - for a plain
    address - the same origin as the stored one. */
export function sameKeyTarget(stored: { baseUrl: string; preset?: unknown }, incoming: { baseUrl?: unknown; preset?: unknown }): boolean {
  if (stored.preset !== undefined || incoming.preset !== undefined) {
    return isProviderPreset(stored.preset) && stored.preset === incoming.preset
  }
  const a = originOf(stored.baseUrl)
  return a !== null && a === originOf(incoming.baseUrl)
}

/** The settings:set payload with the keys merged in (before normalizing):
    a non-empty apiKey is the new key; clearKey removes it; otherwise the
    key stored for the same id is kept when sameKeyTarget holds. hasKey and
    clearKey never pass through. */
export function mergeEndpointKeys(raw: unknown, stored: readonly ProviderInfo[]): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const src = raw as Record<string, unknown>
  if (!Array.isArray(src.endpoints)) return raw
  const endpoints = src.endpoints.map((e: unknown) => {
    if (!e || typeof e !== 'object') return e
    const next: Record<string, unknown> = { ...(e as Record<string, unknown>) }
    const clear = next.clearKey === true
    delete next.clearKey
    delete next.hasKey
    if (clear) {
      delete next.apiKey
      return next
    }
    if (typeof next.apiKey === 'string' && next.apiKey.trim() !== '') return next
    delete next.apiKey
    const prev = stored.find((p) => p.id === next.id)
    if (prev && typeof prev.apiKey === 'string' && prev.apiKey !== '' && sameKeyTarget(prev, next)) next.apiKey = prev.apiKey
    return next
  })
  return { ...src, endpoints }
}

/* ---------------- row 59 part 1: hfToken and MCP env / headers ----------------
   The same shape as the endpoint keys. The renderer sends a NEW value once
   (a non-empty hfToken; an env / header entry under its name) or asks to
   remove one (clearHfToken; clearEnv / clearHeaders by name); anything it
   does not mention keeps the value main has stored. MCP values stay only
   while the server keeps its target: the same transport and, for stdio, the
   same command and args (env goes to that process), for http the same URL
   origin (headers go to that host); a rename keeps them (the id is stable,
   the name is a label). */

/** True when stored MCP env / headers may stay with the incoming entry. */
export function sameMcpTarget(stored: McpServerConfig, incoming: Record<string, unknown>): boolean {
  const transport = incoming.transport === 'http' ? 'http' : 'stdio'
  if (stored.transport !== transport) return false
  if (transport === 'http') {
    const a = originOf(stored.url)
    return a !== null && a === originOf(incoming.url)
  }
  const cmd = typeof incoming.command === 'string' ? incoming.command.trim() : ''
  if ((stored.command ?? '').trim() !== cmd) return false
  const inArgs = Array.isArray(incoming.args) ? incoming.args.filter((a) => typeof a === 'string' && a.trim() !== '') : []
  const stArgs = stored.args ?? []
  return inArgs.length === stArgs.length && inArgs.every((a, i) => a === stArgs[i])
}

function mergeSecretMap(incoming: unknown, stored: Record<string, string> | undefined, clear: unknown, keep: boolean): Record<string, string> {
  const out: Record<string, string> = keep ? { ...(stored ?? {}) } : {}
  if (Array.isArray(clear)) for (const name of clear) if (typeof name === 'string') delete out[name]
  if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
    for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) if (typeof v === 'string') out[k] = v
  }
  return out
}

/** The mcpServers of a settings:set payload with the stored env / header
    values merged in (before normalizing). envSet / headersSet / clearEnv /
    clearHeaders never pass through. */
export function mergeMcpSecrets(raw: unknown, stored: readonly McpServerConfig[]): unknown {
  if (!Array.isArray(raw)) return raw
  return raw.map((e: unknown) => {
    if (!e || typeof e !== 'object') return e
    const next: Record<string, unknown> = { ...(e as Record<string, unknown>) }
    const prev = stored.find((p) => p.id === next.id)
    const keep = prev !== undefined && sameMcpTarget(prev, next)
    next.env = mergeSecretMap(next.env, prev?.env, next.clearEnv, keep)
    next.headers = mergeSecretMap(next.headers, prev?.headers, next.clearHeaders, keep)
    delete next.envSet
    delete next.headersSet
    delete next.clearEnv
    delete next.clearHeaders
    return next
  })
}

/** Every secret of a settings:set payload merged with what main stores:
    endpoint keys (mergeEndpointKeys, row 57), the Hugging Face token (a
    non-empty hfToken is the new one, clearHfToken removes it, otherwise the
    stored one stays) and MCP env / headers (mergeMcpSecrets), row 59. */
export function mergeSettingsSecrets(raw: unknown, stored: Settings): unknown {
  const withKeys = mergeEndpointKeys(raw, stored.endpoints)
  if (!withKeys || typeof withKeys !== 'object') return withKeys
  const src: Record<string, unknown> = { ...(withKeys as Record<string, unknown>) }
  const clear = src.clearHfToken === true
  delete src.clearHfToken
  delete src.hasHfToken
  if (clear) src.hfToken = ''
  else if (!(typeof src.hfToken === 'string' && src.hfToken.trim() !== '')) src.hfToken = stored.hfToken
  // row 63: the same shape for the GitHub token: a non-empty githubToken in
  // the payload is the new one, clearGithubToken removes it, anything else
  // keeps the stored one (the renderer never holds the value)
  const clearGh = src.clearGithubToken === true
  delete src.clearGithubToken
  delete src.hasGithubToken
  if (clearGh) src.githubToken = ''
  else if (!(typeof src.githubToken === 'string' && src.githubToken.trim() !== '')) src.githubToken = stored.githubToken ?? ''
  if (Array.isArray(src.mcpServers)) src.mcpServers = mergeMcpSecrets(src.mcpServers, stored.mcpServers ?? [])
  return src
}

/**
 * Row 11 (plan §5.1): the search endpoint normalization. A trimmed string
 * matching /^https?:\/\/\S+$/i and at most 300 chars is kept; missing,
 * blank, non-http(s) or too long all fall back to '' (DuckDuckGo Lite).
 */
function normalizeSearchEndpoint(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : ''
  return v.length > 0 && v.length <= 300 && /^https?:\/\/\S+$/i.test(v) ? v : ''
}

/** row 62 part 2: how many user entries the Protected folders list holds. */
export const PROTECTED_FOLDERS_CAP = 50

/**
 * Row 62 part 2: protected-folders list storage: absolute only (the
 * modelsDir regex rule - shared stays free of node:path), max 4096 chars,
 * deduped, at most PROTECTED_FOLDERS_CAP entries; anything else drops out.
 * Exported so the settings UI pre-checks a typed path with the very same
 * normalizer main runs on save.
 */
export function normalizeProtectedFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const v = item.trim()
    if (!v || v.length > 4096) continue
    const absolute = v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v) || v.startsWith('\\\\')
    if (!absolute || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= PROTECTED_FOLDERS_CAP) break
  }
  return out
}

/**
 * Row 17 (plan §2.3, S9): modelsDir e acceptat doar ca cale absoluta
 * (posix /..., Windows X:\... sau UNC \\...), max 4096 de caractere;
 * orice altceva (relativ, gol, non-string) cade pe null = <userData>/models.
 * Shared-ul nu importa node:path, deci verificarea e prin regex.
 */
function normalizeModelsDir(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (!v || v.length > 4096) return null
  const absolute = v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v) || v.startsWith('\\\\')
  return absolute ? v : null
}

/**
 * Normalizare de granita: orice valoare lipsa, gresita sau corupta dintr-un
 * Settings necunoscut (fisier v2 batran, payload IPC rau) cade pe default.
 */
export function normalizeSettings(raw: unknown): Settings {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const endpoints = Array.isArray(src.endpoints)
    ? src.endpoints.map(normalizeEndpoint).filter((e): e is ProviderInfo => e !== null)
    : []
  const permMode = normalizePermMode(src.permMode, src.confirmDestructive)
  return {
    endpoints,
    defaultModel: typeof src.defaultModel === 'string' && src.defaultModel.trim() ? src.defaultModel.trim() : null,
    contextReserveTokens: clampInt(src.contextReserveTokens, DEFAULT_SETTINGS.contextReserveTokens, 0, 65536),
    speedDivisor: clampInt(src.speedDivisor, DEFAULT_SETTINGS.speedDivisor, 1, 64),
    // row 58 part 2: confirmDestructive is the mirror of permMode
    confirmDestructive: permMode === 'ask',
    permMode,
    maxSteps: clampInt(src.maxSteps, DEFAULT_SETTINGS.maxSteps, 1, 100),
    // row 42 part 22: 1-100, un fisier v2 fără campul cade pe 40
    maxStepsCode: clampInt(src.maxStepsCode, DEFAULT_SETTINGS.maxStepsCode, 1, 100),
    // M5A: granular ca restul campurilor; un fisier v2 fara systemPrompt cade pe default
    systemPrompt: typeof src.systemPrompt === 'string' && src.systemPrompt.trim()
      ? src.systemPrompt.trim().slice(0, 2000)
      : DEFAULT_SYSTEM_PROMPT,
    // row 06: granular ca restul campurilor; un fisier v2 fara fetchUrls cade
    // pe default (acces la retea pornit), orice valoare care nu e boolean tot
    // pe default
    fetchUrls: typeof src.fetchUrls === 'boolean' ? src.fetchUrls : true,
    // row 62 part 2: granular ca restul campurilor; un fisier v2 fara
    // computerAccess cade pe false (interruptorul e inchis), orice valoare
    // care nu e boolean tot pe false; protectedFolders urmeaza regula modelsDir
    computerAccess: typeof src.computerAccess === 'boolean' ? src.computerAccess : true,
    protectedFolders: normalizeProtectedFolders(src.protectedFolders),
    // row 13: granular ca restul campurilor; un fisier v2 fara modelConfigs cade
    // pe [], intr-o lista de garbage cade pe [] (normalizeModelConfigs sterge
    // intrarile care nu normalizeaza)
    modelConfigs: normalizeModelConfigs(src.modelConfigs),
    // row 11: granular ca restul campurilor; un fisier v2 fara searchEndpoint
    // cade pe '' (DuckDuckGo Lite), un URL care nu e http(s) sau depaseste
    // 300 de caractere cade tot pe ''
    searchEndpoint: normalizeSearchEndpoint(src.searchEndpoint),
    // row 17 (M5E): cele patru campuri ale wizard-ului de instalare; un fisier
    // v2 fara ele cade pe default-urile din plan §2.3
    setupDismissed: typeof src.setupDismissed === 'boolean' ? src.setupDismissed : false,
    // row 69: silent migration - a file from before the field that already
    // holds an endpoint purr registered (purr:<engine>) had a finished setup
    setupCompleted: typeof src.setupCompleted === 'boolean'
      ? src.setupCompleted
      : Array.isArray(src.endpoints) && src.endpoints.some((e: unknown) => !!e && typeof e === 'object' && String((e as { id?: unknown }).id ?? '').startsWith('purr:')),
    managedEngine: normalizeManagedEngine(src.managedEngine),
    modelsDir: normalizeModelsDir(src.modelsDir),
    keepEnginesRunning: typeof src.keepEnginesRunning === 'boolean' ? src.keepEnginesRunning : false,
    // tokenul e pastrat ca un apiKey de endpoint: trim, limitat, gol = lipsa
    hfToken: typeof src.hfToken === 'string' ? src.hfToken.trim().slice(0, 300) : '',
    // row 63: the same shape as hfToken (trim, limitat, gol = lipsa)
    githubToken: typeof src.githubToken === 'string' ? src.githubToken.trim().slice(0, 300) : '',
    // row 25 (addendum 3): granular ca restul campurilor; un fisier v2 fara
    // disabledSkills cade pe [] (skill valid = activ); intrarile care nu
    // respectsa regula `global|project:<nume skill>` sunt eliminate, intrarile
    // duplicate colapseaza, lista se taie la 200
    disabledSkills: normalizeDisabledSkills(src.disabledSkills),
    // row 26 (§4.1): granular ca restul campurilor; un fisier v2 fara
    // mcpServers cade pe []; intrarile care nu normalizeaza sunt eliminate,
    // numele duplicate colapseaza, totalul de tool-uri se taie la 16
    mcpServers: normalizeMcpServers(src.mcpServers),
    // row 34 (A4): granular ca restul campurilor; un fisier v2 fara
    // rightPanelWidth cade pe null (default-ul 280px); un numar finit se
    // pastreaza (rotunjit, cel putin 280), orice altceva pe null
    rightPanelWidth: typeof src.rightPanelWidth === 'number' && Number.isFinite(src.rightPanelWidth)
      ? Math.max(280, Math.round(src.rightPanelWidth))
      : null,
    // row 42 part 12: granular ca restul campurilor; un fisier fara
    // leftPanelWidth cade pe null (default-ul 288px); un numar finit se
    // pastreaza (rotunjit, cel putin 240), orice altceva pe null
    leftPanelWidth: typeof src.leftPanelWidth === 'number' && Number.isFinite(src.leftPanelWidth)
      ? Math.max(240, Math.round(src.leftPanelWidth))
      : null,
    // row 47 part 4: the editor/chat split ratio, clamped into [0.2, 0.8]
    editorSplitRatio: normalizeSplitRatio(src.editorSplitRatio),
    // row 49 part 13: the docked chat column width, clamped into [360, 600]
    chatDockWidth: typeof src.chatDockWidth === 'number' && Number.isFinite(src.chatDockWidth)
      ? Math.min(600, Math.max(360, Math.round(src.chatDockWidth)))
      : null,
    // row 67: the update check is on unless the user turned it off; the
    // skipped version is a plain semver string (no v), anything else null
    checkUpdates: typeof src.checkUpdates === 'boolean' ? src.checkUpdates : true,
    skippedUpdateVersion: typeof src.skippedUpdateVersion === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(src.skippedUpdateVersion.trim())
      ? src.skippedUpdateVersion.trim()
      : null,
    // row 84 part 1: granular ca restul campurilor; un fisier v2 fara
    // openAtLogin cade pe false (inchis), orice valoare care nu e boolean tot pe false
    openAtLogin: typeof src.openAtLogin === 'boolean' ? src.openAtLogin : false,
    engineStartOnOpen: normalizeEngineStartOnOpen(src.engineStartOnOpen),
    engineDefaultModel: normalizeEngineDefaultModel(src.engineDefaultModel),
    memoryAuto: typeof src.memoryAuto === 'boolean' ? src.memoryAuto : true,
    memoryMigrationDismissed: typeof src.memoryMigrationDismissed === 'boolean' ? src.memoryMigrationDismissed : false,
  }
}

/** Row 58 part 2: a valid stored permMode wins; a file from before the row
    carries none and falls back to the old confirmDestructive mapping (on =
    Ask, off = Auto-accept edits; missing = Ask). The store's load step runs
    migratePermMode first, so an old file starts from the active session. */
export function isPermModeValue(v: unknown): v is PermMode {
  return v === 'ask' || v === 'auto-accept' || v === 'bypass'
}

function normalizePermMode(raw: unknown, legacyConfirm: unknown): PermMode {
  if (isPermModeValue(raw)) return raw
  if (legacyConfirm === false) return 'auto-accept'
  return 'ask'
}

/** Row 58 part 2: the labels of the three modes (composer pill and
    Settings > Agent) and the one toast both show after a change. */
export const PERM_MODE_LABELS: Record<PermMode, string> = {
  ask: 'Ask',
  'auto-accept': 'Auto-accept edits',
  bypass: 'Bypass',
}

export function permModeToast(v: PermMode): string {
  return v === 'bypass'
    ? 'Bypass: every session runs without confirmations'
    : `Permission mode: ${PERM_MODE_LABELS[v]} (every session)`
}

/** Row 58 part 2, the one-time migration: a settings object from before the
    row (no valid permMode) takes the mode of the session that was active
    (`currentId`) when it carries one; otherwise normalizeSettings maps the
    old confirmDestructive. Pure: returns a new raw object, never mutates. */
export function migratePermMode(rawSettings: unknown, sessions: unknown, currentId: unknown): unknown {
  const src = rawSettings && typeof rawSettings === 'object' ? (rawSettings as Record<string, unknown>) : {}
  if (isPermModeValue(src.permMode)) return rawSettings
  if (typeof currentId !== 'string' || !Array.isArray(sessions)) return rawSettings
  const active = sessions.find((x) => x && typeof x === 'object' && (x as { id?: unknown }).id === currentId) as { permMode?: unknown } | undefined
  if (!active || !isPermModeValue(active.permMode)) return rawSettings
  return { ...src, permMode: active.permMode }
}

/** Row 58 part 2: a writer that sends the old field only (confirmDestructive
    changed, permMode unchanged or absent) moves permMode with the old mapping;
    every other write keeps the permMode it sends. */
export function applyLegacyConfirm(next: unknown, prev: Settings): unknown {
  if (!next || typeof next !== 'object') return next
  const src = next as Record<string, unknown>
  if (typeof src.confirmDestructive !== 'boolean' || src.confirmDestructive === prev.confirmDestructive) return next
  if (isPermModeValue(src.permMode) && src.permMode !== prev.permMode) return next
  return { ...src, permMode: src.confirmDestructive ? 'ask' : 'auto-accept' }
}

/** Regula intrarii disabledSkills, fara import in shared (skills.ts tine de
    main): exact `global:` sau `project:` urmate de un nume de skill valid
    (1-64 caractere a-z 0-9 cu cratime, fara cratima la inceput/sfarsit sau
    dubla). Tinuta de mana ca sa shared-ul ramana fara dependente; testele
    din test-extensions.mjs o compara cu isValidSkillName din skills.ts. */
const DISABLED_SKILL_ENTRY_RE = /^(global|project):[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const DISABLED_SKILLS_CAP = 200

function normalizeDisabledSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const entry = item.trim()
    if (!DISABLED_SKILL_ENTRY_RE.test(entry)) continue
    // regula numelui: max 64 caractere, nici '--' in nume (partea dupa ':'
    // incepe si se termina in [a-z0-9], deci nici cratima la capete)
    const name = entry.slice(entry.indexOf(':') + 1)
    if (name.length > 64 || name.includes('--')) continue
    if (seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
    if (out.length >= DISABLED_SKILLS_CAP) break
  }
  return out
}

/** row 26 (§1.7, §6): at most MCP_SERVERS_CAP servers and at most
 *  MCP_TOOLS_CAP enabled tools across all of them (the settings UI refuses
 *  the 17th checkbox with the cap message; normalization trims the same way,
 *  keeping the first entries in order). */
export const MCP_SERVERS_CAP = 10
export const MCP_TOOLS_CAP = 16

const MCP_NAME_RE = /^[a-z0-9-]{1,32}$/
const MCP_ID_RE = /^mcp-[A-Za-z0-9_-]{1,64}$/
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MCP_ENV_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/

/** KEY=value lines (the settings form) -> Record; invalid lines are dropped,
 *  at most 50 entries, keys [A-Za-z0-9_-] 1..128, values at most 4096 chars. */
function normalizeEnvMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!MCP_ENV_KEY_RE.test(k)) continue
    if (typeof v !== 'string') continue
    out[k] = v.slice(0, 4096)
    if (Object.keys(out).length >= 50) break
  }
  return out
}

function normalizeMcpServer(raw: unknown, index: number): McpServerConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Record<string, unknown>
  const name = typeof e.name === 'string' ? e.name.trim() : ''
  if (!MCP_NAME_RE.test(name)) return null
  const transport = e.transport === 'http' ? 'http' : 'stdio'
  const id = typeof e.id === 'string' && MCP_ID_RE.test(e.id) ? e.id : `mcp-${Date.now().toString(36)}-${index}`
  const command = typeof e.command === 'string' ? e.command.trim().slice(0, 4096) : ''
  const url = typeof e.url === 'string' ? e.url.trim().slice(0, 2000) : ''
  if (transport === 'stdio' && !command) return null
  if (transport === 'http' && !/^https?:\/\/\S+$/i.test(url)) return null
  const args = Array.isArray(e.args)
    ? e.args.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.slice(0, 4096)).slice(0, 100)
    : []
  const enabledTools = Array.isArray(e.enabledTools)
    ? [...new Set(e.enabledTools.filter((t): t is string => typeof t === 'string' && MCP_TOOL_NAME_RE.test(t)))]
    : []
  return {
    id,
    name,
    transport,
    command,
    args,
    env: normalizeEnvMap(e.env),
    url,
    headers: normalizeEnvMap(e.headers),
    enabled: e.enabled !== false,
    trusted: e.trusted === true,
    enabledTools,
  }
}

export function normalizeMcpServers(raw: unknown): McpServerConfig[] {
  if (!Array.isArray(raw)) return []
  const out: McpServerConfig[] = []
  const seenNames = new Set<string>()
  let toolCount = 0
  for (const [i, item] of raw.entries()) {
    if (out.length >= MCP_SERVERS_CAP) break
    const cfg = normalizeMcpServer(item, i)
    if (!cfg || seenNames.has(cfg.name)) continue
    seenNames.add(cfg.name)
    // the 16-tool cap across all servers: keep the first tools in order
    cfg.enabledTools = cfg.enabledTools.slice(0, Math.max(0, MCP_TOOLS_CAP - toolCount))
    toolCount += cfg.enabledTools.length
    out.push(cfg)
  }
  return out
}

/** O copie proaspata a default-urilor (niciodata referinta comună mutabila). */
export function defaultsCopy(): Settings {
  return normalizeSettings(null)
}
const MANAGED_ENGINE_IDS = ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm']

/** Row 84: known engine ids with a boolean only; anything else is dropped. */
export function normalizeEngineStartOnOpen(v: unknown): Partial<Record<EngineId, boolean>> {
  const out: Partial<Record<EngineId, boolean>> = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (MANAGED_ENGINE_IDS.includes(k) && typeof val === 'boolean') out[k as EngineId] = val
  }
  return out
}

/** Owner 2026-12-17: the per-engine default model; known engine ids and
 *  non-empty model ids only (at most 300 characters, like managedEngine). */
export function normalizeEngineDefaultModel(v: unknown): Partial<Record<EngineId, string>> {
  const out: Partial<Record<EngineId, string>> = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (MANAGED_ENGINE_IDS.includes(k) && typeof val === 'string' && val.trim()) out[k as EngineId] = val.trim().slice(0, 300)
  }
  return out
}

/** Row 69: { engine, modelId } with a known engine id, else null. */
export function normalizeManagedEngine(v: unknown): ManagedEngine | null {
  if (!v || typeof v !== 'object') return null
  const o = v as { engine?: unknown; modelId?: unknown }
  if (typeof o.engine !== 'string' || !MANAGED_ENGINE_IDS.includes(o.engine)) return null
  const modelId = typeof o.modelId === 'string' && o.modelId.trim() ? o.modelId.trim().slice(0, 300) : null
  return { engine: o.engine as ManagedEngine['engine'], modelId }
}
