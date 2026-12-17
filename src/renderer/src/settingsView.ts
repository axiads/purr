/* ============================================================
   Popover-ul de setari (M5, implementation design): endpoint-uri
   locale manualiste, model implicit si numerele de buget/guard.
   Refoloseste stylele inghetate .pop / .icon-btn / .act / .m-badge
   din index.html. Fiecare valoare se salveaza prin settings:set
   (main-ul normalizeaza si o scrie in store-ul v2).
   "Probe on save": dupa adaugarea unui endpoint, engine:probe (care
   imbina acum si endpoint-urile manuale) spune daca e online.
   ============================================================ */
import type { ModelMeta, ProviderInfo, ProviderKind, EndpointStatusMap, EndpointTestResult } from '../../shared/contracts/providers'
import type { MemoryFact } from '../../shared/memory'
import type { Settings } from '../../shared/settings'
import type { InvalidSkill, McpServerStatus, SkillMeta } from '../../shared/contracts/types'
import { DEFAULT_SETTINGS, autoCoveredBySaved, MCP_SERVERS_CAP, MCP_TOOLS_CAP, PROMPT_PRESETS, PROTECTED_FOLDERS_CAP, normalizeProtectedFolders, permModeToast, runningWizardTiles, stripTrailingV1, type McpServerConfig } from '../../shared/settings'
import {
  MAX_MODEL_CONFIGS,
  REASONING_LEVELS,
  SAMPLING_PRESETS,
  effectiveModelContext,
  inIntRange,
  inNumberRange,
  isValidContextWindow,
  modelKey,
  type ModelConfig,
  type ReasoningLevel,
  type SamplingParams,
  type SamplingPreset,
} from '../../shared/modelConfig'
import {
  ANTHROPIC_SAMPLING_NOTE,
  PROVIDER_PRESETS,
  presetSpec,
  recommendedPickId,
  searchModels,
  type ProviderPreset,
} from '../../shared/providerPresets'
import { buildAllModelsHead, buildModelSearch, buildPickCards, liveIdsOf, refocusModelSearch } from './modelPickCards'
import { createDropdown, type DropdownRoot } from './dropdown'
import { on, LOGO_SVG } from './shell'
import { ctlEngine, renderCtlInto } from './domains/providers'
import { providerLogo } from './providerLogos'
import { initAiSection, onOpen as aiOnOpen, render as aiRender, showMain as aiShowMain, syncAiPages } from './aiSection'

const escHtml = (v: unknown): string =>
  String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/** set by initSettingsView: shows one section of the modal */
let showSectionRef: (id: string) => void = () => {}

type Toast = (msg: string, icon?: string) => void

let settings: Settings = structuredCloneSafe(DEFAULT_SETTINGS)
let notify: (s: Settings) => void = () => {}
let toastFn: Toast = () => {}
/** Row 75: selects a model for a connection after the wizard saved it (the
    providers domain sets it through initSettingsView; no new IPC channel).
    `explicit` = the card or row the user picked in the wizard; `auto` = a
    NEW cloud connection, which takes the 'Recommended' pick by itself when
    nothing was picked. */
let selectConnectionModel: (providerId: string, explicit: string | null, auto: boolean) => Promise<void> = async () => {}

function structuredCloneSafe(s: Settings): Settings {
  // row 25: disabledSkills is a mutable array like endpoints; the clone
  // never shares it with the stored settings. Row 26: mcpServers carries
  // nested arrays/records (args, env, headers, enabledTools); the clone
  // never shares them with the stored settings either.
  return {
    ...s,
    endpoints: s.endpoints.map((e) => ({ ...e })),
    disabledSkills: [...(s.disabledSkills ?? [])],
    mcpServers: (s.mcpServers ?? []).map((c) => ({
      ...c,
      args: [...(c.args ?? [])],
      // row 59 part 1: env / header VALUES never reach the renderer; it
      // holds only the names main reports as set
      ...(c.envSet ? { envSet: c.envSet.map((x) => ({ ...x })) } : {}),
      ...(c.headersSet ? { headersSet: c.headersSet.map((x) => ({ ...x })) } : {}),
      enabledTools: [...(c.enabledTools ?? [])],
    })),
  }
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T

function pop(): HTMLElement { return $('#settingsPop') }
function button(): HTMLElement { return $('#btnSettings') }

function isOpen(): boolean { return pop().classList.contains('open') }

function setOpen(open: boolean): void {
  pop().classList.toggle('open', open)
  button().setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) {
    void reloadAndRender()
    // row 83: Settings > AI reads the engines and models fresh
    aiOnOpen()
    // row 46 part 1: the Connections status refreshes on open and every
    // window.purr.app.testSettingsRefreshMs (30 s) while the settings stay open
    void refreshEndpointStatuses()
    if (endpointStatusTimer === null) {
      endpointStatusTimer = window.setInterval(
        () => { void refreshEndpointStatuses() },
        window.purr.app.testSettingsRefreshMs,
      )
    }
  } else {
    if (endpointStatusTimer !== null) {
      window.clearInterval(endpointStatusTimer)
      endpointStatusTimer = null
    }
  }
}

/** La fiecare deschidere se citesc setarile proaspete din main (sursa de adevar). */
async function reloadAndRender(): Promise<void> {
  try {
    settings = await window.purr.settings.get()
  } catch {
    /* popa ramane cu ultima cunoscuta */
  }
  notify(settings)
  renderAll()
  await loadMemoryFacts()
  renderMemory()
  // row 25: the skills block reads the discovery fresh on every open
  await loadSkills()
  renderSkills()
  // row 46 part 3: every open starts with no Add-skill block showing
  setSkillAddMode('none')
  // row 26: the mcp block reads the session status fresh on every open (the
  // enabled stdio servers start lazily in main, so dot/tools/log are real)
  await loadMcpStatus()
  renderMcp()
}

async function persist(next: Settings, message: string): Promise<void> {
  try {
    settings = await window.purr.settings.set(next)
    notify(settings)
    toastFn(message)
  } catch (e) {
    toastFn(`Could not save settings: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

/* ---------------- randare ---------------- */

function renderAll(): void {
  renderConnections()
  $<HTMLInputElement>('#setReserve').value = String(settings.contextReserveTokens)
  $<HTMLInputElement>('#setDivisor').value = String(settings.speedDivisor)
  // row 49 part 6d: ONE 'Max agent steps' field, bound to maxStepsCode (the
  // budget every run uses after row 48); the old #setMaxSteps input is gone
  $<HTMLInputElement>('#setMaxStepsCode').value = String(settings.maxStepsCode)
  // row 58 part 2: the global permission mode, the same choice as the composer
  renderPermModeChoice()
  // row 06: the fetch_url web-access toggle (row 11: it covers web_search too)
  $<HTMLInputElement>('#setFetchUrls').checked = settings.fetchUrls
  // row 62 part 2: the Computer access switch and the Protected folders list
  $<HTMLInputElement>('#setComputerAccess').checked = settings.computerAccess
  renderProtectedFolders()
  // row 11: the search endpoint; '' (DuckDuckGo Lite) shows as empty input
  $<HTMLInputElement>('#setSearchEndpoint').value = settings.searchEndpoint ?? ''
  // row 63: the GitHub token field is write-only (main never sends the value
  // back); the placeholder says whether main holds one (hasGithubToken)
  $<HTMLInputElement>('#setGithubToken').placeholder = settings.hasGithubToken === true
    ? 'GitHub token set (type a new one to replace)'
    : 'GitHub token (optional)'
  $<HTMLTextAreaElement>('#setSystemPrompt').value = settings.systemPrompt
  // row 49 part 6b: the preset chips follow the three mapped fields
  renderAgentPresets()
  // row 83: Memory's switch, About's login switch (row 84) and theme
  $<HTMLInputElement>('#setMemoryAuto').checked = settings.memoryAuto !== false
  $<HTMLInputElement>('#setOpenAtLogin').checked = settings.openAtLogin === true
  renderThemeChoice()
}

/* ---------------- row 83: About > Appearance (Dark / Light / Match system) ---------------- */

const THEME_KEY = 'purr.themeMode'

function themeMode(): 'dark' | 'light' | 'system' {
  try {
    const v = window.localStorage.getItem(THEME_KEY)
    if (v === 'system' || v === 'light' || v === 'dark') return v
  } catch { /* storage off: follow the document */ }
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

function systemPrefersLight(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: light)').matches === true
}

/** The theme to show: the title bar's moon button does the switch (and its
    persistence), so the two ways stay one. */
function applyTheme(want: 'dark' | 'light'): void {
  const now = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  if (now !== want) $('#btnTheme').click()
}

function setThemeMode(mode: 'dark' | 'light' | 'system'): void {
  try { window.localStorage.setItem(THEME_KEY, mode) } catch { /* the theme still applies now */ }
  applyTheme(mode === 'system' ? (systemPrefersLight() ? 'light' : 'dark') : mode)
  renderThemeChoice()
}

function renderThemeChoice(): void {
  const mode = themeMode()
  for (const b of document.querySelectorAll<HTMLElement>('[data-theme-mode]')) {
    const on = b.getAttribute('data-theme-mode') === mode
    b.classList.toggle('on', on)
    b.setAttribute('aria-checked', on ? 'true' : 'false')
  }
}

function wireAbout(): void {
  for (const b of document.querySelectorAll<HTMLElement>('[data-theme-mode]')) {
    b.addEventListener('click', () => setThemeMode((b.getAttribute('data-theme-mode') as 'dark' | 'light' | 'system') ?? 'dark'))
  }
  // the moon button pressed by hand: a fixed theme from now on
  $('#btnTheme').addEventListener('click', (ev) => {
    if (!ev.isTrusted) return
    try { window.localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme === 'light' ? 'light' : 'dark') } catch { /* ignore */ }
    renderThemeChoice()
  })
  const mq = window.matchMedia?.('(prefers-color-scheme: light)')
  mq?.addEventListener('change', () => { if (themeMode() === 'system') applyTheme(systemPrefersLight() ? 'light' : 'dark') })
  // the persisted theme lands during the boot; Match system wins after it
  window.setTimeout(() => { if (themeMode() === 'system') applyTheme(systemPrefersLight() ? 'light' : 'dark') }, 1500)
  $('#aboutLogo').innerHTML = LOGO_SVG
  void window.purr.app.version().then((v) => {
    if (typeof v === 'string' && v.trim()) $('#aboutApp').textContent = `purr ${v.trim()}`
  }, () => undefined)
  const open = (url: string): void => {
    void window.purr.win.openExternal(url).then((ok) => { if (!ok) toastFn('That link cannot be opened', '!') }, () => undefined)
  }
  $('#btnOpenGuide').addEventListener('click', () => open('https://github.com/axiads/purr/blob/main/docs/guide/index.md'))
  $('#btnOpenWebsite').addEventListener('click', () => open('https://purr.axiads.com'))
  $('#btnOpenDataFolder').addEventListener('click', () => {
    void window.purr.app.openDataFolder().then((ok) => { if (!ok) toastFn('The data folder could not be opened', '!') }, () => undefined)
  })
}

/* ---------------- row 49 part 5: the Connections section ----------------
   One clean card per connection: status dot + name (the click on the card
   expands the models list with the per-model editor), one muted status line
   ('Online - qwen4 - 262k context' / 'Offline - <reason>' with a Retry) and
   two icon buttons on the right only: pencil (Edit) and trash (Delete,
   confirmation modal - row 49 part 4). No URL, no badges, no Copy, no Models
   button. The status of the manual endpoints comes from engine:endpointStatus
   (the per-endpoint probe in detect.ts, sent with the endpoint's key),
   refreshed on open and every testSettingsRefreshMs while the settings are
   open. '+ Add connection' and Edit open the wizard modal below. */

/** row 49 part 4: the trash icon every destructive remove uses (the existing
    icon-button style, muted, --bad on hover) and the pencil of the Edit
    button; the click opens the confirmation modal, nothing is removed before
    Delete. */
export const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
const PENCIL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'

export interface ConfirmOpts {
  title: string
  text: string
  okLabel: string
  onOk: () => void
}

let confirmOkFn: (() => void) | null = null

/** row 49 part 4: the confirmation modal (#confirmModal in index.html); the
    ok button carries the label the caller names ('Delete', 'Remove',
    'Forget'). Esc and the backdrop close it as Cancel. */
export function openConfirm(opts: ConfirmOpts): void {
  $<HTMLElement>('#confirmTitle').textContent = opts.title
  $<HTMLElement>('#confirmText').textContent = opts.text
  $<HTMLElement>('#confirmOk').textContent = opts.okLabel
  confirmOkFn = opts.onOk
  $('#confirmModal').classList.add('open')
  $<HTMLElement>('#confirmOk').focus()
}

function closeConfirm(): void {
  $('#confirmModal').classList.remove('open')
  confirmOkFn = null
}

/** The trash icon button of a destructive remove: data-role for the tests,
    the confirmation modal on the click. */
function buildTrashButton(role: string, ariaLabel: string, confirm: Omit<ConfirmOpts, 'onOk'>, onOk: () => void): HTMLElement {
  const del = document.createElement('button')
  del.className = 'icon-btn trash-btn'
  del.style.width = '24px'
  del.style.height = '24px'
  del.setAttribute('data-role', role)
  del.setAttribute('aria-label', ariaLabel)
  del.title = confirm.title
  del.innerHTML = TRASH_SVG
  del.addEventListener('click', (ev) => {
    ev.stopPropagation()
    openConfirm({ ...confirm, onOk })
  })
  return del
}

/** the live statuses of the manual endpoints (id -> status) */
let endpointStatus: EndpointStatusMap = {}
let endpointStatusTimer: number | null = null
/** row 46: signature of the last probe's model list. The engine probe runs on
    its own tick (main.ts, every 5 s) and never re-renders the settings, so a
    card expanded before the tick would keep a stale empty models list next to
    an "Online - N models" status. The open-refresh timer below also re-renders
    when this signature changes, so the lists follow the same refresh cadence. */
let lastModelSig = ''
/** the cards whose models list is expanded (UI state only) */
const connModelsOpen = new Set<string>()
/** the endpoint the wizard edits right now (null: add mode) */
let connEditId: string | null = null

async function refreshEndpointStatuses(): Promise<void> {
  try {
    const next = await window.purr.engine.endpointStatus()
    const sig = getEngine().models.map((m) => `${m.providerId}::${m.name}`).join('|')
    const changed = JSON.stringify(next) !== JSON.stringify(endpointStatus) || sig !== lastModelSig
    lastModelSig = sig
    endpointStatus = next
    // row 47 part 7: the timer's re-render keeps what the user is typing
    if (changed && isOpen()) renderConnections({ keepDrafts: true })
  } catch {
    /* keep the last known statuses */
  }
}

/** Row 47 part 7: the values of the per-model editor fields as they are in
    the DOM right now (saved or still being typed), keyed by model + field,
    plus the caret of the focused one. The status refresh (a timer, not a
    save) re-renders the Connections cards; these values go back into the
    new fields so an unsaved edit is never reset under the user's hands. */
interface ConnDrafts {
  values: Map<string, string>
  focusKey: string | null
  selStart: number | null
  selEnd: number | null
}

function draftKey(el: Element): string | null {
  const field = el.getAttribute('data-field')
  const ed = el.closest('[data-role="model-editor"]')
  const model = ed?.getAttribute('data-model-key') ?? null
  return field && model !== null ? `${model}\u0000${field}` : null
}

function captureConnDrafts(box: HTMLElement): ConnDrafts {
  const values = new Map<string, string>()
  for (const el of box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-role="model-editor"] input[data-field], [data-role="model-editor"] textarea[data-field]')) {
    const key = draftKey(el)
    if (key !== null) values.set(key, el.value)
  }
  const active = document.activeElement as HTMLInputElement | null
  const inBox = !!active && box.contains(active)
  const focusKey = inBox && active ? draftKey(active) : null
  let selStart: number | null = null
  let selEnd: number | null = null
  try {
    selStart = inBox && active ? active.selectionStart : null
    selEnd = inBox && active ? active.selectionEnd : null
  } catch {
    // number inputs throw on selectionStart: no caret to keep
  }
  return { values, focusKey, selStart, selEnd }
}

function restoreConnDrafts(box: HTMLElement, drafts: ConnDrafts): void {
  for (const el of box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-role="model-editor"] input[data-field], [data-role="model-editor"] textarea[data-field]')) {
    const key = draftKey(el)
    if (key === null) continue
    const v = drafts.values.get(key)
    if (v !== undefined && el.value !== v) el.value = v
    if (key === drafts.focusKey) {
      el.focus()
      try {
        if (drafts.selStart !== null && drafts.selEnd !== null) el.setSelectionRange(drafts.selStart, drafts.selEnd)
      } catch {
        // number inputs have no selection range
      }
    }
  }
}

function renderConnections(opts: { keepDrafts?: boolean } = {}): void {
  const box = $('#settingsEndpoints')
  // the re-render after a save replaces every input: remember which editor
  // field had the focus and give it back after the render (row 15 pattern)
  const active = document.activeElement as HTMLElement | null
  const focusField = active && box.contains(active) ? active.getAttribute('data-field') : null
  // row 47 part 7: the status refresh (no save) keeps the typed values too
  const drafts = opts.keepDrafts ? captureConnDrafts(box) : null
  // row 51 part 5: the OpenRouter search re-renders on every keystroke; the
  // caret comes back to the search box
  const activeBefore = document.activeElement as HTMLElement | null
  const searchWasFocused =
    !!activeBefore && box.contains(activeBefore) && activeBefore.getAttribute('data-role') === 'conn-model-search'
  box.innerHTML = ''
  const { providers, models } = getEngine()
  const manualIds = new Set(settings.endpoints.map((e) => e.id))
  // the auto-detected providers of the last probe that no manual endpoint
  // covers - by id, and (row 82 part 1) by server: an auto-detected address
  // that a saved or purr-managed connection names is that connection
  const autoProviders = providers.filter((p) => !manualIds.has(p.id) && !autoCoveredBySaved(p.baseUrl, settings.endpoints))
  for (const ep of settings.endpoints) box.appendChild(buildConnCard(ep, models, false))
  for (const p of autoProviders) box.appendChild(buildConnCard(p, models, true))
  if (settings.endpoints.length === 0 && autoProviders.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.style.fontSize = '11px'
    hint.textContent = 'No connections yet. Auto-detected servers are always probed; add one with + Add connection.'
    box.appendChild(hint)
  }
  renderModelAbsentBox()
  if (drafts !== null) {
    restoreConnDrafts(box, drafts)
  } else if (focusField && expandedModelKey) {
    const sel = `[data-role="model-editor"] [data-field="${focusField}"]`
    box.querySelector<HTMLElement>(sel)?.focus()
  }
  if (searchWasFocused) {
    const si = box.querySelector<HTMLInputElement>('[data-role="conn-model-search"]')
    if (si) {
      si.focus()
      const v = si.value
      si.setSelectionRange(v.length, v.length)
    }
  }
}

/** 262144 -> '262k' (the row's '262k context' format). Row 51 part 8: a
    window of a million or more reads as '1M context' (the card's
    'Online - Claude Opus 5.5 - 1M context'). */
function ctxK(tokens: number): string {
  if (tokens >= 1000000) {
    const m = tokens / 1000000
    const rounded = m >= 10 ? Math.round(m) : Math.round(m * 10) / 10
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}M`
  }
  return `${Math.round(tokens / 1000)}k`
}

/** The models part of the online status line: the first model's name with its
    context when the server reports one ('qwen4 - 262k context'), the count
    otherwise ('2 models'). */
function modelsLabel(ownModels: ModelMeta[], fallbackCount?: number): string {
  if (ownModels.length > 0) {
    const first = ownModels[0]
    const ctx = first.contextLength !== undefined ? ` - ${ctxK(first.contextLength)} context` : ''
    // row 51 part 8: 'Online - Claude Opus 5.5 - 1M context' - the name the
    // server lists next to the id when it lists one (review 1 R8)
    return `${first.displayName ?? first.name}${ctx}`
  }
  const n = fallbackCount ?? 0
  return `${n} model${n === 1 ? '' : 's'}`
}

/** The muted status line of a card (row 49 part 5). */
function connStatusText(provider: ProviderInfo, ownModels: ModelMeta[], isAuto: boolean): string {
  if (isAuto) {
    return provider.online ? `Online - ${modelsLabel(ownModels)}` : 'Offline'
  }
  const st = endpointStatus[provider.id]
  if (st === undefined) return 'Checking...'
  if (st.online) return `Online - ${modelsLabel(ownModels, st.modelCount)}`
  return `Offline - ${st.reason ?? 'unreachable'}`
}

/** Row 49 part 5: one clean card per connection - status dot + name (the
    click on the card expands the models list with the per-model editor), one
    muted status line, and for a manual connection two icon buttons on the
    right only: pencil (Edit, the wizard) and trash (Delete, confirmation
    modal - part 4). No URL row, no badges, no Copy, no Models button. */
function buildConnCard(provider: ProviderInfo, models: ModelMeta[], isAuto: boolean): HTMLElement {
  const card = document.createElement('div')
  card.setAttribute('data-conn-id', provider.id)
  const ownModels = models.filter((m) => m.providerId === provider.id)
  const online = isAuto ? provider.online : endpointStatus[provider.id]?.online === true
  const row = document.createElement('div')
  row.className = 'ep-row'
  row.setAttribute('data-role', 'conn-head')
  row.style.cursor = 'pointer'
  const dot = document.createElement('span')
  dot.className = 'ep-dot' + (online ? ' on' : '')
  const name = document.createElement('span')
  name.className = 'ep-name'
  name.textContent = provider.label
  name.title = provider.label
  // the click on the card (anywhere but the two buttons) toggles the models
  row.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('button')) return
    if (connModelsOpen.has(provider.id)) connModelsOpen.delete(provider.id)
    else connModelsOpen.add(provider.id)
    renderConnections()
  })
  // row 56 part 9: the same mark as the wizard tile of this connection
  const tile = cardTile(provider)
  const mark = document.createElement('span')
  mark.setAttribute('data-role', 'conn-logo')
  mark.setAttribute('aria-hidden', 'true')
  mark.style.cssText = 'display:flex;flex:none;width:16px;height:16px;color:var(--text-2);'
  const markLogo = providerLogo(tile.id)
  mark.setAttribute('data-logo', markLogo ? 'official' : 'glyph')
  mark.innerHTML = markLogo ?? tile.ico
  const markSvg = mark.querySelector('svg')
  if (markSvg) markSvg.style.cssText += 'width:16px;height:16px;'
  row.append(dot, mark, name)
  if (!isAuto) {
    const edit = document.createElement('button')
    edit.className = 'icon-btn'
    edit.style.width = '24px'
    edit.style.height = '24px'
    edit.setAttribute('data-role', 'conn-edit')
    edit.setAttribute('aria-label', `Edit ${provider.label}`)
    edit.title = 'Edit'
    edit.innerHTML = PENCIL_SVG
    edit.addEventListener('click', (ev) => {
      ev.stopPropagation()
      openConnWizard(provider.id)
    })
    const del = buildTrashButton(
      'conn-remove',
      `Delete ${provider.label}`,
      {
        title: 'Delete connection',
        // the row's exact sentence
        text: `Delete connection "${provider.label}"? Its per-model settings are kept and come back if you add it again.`,
        okLabel: 'Delete',
      },
      () => {
        void persist(
          { ...settings, endpoints: settings.endpoints.filter((x) => x.id !== provider.id) },
          `Connection deleted: ${provider.label}`,
        ).then(() => {
          connModelsOpen.delete(provider.id)
          renderConnections()
          void refreshEndpointStatuses()
        })
      },
    )
    row.append(edit, del)
  }
  card.appendChild(row)
  // the one muted status line, with the Retry of an offline manual endpoint
  const statusLine = document.createElement('div')
  statusLine.setAttribute('data-role', 'conn-status-line')
  statusLine.style.cssText = 'display:flex;align-items:center;gap:6px;padding:0 2px 4px 24px;font-size:10.5px;color:var(--text-3);'
  const status = document.createElement('span')
  status.setAttribute('data-role', 'conn-status')
  status.style.cssText = 'flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
  status.textContent = connStatusText(provider, ownModels, isAuto)
  statusLine.appendChild(status)
  if (!isAuto && !online && endpointStatus[provider.id] !== undefined) {
    const retry = document.createElement('button')
    retry.className = 'act'
    retry.setAttribute('data-role', 'conn-retry')
    retry.style.cssText = 'padding:1px 8px;font-size:10px;flex:none;'
    retry.textContent = 'Retry'
    retry.addEventListener('click', (ev) => {
      ev.stopPropagation()
      void refreshEndpointStatuses().then(() => renderConnections())
    })
    statusLine.appendChild(retry)
  }
  card.appendChild(statusLine)
  // row 82: the server controls on the card of the engine purr manages (the
  // same block as the model popover: one implementation); any other
  // connection gets Test, since purr cannot start or stop it
  const managedId = ctlEngine()
  if (managedId && provider.id === `purr:${managedId}`) {
    const ctlHost = document.createElement('div')
    ctlHost.setAttribute('data-role', 'conn-server-ctl')
    ctlHost.style.cssText = 'padding:0 2px 4px 24px;'
    card.appendChild(ctlHost)
    renderCtlInto(ctlHost, 'connCtl')
  } else {
    const test = document.createElement('button')
    test.className = 'act'
    test.setAttribute('data-role', 'conn-test')
    test.style.cssText = 'padding:1px 8px;font-size:10px;flex:none;'
    test.textContent = 'Test'
    test.title = 'Check this connection now'
    test.addEventListener('click', (ev) => {
      ev.stopPropagation()
      test.disabled = true
      status.textContent = 'Testing...'
      void window.purr.engine.testEndpoint({
        baseUrl: provider.baseUrl,
        providerId: provider.id,
        ...(provider.preset ? { preset: provider.preset } : {}),
      }).then((r) => {
        status.textContent = r.online
          ? `Test: connected - ${r.models.length} model${r.models.length === 1 ? '' : 's'}`
          : `Test: ${r.reason ?? 'unreachable'}`
        status.setAttribute('data-test', r.online ? 'ok' : 'failed')
      }).catch(() => {
        status.textContent = 'Test: the check failed'
        status.setAttribute('data-test', 'failed')
      }).finally(() => { test.disabled = false })
    })
    statusLine.appendChild(test)
  }
  // the models of this provider, expandable inline with the per-model editor
  if (connModelsOpen.has(provider.id)) {
    const panel = document.createElement('div')
    panel.setAttribute('data-role', 'conn-models-panel')
    panel.setAttribute('data-conn-id', provider.id)
    panel.style.cssText = 'padding:2px 2px 6px 20px;'
    if (ownModels.length === 0) {
      const hint = document.createElement('div')
      hint.className = 'empty-hint'
      hint.style.fontSize = '10.5px'
      hint.textContent = online ? 'No models listed.' : 'The endpoint is offline; its models appear when it answers.'
      panel.appendChild(hint)
    } else if (provider.preset === 'openrouter') {
      // row 51 part 5: the search box filters id + name as you type; no
      // request per keystroke (the list is cached per app session in main)
      const search = document.createElement('input')
      search.className = 'set-input'
      search.setAttribute('data-role', 'conn-model-search')
      search.setAttribute('aria-label', 'Search models')
      search.placeholder = 'Search models'
      search.value = connSearchQueries.get(provider.id) ?? ''
      search.style.cssText = 'margin-bottom:4px;'
      search.addEventListener('input', () => {
        connSearchQueries.set(provider.id, search.value)
        renderConnections({ keepDrafts: true })
      })
      panel.appendChild(search)
    }
    const shownModels = panelModels(provider, ownModels)
    for (const m of shownModels) {
      const key = modelKey(m.providerId, m.name)
      panel.appendChild(buildModelRow(m, provider, key))
      if (expandedModelKey === key) panel.appendChild(buildModelEditor(m, key))
    }
    card.appendChild(panel)
  }
  return card
}

/** Row 56 part 9: the wizard tile a connection card shows the mark of -
    the same rule the wizard's Edit uses: the preset's tile, else the tile
    whose usual address matches, else Ollama by kind, else 'Other'. The
    auto-detected OpenAI-compatible engine is matched by its address too. */
function cardTile(provider: ProviderInfo): WizardTile {
  const byPreset = provider.preset ? ALL_WIZARD_TILES.find((t) => t.preset === provider.preset) : undefined
  const norm = (u: string): string => stripTrailingV1(u).replace(/\/+$/, '')
  const byAddr = WIZARD_TILES.find((t) => t.address !== '' && norm(t.address) === norm(provider.baseUrl))
  const byKind = provider.kind === 'ollama' ? WIZARD_TILES.find((t) => t.id === 'ollama') : undefined
  return byPreset ?? byAddr ?? byKind ?? WIZARD_TILES.find((t) => t.id === 'other') ?? WIZARD_TILES[0]
}

/** Row 51 part 5: the search queries of the OpenRouter model lists, per
    connection id (UI state only; the filter never sends a request). */
const connSearchQueries = new Map<string, string>()

/** The models of a card's panel: the OpenRouter preset list is filtered by
    the search box (id + name, as you type) and renders at most 100 rows. */
function panelModels(provider: ProviderInfo, ownModels: ModelMeta[]): ModelMeta[] {
  if (provider.preset !== 'openrouter') return ownModels
  const q = (connSearchQueries.get(provider.id) ?? '').trim().toLowerCase()
  const filtered = q
    ? ownModels.filter((m) => m.name.toLowerCase().includes(q) || (m.displayName ?? '').toLowerCase().includes(q))
    : ownModels
  return filtered.slice(0, 100)
}

/* ---------------- row 49 part 5: the connection wizard ----------------
   '+ Add connection' opens a small modal: step 1 picks what you run, as big
   choice tiles with icons (the local ones prefill the usual address -
   localhost + default port - and the first tile is auto-checked); step 2 only
   the fields that kind needs: address (prefilled, any trailing /v1 stripped
   automatically), API key only when the kind usually needs one or the server
   says 401 (show/hide eye), name prefilled from the kind/host. 'Test' runs
   the probe and shows the answer in plain words right there. Edit opens the
   same modal with the values filled in.
   Row 58 part 4 (owner: two save buttons misled): ONE primary 'Save'.
   Clicking it runs the connection test itself ('Testing...' on the button);
   a pass saves, closes the form and toasts 'Saved'; a fail shows the reason
   in plain words under the fields and the same button becomes 'Save anyway'
   (secondary style) for that attempt only - any edit of a field turns it
   back into Save. An edit that changes only the name saves without testing.
   'Test' stays as a small link-style action. Edit shows only Cancel; Back
   only in the Add wizard's later step. */

interface WizardTile {
  id: string
  label: string
  kind: ProviderKind
  /** the usual local address (localhost + default port); '' for 'Other' */
  address: string
  /** the kind usually needs a key (a server like Basalt answers 401 without
      one - providers/openaiProvider.ts) */
  keyed: boolean
  ico: string
  /** Row 51 part 8: a cloud preset tile - the second tile group 'Cloud'.
      Its step 2 has only the API key (eye toggle) and an optional name,
      no address; Test calls the preset's models endpoint. */
  preset?: ProviderPreset
}

const WIZARD_TILES: WizardTile[] = [
  // purr's own documented defaults: 11434 Ollama, 1234 the generic
  // OpenAI-compatible port (setup/engines.ts), 8080 the port purr maps to
  // Strata (plan 1.6 / 0.4); Basalt 8091, the port the Basalt server serves
  // on (8090 is the first port of purr's own llama.cpp range, runner.ts
  // LLAMACPP_PORT_START, so the tile must not point there - review 1);
  // vLLM 8000 is its own default (QUESTIONS.md)
  { id: 'ollama', label: 'Ollama', kind: 'ollama', address: 'http://localhost:11434', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="4" width="17" height="16" rx="3.5"/><circle cx="9.2" cy="10.5" r="1.3"/><circle cx="14.8" cy="10.5" r="1.3"/><path d="M9 15.5c1 1 5 1 6 0"/></svg>' },
  { id: 'lmstudio', label: 'LM Studio', kind: 'openai', address: 'http://localhost:1234', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M7.5 15V9l4.5 4.5L16.5 9v6"/></svg>' },
  { id: 'llamacpp', label: 'llama.cpp', kind: 'openai', address: 'http://localhost:8080', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>' },
  { id: 'vllm', label: 'vLLM', kind: 'openai', address: 'http://localhost:8000', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M13 2.5L5 13.5h5.5L10 21.5l8-11h-5.5z"/></svg>' },
  { id: 'strata', label: 'Strata', kind: 'openai', address: 'http://127.0.0.1:8080', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 13l8.5 4.5L20.5 13"/></svg>' },
  { id: 'basalt', label: 'Basalt', kind: 'openai', address: 'http://127.0.0.1:8091', keyed: true, ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/></svg>' },
  { id: 'other', label: 'Other OpenAI-compatible server', kind: 'openai', address: '', keyed: false, ico: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>' },
]

/* Row 51 part 8: the second tile group 'Cloud' - the one-click presets. A
   cloud tile's step 2 has only the API key (eye toggle) and an optional
   name: the beginner never looks up a URL or an auth format, so there is no
   address at all and the connection stores the preset's documented root. */
const CLOUD_TILES: WizardTile[] = [
  { id: 'cloud-openai', label: 'OpenAI', kind: 'openai', address: '', keyed: true, preset: 'openai', ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="8.5"/><path d="M12 6.5v11M6.8 9.2l10.4 5.6M6.8 14.8l10.4-5.6"/></svg>' },
  { id: 'cloud-anthropic', label: 'Claude', kind: 'anthropic', address: '', keyed: true, preset: 'anthropic', ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 19L10.8 5h2.4L20 19"/><path d="M8.2 13.5h7.6"/></svg>' },
  { id: 'cloud-deepseek', label: 'DeepSeek', kind: 'openai', address: '', keyed: true, preset: 'deepseek', ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3.5c2 3 6.5 3.8 8 2.5 1 3-1.5 6-4.5 6.5 2 .5 3.5 2 3.5 4.5-2.5 1.5-5 .5-6.5-1"/><path d="M12 3.5C10 6.5 5.5 7.3 4 6c-1 4 2 8 6.5 8.5"/><circle cx="15.5" cy="8" r="0.9" fill="currentColor" stroke="none"/></svg>' },
  { id: 'cloud-openrouter', label: 'OpenRouter', kind: 'openai', address: '', keyed: true, preset: 'openrouter', ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><path d="M17 13.5v7M13.5 17h7"/></svg>' },
]

const ALL_WIZARD_TILES: WizardTile[] = [...WIZARD_TILES, ...CLOUD_TILES]

let wizardTileId = 'ollama'
let wizardStep: 1 | 2 = 1
let wizardTested: EndpointTestResult | null = null
let wizardTesting = false
/** Row 58 part 4: the one Save button's state for this attempt: 'testing'
    while Save runs the test itself, 'failed' after the test failed (the
    button is 'Save anyway' until a field changes) */
let wizardSaveState: 'idle' | 'testing' | 'failed' = 'idle'
/** the key row shows itself once the server said 401 (or the kind needs one) */
let wizardKeyRowOpen = false
/** the step-2 input values: Test re-renders the wizard (the key row can
    appear after a 401), and what the user typed must survive that render */
let wizardDraft = { address: '', name: '', key: '' }
/** Row 57 part 5b: the key of the connection being edited lives only in
    main; the wizard knows only hasKey. 'keep' shows 'Key set' with Replace
    and Remove, 'replace' shows the input (a new key is sent once, write-only),
    'remove' sends clearKey on save. */
let wizardKeyMode: 'keep' | 'replace' | 'remove' = 'keep'
/** Row 75: the model picked on the wizard's last step (null: none yet, a
    new cloud connection then takes the 'Recommended' pick) and the 'All
    models' search query there */
let wizardPicked: string | null = null
let wizardQuery = ''

function wizardTile(): WizardTile {
  return ALL_WIZARD_TILES.find((t) => t.id === wizardTileId) ?? ALL_WIZARD_TILES[0]
}

/** The name prefill of step 2: the kind's label, or the host of the typed
    address for 'Other'. */
function defaultWizardName(tile: WizardTile, address: string): string {
  if (tile.id !== 'other') return tile.label
  try {
    const host = new URL(address).hostname
    if (host) return host
  } catch {
    /* not a URL yet */
  }
  return 'My server'
}

/** Row 83: the five tiles of the mockup's Add a provider page (the cloud
    presets and "Other server", which opens the local kinds below it). */
const PROVIDER_TILES: Array<{ id: string; label: string; logo: string }> = [
  { id: 'cloud-openai', label: 'OpenAI', logo: 'cloud-openai' },
  { id: 'cloud-anthropic', label: 'Claude', logo: 'cloud-anthropic' },
  { id: 'cloud-deepseek', label: 'DeepSeek', logo: 'cloud-deepseek' },
  { id: 'cloud-openrouter', label: 'OpenRouter', logo: 'cloud-openrouter' },
  { id: 'server', label: 'Other server', logo: 'other' },
]

/** Row 83: the confirmation of "Remove connection" on the Edit page. */
let wizardRemoveAsk = false

function wizardOpenNow(): boolean {
  return $('#connWizardModal').classList.contains('open')
}

/** Row 83: Add a provider (editId null) or Edit <connection> - a page of
    Settings > AI (the old wizard modal, its logic unchanged). */
export function openConnWizard(editId: string | null): void {
  connEditId = editId
  const ep = editId === null ? null : settings.endpoints.find((e) => e.id === editId) ?? null
  // row 57 part 5b: the key field never starts filled - the renderer has no key
  wizardDraft = ep
    ? { address: ep.baseUrl, name: ep.label, key: '' }
    : { address: '', name: '', key: '' }
  wizardKeyMode = 'keep'
  wizardTested = null
  wizardTesting = false
  wizardSaveState = 'idle'
  wizardKeyRowOpen = false
  wizardPicked = null
  wizardQuery = ''
  wizardRemoveAsk = false
  if (ep) {
    // Edit: a preset connection opens on its preset's tile; else the tile
    // whose usual address matches, else by kind
    const byPreset = ep.preset ? ALL_WIZARD_TILES.find((t) => t.preset === ep.preset) : undefined
    const byAddr = WIZARD_TILES.find((t) => t.address !== '' && t.address === ep.baseUrl)
    wizardTileId = byPreset?.id ?? byAddr?.id ?? (ep.kind === 'ollama' ? 'ollama' : 'other')
    wizardStep = 2
  } else {
    // row 83: nothing is picked until the user picks a tile (the mockup);
    // "Other server" then preselects the local engine purr's probe found
    wizardTileId = runningWizardTiles(WIZARD_TILES.map((t) => t.id), getEngine().providers)[0] ?? 'ollama'
    wizardStep = 1
  }
  if (!isOpen()) setOpen(true)
  showSectionRef('ai')
  $('#connWizardModal').classList.add('open')
  // a fresh open renders ITS draft: the page DOM can still hold the values
  // of the previous Edit/Add session, and the re-render must not read them
  renderConnWizard(false)
  syncAiPages()
  $('#settingsMain').scrollTo({ top: 0 })
}

function closeConnWizard(): void {
  $('#connWizardModal').classList.remove('open')
  connEditId = null
  wizardDraft = { address: '', name: '', key: '' }
  wizardKeyMode = 'keep'
  wizardTested = null
  wizardTesting = false
  wizardSaveState = 'idle'
  wizardKeyRowOpen = false
  wizardPicked = null
  wizardQuery = ''
  wizardStep = 1
  wizardTileId = 'ollama'
  wizardRemoveAsk = false
  syncAiPages()
}

/** One labelled field of the page (label above, the control below). */
function wizardFieldRow(labelText: string, input: HTMLElement, extra?: HTMLElement): HTMLElement {
  const row = document.createElement('div')
  row.style.cssText = 'margin-bottom:10px;'
  const lab = document.createElement('label')
  lab.className = 'st-label'
  lab.textContent = labelText
  if (input.id) lab.htmlFor = input.id
  row.appendChild(lab)
  const line = document.createElement('div')
  line.className = 'st-inline'
  line.style.flexWrap = 'nowrap'
  line.appendChild(input)
  if (extra) line.appendChild(extra)
  row.appendChild(line)
  return row
}

/** The recommended model of a cloud key that answered (row 75 picks). */
function wizardRecommended(): string | null {
  const tile = wizardTile()
  if (!tile.preset || wizardTested?.online !== true || wizardTested.models.length === 0) return null
  return recommendedPickId(tile.preset, liveIdsOf(wizardTested.models)) ?? null
}

function renderConnWizard(preserveDraft = true): void {
  const body = $('#connWizardBody')
  const foot = $('#connWizardFoot')
  // keep whatever the user typed before the re-render (Test, the key row);
  // openConnWizard passes false - it sets the draft from the endpoint first
  if (preserveDraft) {
    const addrEl = document.querySelector<HTMLInputElement>('#cwAddress')
    const nameEl = document.querySelector<HTMLInputElement>('#cwName')
    const keyEl = document.querySelector<HTMLInputElement>('#cwKey')
    if (addrEl) wizardDraft.address = addrEl.value
    if (nameEl) wizardDraft.name = nameEl.value
    if (keyEl) wizardDraft.key = keyEl.value
  }
  body.innerHTML = ''
  foot.innerHTML = ''
  const ep = connEditId === null ? null : settings.endpoints.find((e) => e.id === connEditId) ?? null
  $<HTMLElement>('#connWizardTitle').textContent = ep ? `Edit ${ep.label}` : 'Add a provider'
  $<HTMLElement>('#connWizardSub').textContent = ep
    ? 'Change the key, the address or the name. Remove takes the connection away; its per-model settings are kept.'
    : 'Pick one. We fill in the address; you paste the key.'
  const tile = wizardTile()
  const serverPicked = !tile.preset
  // the five tiles (Add only)
  if (connEditId === null) {
    const grid = document.createElement('div')
    grid.className = 'st-tiles'
    grid.setAttribute('data-role', 'cw-tiles')
    for (const t of PROVIDER_TILES) {
      const on = wizardStep === 2 && (t.id === 'server' ? serverPicked : t.id === tile.id)
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'st-tile' + (on ? ' on' : '')
      b.setAttribute('data-tile', t.id)
      b.setAttribute('aria-pressed', on ? 'true' : 'false')
      const logo = document.createElement('span')
      logo.className = 'st-tile-logo'
      logo.setAttribute('aria-hidden', 'true')
      const svg = providerLogo(t.logo)
      logo.innerHTML = svg ?? WIZARD_TILES.find((x) => x.id === 'other')?.ico ?? ''
      logo.setAttribute('data-logo', svg ? 'official' : 'glyph')
      b.append(logo, document.createTextNode(t.label))
      b.addEventListener('click', () => {
        if (t.id !== 'server') wizardTileId = t.id
        else if (!WIZARD_TILES.some((x) => x.id === wizardTileId)) {
          wizardTileId = runningWizardTiles(WIZARD_TILES.map((x) => x.id), getEngine().providers)[0] ?? 'ollama'
        }
        wizardStep = 2
        wizardTested = null
        wizardSaveState = 'idle'
        wizardPicked = null
        wizardDraft = { address: '', name: '', key: '' }
        renderConnWizard(false)
      })
      grid.appendChild(b)
    }
    body.appendChild(grid)
  }
  if (wizardStep === 1) return
  const panel = document.createElement('div')
  panel.className = 'st-card'
  panel.style.padding = '16px'
  panel.setAttribute('data-role', 'cw-panel')
  body.appendChild(panel)
  // "Other server": the kind of server, as small tiles (the address follows)
  if (serverPicked) {
    const lab = document.createElement('div')
    lab.className = 'st-label'
    lab.textContent = 'What does it run?'
    panel.appendChild(lab)
    const kinds = document.createElement('div')
    kinds.className = 'st-inline'
    kinds.style.marginBottom = '12px'
    kinds.setAttribute('data-role', 'cw-kinds')
    const running = new Set(runningWizardTiles(WIZARD_TILES.map((t) => t.id), getEngine().providers))
    for (const t of WIZARD_TILES) {
      const k = document.createElement('button')
      k.type = 'button'
      k.className = 'st-chip sm cw-tile' + (t.id === wizardTileId ? ' on active' : '')
      k.setAttribute('data-tile', t.id)
      k.setAttribute('aria-pressed', t.id === wizardTileId ? 'true' : 'false')
      k.textContent = t.id === 'other' ? 'Other (OpenAI-compatible)' : t.label
      if (running.has(t.id)) {
        k.title = 'Running on this computer'
        k.setAttribute('data-running', '1')
      }
      k.addEventListener('click', () => {
        wizardTileId = t.id
        wizardTested = null
        wizardSaveState = 'idle'
        wizardDraft.address = ''
        wizardDraft.name = ''
        renderConnWizard()
      })
      kinds.appendChild(k)
    }
    panel.appendChild(kinds)
    if (running.has(wizardTileId)) {
      const hint = document.createElement('div')
      hint.className = 'st-okline'
      hint.setAttribute('data-role', 'cw-running')
      hint.style.cssText = 'margin:-4px 0 10px;font-size:12px;'
      hint.textContent = 'Running on this computer'
      panel.appendChild(hint)
    }
  }
  // row 51 part 8: a cloud tile has NO address - the connection stores the
  // preset's documented root; only the API key (eye toggle) and the name
  let wizardAddressValue = tile.address
  if (!tile.preset) {
    // address: prefilled, any trailing /v1 stripped automatically (row 49 part 2)
    const addressInput = document.createElement('input')
    addressInput.className = 'st-input'
    addressInput.style.flex = '1'
    addressInput.id = 'cwAddress'
    addressInput.setAttribute('aria-label', 'Server address')
    addressInput.placeholder = 'http://192.0.2.20:8080'
    addressInput.value = wizardDraft.address || ep?.baseUrl || tile.address
    const stripNow = (): void => {
      addressInput.value = stripTrailingV1(addressInput.value.trim())
    }
    addressInput.addEventListener('blur', stripNow)
    panel.appendChild(wizardFieldRow('Address', addressInput))
    wizardAddressValue = addressInput.value
  }
  // the API key: for a cloud preset always (the whole step is the key), for a
  // local kind only when the kind usually needs one, the endpoint being
  // edited carries one, or the test answered 401 (show/hide eye)
  const needsKey = tile.keyed || tile.preset !== undefined || wizardKeyRowOpen || ep?.hasKey === true
  const keyLabel = tile.preset ? `${tile.label} API key` : 'API key'
  // row 57 part 5b: a stored key shows as 'Key set' with Replace / Remove;
  // the key itself never reaches the renderer
  if (needsKey && ep?.hasKey === true && wizardKeyMode !== 'replace') {
    const state = document.createElement('span')
    state.setAttribute('data-role', 'cw-key-state')
    state.style.cssText = 'flex:1;min-width:0;font-size:13px;color:var(--st-text-2);'
    state.textContent = wizardKeyMode === 'remove' ? 'Key will be removed when you save' : 'Key saved'
    const btns = document.createElement('span')
    btns.style.cssText = 'display:flex;gap:6px;flex:none;'
    const replace = document.createElement('button')
    replace.type = 'button'
    replace.className = 'st-btn sm'
    replace.setAttribute('data-role', 'cw-key-replace')
    replace.textContent = 'Replace'
    replace.addEventListener('click', () => {
      wizardKeyMode = 'replace'
      renderConnWizard()
      document.querySelector<HTMLInputElement>('#cwKey')?.focus()
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'st-btn ghost sm'
    remove.setAttribute('data-role', wizardKeyMode === 'remove' ? 'cw-key-keep' : 'cw-key-remove')
    remove.textContent = wizardKeyMode === 'remove' ? 'Keep' : 'Remove'
    remove.addEventListener('click', () => {
      wizardKeyMode = wizardKeyMode === 'remove' ? 'keep' : 'remove'
      renderConnWizard()
    })
    btns.append(replace, remove)
    panel.appendChild(wizardFieldRow(keyLabel, state, btns))
  } else if (needsKey) {
    const keyInput = document.createElement('input')
    keyInput.className = 'st-input'
    keyInput.style.flex = '1'
    keyInput.id = 'cwKey'
    keyInput.type = 'password'
    keyInput.setAttribute('aria-label', 'API key')
    keyInput.placeholder = ep?.hasKey === true ? 'New API key' : 'Paste the key'
    keyInput.autocomplete = 'off'
    keyInput.value = wizardDraft.key
    // row 83: a pasted cloud key is checked at once ("Key works - N models")
    if (tile.preset) {
      keyInput.addEventListener('change', () => {
        if (keyInput.value.trim() && !wizardTesting && wizardSaveState !== 'testing') void runWizardTest()
      })
    }
    const eye = document.createElement('button')
    eye.type = 'button'
    eye.className = 'st-icon-btn'
    eye.id = 'cwEye'
    eye.setAttribute('aria-label', 'Show or hide the key')
    eye.title = 'Show or hide the key'
    const EYE_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
    const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3l18 18"/><path d="M10.6 6c.46-.08.93-.12 1.4-.12 6.5 0 10 6.12 10 6.12a17.6 17.6 0 0 1-3.2 3.72"/><path d="M6.3 7.9C3.6 9.6 2 12 2 12s3.5 6.12 10 6.12c1.7 0 3.2-.4 4.5-1"/><path d="M9.9 10.2a3 3 0 0 0 4.2 4.2"/></svg>'
    let shown = false
    eye.innerHTML = EYE_OFF
    eye.addEventListener('click', () => {
      shown = !shown
      keyInput.type = shown ? 'text' : 'password'
      eye.innerHTML = shown ? EYE_ON : EYE_OFF
    })
    panel.appendChild(wizardFieldRow(keyLabel, keyInput, eye))
  }
  // name: prefilled from the kind/host
  const nameInput = document.createElement('input')
  nameInput.className = 'st-input'
  nameInput.style.flex = '1'
  nameInput.id = 'cwName'
  nameInput.setAttribute('aria-label', 'Connection name')
  nameInput.placeholder = 'Name'
  nameInput.value = wizardDraft.name || ep?.label || defaultWizardName(tile, wizardAddressValue)
  panel.appendChild(wizardFieldRow('Name', nameInput))
  // row 58 part 4: any edit of a field ends a failed attempt - the button
  // turns back into Save (updated in place, the focus stays in the field)
  for (const el of panel.querySelectorAll<HTMLInputElement>('#cwAddress, #cwKey, #cwName')) {
    el.addEventListener('input', () => {
      if (wizardSaveState !== 'failed') return
      wizardSaveState = 'idle'
      const btn = document.querySelector<HTMLButtonElement>('#cwSave')
      if (btn) paintWizardSave(btn)
    })
  }
  // the plain-words answer line, and 'Test' as a small link-style action
  const testRow = document.createElement('div')
  testRow.className = 'st-inline'
  const testLine = document.createElement('span')
  testLine.className = 'cw-test-line'
  testLine.id = 'cwTestLine'
  testLine.style.cssText = 'flex:1;min-width:0;font-size:12.5px;'
  const testBtn = document.createElement('button')
  testBtn.type = 'button'
  testBtn.id = 'cwTest'
  testBtn.className = 'st-link sm'
  testBtn.setAttribute('data-role', 'cw-test-link')
  testBtn.textContent = 'Test'
  testBtn.disabled = wizardTesting || wizardSaveState === 'testing'
  testBtn.addEventListener('click', () => { void runWizardTest() })
  testRow.append(testLine, testBtn)
  panel.appendChild(testRow)
  if (wizardTesting) {
    testLine.textContent = 'Testing...'
  } else if (wizardTested !== null) {
    const t = wizardTestText(wizardTested)
    testLine.textContent = t.text
    testLine.classList.add(t.cls)
  }
  // row 75: a cloud key that answered: the recommended pick is what Save
  // uses; the other picks stay one click away
  if (tile.preset && wizardTested?.online === true && wizardTested.models.length > 0) {
    const more = document.createElement('details')
    more.className = 'st-details'
    more.setAttribute('data-role', 'cw-models-more')
    if (wizardPicked !== null || wizardQuery) more.open = true
    const sum = document.createElement('summary')
    sum.textContent = 'Choose another model'
    more.append(sum, buildWizardModels(tile.preset, wizardTested.models))
    panel.appendChild(more)
  }
  // Edit: Remove connection, with its inline confirmation
  if (ep) {
    const rm = document.createElement('div')
    rm.className = 'st-inline'
    rm.style.cssText = 'margin-top:14px;padding-top:12px;border-top:1px solid var(--border);'
    if (wizardRemoveAsk) {
      rm.innerHTML = `<span class="st-confirm-text">Delete connection "${escHtml(ep.label)}"? Its per-model settings are kept and come back if you add it again.</span>`
      const yes = document.createElement('button')
      yes.type = 'button'
      yes.className = 'st-btn danger sm'
      yes.setAttribute('data-role', 'cw-remove-yes')
      yes.textContent = 'Delete'
      yes.addEventListener('click', () => {
        const id = ep.id
        const label = ep.label
        closeConnWizard()
        void persist({ ...settings, endpoints: settings.endpoints.filter((x) => x.id !== id) }, `Connection deleted: ${label}`).then(() => {
          connModelsOpen.delete(id)
          renderConnections()
          void refreshEndpointStatuses()
          aiRender()
        })
      })
      const no = document.createElement('button')
      no.type = 'button'
      no.className = 'st-btn ghost'
      no.textContent = 'Keep'
      no.addEventListener('click', () => { wizardRemoveAsk = false; renderConnWizard() })
      rm.append(yes, no)
    } else {
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'st-btn ghost'
      del.setAttribute('data-role', 'cw-remove')
      del.textContent = 'Remove connection'
      del.addEventListener('click', () => { wizardRemoveAsk = true; renderConnWizard() })
      rm.appendChild(del)
    }
    panel.appendChild(rm)
  }
  // the foot: the ONE Save (row 58 part 4), Cancel back to AI
  const save = document.createElement('button')
  save.type = 'button'
  save.id = 'cwSave'
  paintWizardSave(save)
  save.addEventListener('click', () => { void onWizardSave() })
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'st-btn big ghost'
  cancel.setAttribute('data-role', 'cw-cancel')
  cancel.textContent = 'Cancel'
  cancel.addEventListener('click', () => closeConnWizard())
  foot.append(save, cancel)
}

/** Row 75: the wizard's model choice for a cloud connection that answered:
    the pick cards its key's live list carries, then 'All models' (searchable
    above MODEL_SEARCH_MIN entries). Nothing picked yet on a new connection:
    the 'Recommended' pick shows as the selected one (what Save will take). */
function buildWizardModels(preset: ProviderPreset, models: EndpointTestResult['models']): HTMLElement {
  const wrap = document.createElement('div')
  wrap.setAttribute('data-role', 'cw-models')
  wrap.style.cssText = 'max-height:300px;overflow-y:auto;margin-top:6px;'
  const selected = wizardPicked ?? (connEditId === null ? recommendedPickId(preset, liveIdsOf(models)) : null)
  const pick = (name: string): void => {
    wizardPicked = name
    renderConnWizard()
  }
  const cards = buildPickCards({ preset, models, selected, onPick: pick })
  for (const c of cards) wrap.appendChild(c)
  if (cards.length > 0) wrap.appendChild(buildAllModelsHead())
  const search = buildModelSearch({
    count: models.length,
    value: wizardQuery,
    scope: 'wizard',
    onInput: (v) => {
      wizardQuery = v
      renderConnWizard()
      refocusModelSearch($('#connWizardBody'), 'wizard')
    },
  })
  if (search) wrap.appendChild(search)
  const shown = search ? searchModels(models, wizardQuery) : models
  for (const m of shown) {
    const row = document.createElement('button')
    row.className = 'm-item' + (m.name === selected ? ' active' : '')
    row.setAttribute('data-role', 'cw-model-row')
    row.setAttribute('data-model', m.name)
    const top = document.createElement('span')
    top.className = 'm-top'
    const nm = document.createElement('span')
    nm.className = 'm-name'
    nm.textContent = m.name
    top.appendChild(nm)
    row.appendChild(top)
    if (m.contextLength !== undefined) {
      const meta = document.createElement('span')
      meta.className = 'm-vram'
      meta.textContent = `${ctxK(m.contextLength)} context`
      row.appendChild(meta)
    }
    row.addEventListener('click', () => pick(m.name))
    wrap.appendChild(row)
  }
  return wrap
}

/** Row 58 part 4: the one Save button's look for the attempt's state:
    primary 'Save', disabled 'Testing...', or secondary 'Save anyway'. */
function paintWizardSave(btn: HTMLButtonElement): void {
  const failed = wizardSaveState === 'failed'
  btn.className = failed ? 'st-btn big' : 'st-btn big primary'
  // row 83: a new cloud key that answered saves and uses its model at once
  const useName = connEditId === null ? (wizardPicked ?? wizardRecommended()) : wizardPicked
  btn.textContent = wizardSaveState === 'testing' ? 'Testing...' : failed ? 'Save anyway' : useName ? `Save and use ${useName}` : 'Save'
  btn.disabled = wizardSaveState === 'testing' || wizardTesting
  btn.setAttribute('data-state', wizardSaveState)
  btn.setAttribute('aria-busy', wizardSaveState === 'testing' ? 'true' : 'false')
}

/** Row 58 part 4: an Edit that changes only the name (same address or
    preset, no key typed, the stored key kept) saves without a test. */
function nameOnlyEdit(): boolean {
  if (connEditId === null) return false
  const ep = settings.endpoints.find((e) => e.id === connEditId)
  if (!ep) return false
  const tile = wizardTile()
  if ((tile.preset ?? null) !== (ep.preset ?? null)) return false
  if (wizardKeyMode !== 'keep') return false
  const keyInput = document.querySelector<HTMLInputElement>('#cwKey')
  if (keyInput && keyInput.value.trim() !== '') return false
  if (tile.preset) return true
  const addressInput = document.querySelector<HTMLInputElement>('#cwAddress')
  const address = stripTrailingV1((addressInput?.value ?? '').trim())
  return address === ep.baseUrl && (tile.kind === ep.kind)
}

/** Row 58 part 4: the one Save. A failed attempt ('Save anyway') and a
    name-only edit save at once; otherwise the test runs first: a pass saves
    and closes, a fail shows the reason and turns the button into 'Save
    anyway'. */
async function onWizardSave(): Promise<void> {
  if (wizardSaveState === 'testing' || wizardTesting) return
  if (wizardSaveState === 'failed' || nameOnlyEdit()) {
    await saveConnWizard(false)
    return
  }
  // row 75: the model choice already on screen (a Test that answered)
  const choiceShown = wizardTile().preset !== undefined && wizardTested?.online === true && wizardTested.models.length > 0
  // the inputs must be valid before the test (address rules, duplicates)
  if (!wizardInputsValid()) return
  wizardSaveState = 'testing'
  wizardTested = null
  renderConnWizard()
  const res = await testWizardInputs()
  // Cancel / Escape while the test ran: nothing more to do
  if (!wizardOpenNow() || wizardSaveState !== 'testing') return
  if (res === null) {
    wizardSaveState = 'idle'
    renderConnWizard()
    return
  }
  wizardTested = res
  if (res.online) {
    wizardSaveState = 'idle'
    // row 75: a new cloud connection shows its model choice (the picks as
    // cards, the Recommended one selected) before it is saved; the next
    // Save confirms. A choice already on screen saves at once.
    void choiceShown
    await saveConnWizard(true)
    return
  }
  // the server answered 401: the key row shows itself now
  if (res.reason === 'key rejected') wizardKeyRowOpen = true
  wizardSaveState = 'failed'
  renderConnWizard()
}

/** The Test answer in the row's plain words (part 5): 'Connected - 1 model:
    qwen4 (262k context)', 'Key rejected', 'Nothing answers at this address',
    'This is not an AI server'. */
function wizardTestText(res: EndpointTestResult): { cls: string; text: string } {
  if (res.online) {
    const n = res.models.length
    if (n === 0) return { cls: 'ok', text: 'Connected - no models listed' }
    const rec = wizardRecommended()
    if (wizardTile().preset) return { cls: 'ok', text: `Key works · ${n} model${n === 1 ? '' : 's'} available${rec ? ` · recommended: ${rec}` : ''}` }
    const first = res.models[0]
    const ctx = first.contextLength !== undefined ? ` (${ctxK(first.contextLength)} context)` : ''
    return { cls: 'ok', text: `Connected - ${n} model${n === 1 ? '' : 's'}: ${first.name}${ctx}` }
  }
  if (res.reason === 'key rejected') return { cls: 'bad', text: 'Key rejected' }
  if (res.reason === 'timeout' || res.reason === 'unreachable') return { cls: 'bad', text: 'Nothing answers at this address' }
  if (res.reason === 'not an Ollama/OpenAI server') return { cls: 'bad', text: 'This is not an AI server' }
  // row 51 part 8: a preset's Test shows the part-6 sentence as it is
  // ('Key rejected', 'No credit left on this account', ...)
  return { cls: 'bad', text: res.reason ?? 'This is not an AI server' }
}

/** Row 57 part 5b: with no key typed, the Edit wizard's Test names the
    connection so main tests it with ITS stored key (main checks the target
    is the connection's own); nothing when the key is being removed. */
function storedKeyRef(): { providerId?: string } {
  if (connEditId === null || wizardKeyMode === 'remove') return {}
  const ep = settings.endpoints.find((e) => e.id === connEditId)
  return ep?.hasKey === true ? { providerId: connEditId } : {}
}

/** Row 58 part 4: the save-side checks of the inputs, run before Save's
    test too (a bad address never gets tested). */
function wizardInputsValid(): boolean {
  const tile = wizardTile()
  if (tile.preset) return true
  const addressInput = $<HTMLInputElement>('#cwAddress')
  const baseUrl = stripTrailingV1(addressInput.value.trim())
  if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
    toastFn('The address must start with http:// or https://', '!')
    return false
  }
  if (settings.endpoints.some((e) => e.baseUrl === baseUrl && e.id !== connEditId)) {
    toastFn('That address is already in the list', '!')
    return false
  }
  return true
}

/** The connection test of the wizard's current inputs (the Test link and
    the one Save share it); null when the address is not valid. A cloud
    tile calls the preset's models endpoint with the key (OpenRouter: GET
    /key); row 57 part 5b: with no key typed, an Edit names the connection
    so main tests it with its stored key. */
async function testWizardInputs(): Promise<EndpointTestResult | null> {
  const tile = wizardTile()
  const keyInput = document.querySelector('#cwKey') as HTMLInputElement | null
  const apiKey = keyInput?.value.trim() || undefined
  if (tile.preset) {
    try {
      return await window.purr.engine.testEndpoint({
        baseUrl: presetSpec(tile.preset).root,
        ...(apiKey ? { apiKey } : storedKeyRef()),
        preset: tile.preset,
      })
    } catch {
      return { online: false, reason: 'unreachable', kind: null, models: [] }
    }
  }
  const addressInput = $<HTMLInputElement>('#cwAddress')
  const address = stripTrailingV1(addressInput.value.trim())
  if (!/^https?:\/\/\S+$/i.test(address)) {
    toastFn('The address must start with http:// or https://', '!')
    return null
  }
  // the stripped address is what gets saved and tested
  addressInput.value = address
  wizardDraft.address = address
  try {
    return await window.purr.engine.testEndpoint({ baseUrl: address, ...(apiKey ? { apiKey } : storedKeyRef()) })
  } catch {
    return { online: false, reason: 'unreachable', kind: null, models: [] }
  }
}

/** The 'Test' link: shows the answer, saves nothing and leaves the Save
    button as it is. */
async function runWizardTest(): Promise<void> {
  if (wizardTesting || wizardSaveState === 'testing') return
  if (!wizardTile().preset) {
    const address = stripTrailingV1($<HTMLInputElement>('#cwAddress').value.trim())
    if (!/^https?:\/\/\S+$/i.test(address)) {
      toastFn('The address must start with http:// or https://', '!')
      return
    }
  }
  wizardTesting = true
  wizardTested = null
  renderConnWizard()
  const res = await testWizardInputs()
  wizardTesting = false
  if (!wizardOpenNow()) return
  wizardTested = res
  // the server answered 401: the key row shows itself now
  if (res && !res.online && res.reason === 'key rejected') wizardKeyRowOpen = true
  renderConnWizard()
}

/** Save / 'Save anyway': the same path - the endpoint keeps its id when
    editing, an empty key input removes the key; the probe on save (the row 46
    pattern) makes the card's dot follow the answer right away. Row 58 part 4:
    `tested` = the test just passed (no second warning); otherwise a probe
    that finds the connection offline says so after 'Saved'. */
async function saveConnWizard(tested: boolean): Promise<void> {
  const tile = wizardTile()
  const editing = connEditId === null ? null : settings.endpoints.find((e) => e.id === connEditId) ?? null
  // row 75: the wizard's model choice, read before closeConnWizard resets it
  const picked = tile.preset ? wizardPicked : null
  let baseUrl: string
  if (tile.preset) {
    // row 51 part 8: a cloud connection stores the preset's documented root;
    // there is no address to type, and the duplicate-address rule does not
    // apply (the same preset can be added twice with different keys)
    baseUrl = presetSpec(tile.preset).root
  } else {
    const addressInput = $<HTMLInputElement>('#cwAddress')
    baseUrl = stripTrailingV1(addressInput.value.trim())
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
      toastFn('The address must start with http:// or https://', '!')
      return
    }
    if (settings.endpoints.some((e) => e.baseUrl === baseUrl && e.id !== editing?.id)) {
      toastFn('That address is already in the list', '!')
      return
    }
  }
  const kind: ProviderKind = tile.preset ? presetSpec(tile.preset).kind : tile.kind
  const nameInput = document.querySelector('#cwName') as HTMLInputElement | null
  const label = nameInput?.value.trim() || defaultWizardName(tile, baseUrl)
  const keyInput = document.querySelector('#cwKey') as HTMLInputElement | null
  const apiKey = keyInput?.value.trim() ?? ''
  let probeId: string
  if (editing) {
    // row 57 part 5b: a typed key is sent once (write-only) and main merges
    // it; Remove sends clearKey; otherwise main keeps the stored key, unless
    // the address moved to another host (then the key is not carried over)
    const next: ProviderInfo = { ...editing, kind, baseUrl, label }
    delete next.hasKey
    if (tile.preset) next.preset = tile.preset
    else delete next.preset
    if (apiKey) next.apiKey = apiKey
    else if (wizardKeyMode === 'remove') next.clearKey = true
    probeId = editing.id
    await persist(
      { ...settings, endpoints: settings.endpoints.map((x) => (x.id === editing.id ? next : x)) },
      'Saved',
    )
    if (editing.hasKey === true && !apiKey && wizardKeyMode !== 'remove'
      && settings.endpoints.find((x) => x.id === editing.id)?.hasKey !== true) {
      toastFn('The key was not kept because the address moved to another server; edit the connection to enter it again', '!')
    }
  } else {
    const ep: ProviderInfo = {
      id: `manual:${Date.now().toString(36)}`,
      kind,
      baseUrl,
      label,
      detected: 'manual',
      online: false,
      ...(tile.preset ? { preset: tile.preset } : {}),
      ...(apiKey ? { apiKey } : {}),
    }
    probeId = ep.id
    await persist({ ...settings, endpoints: [...settings.endpoints, ep] }, 'Saved')
  }
  closeConnWizard()
  // probe on save: engine:probe imbina endpoint-urile manuale si raporteaza online/offline
  try {
    const probe = await window.purr.engine.probe()
    const found = probe.providers.find((p) => p.id === probeId)
    settings = {
      ...settings,
      endpoints: settings.endpoints.map((x) => (x.id === probeId ? { ...x, online: found?.online === true } : x)),
    }
    notify(settings)
    // row 58 part 4: 'Saved' is the answer; only an offline result after an
    // untested save ('Save anyway', a name-only edit) adds a warning
    if (!tested && found?.online !== true) toastFn(`Saved, but ${label} does not answer right now`, '!')
    // row 75: the model picked on the last step, or (a new cloud
    // connection) the 'Recommended' pick its live list carries
    if (tile.preset && (picked !== null || !editing)) await selectConnectionModel(probeId, picked, !editing)
  } catch {
    /* probe-ul esueaza: endpoint-ul ramane in lista, statusul se reia la urmatoarea deschidere */
  }
  renderConnections()
  // row 46 part 1: the live status map follows the new endpoint right away
  void refreshEndpointStatuses()
  aiRender()
}

/* ---------------- row 03: memoria automata ---------------- */
/* Facts list in the popover: filter chips All / Global / the current project,
   one .ep-row per fact with a scope badge and a source badge, and a delete
   button per row. Every chip sends its own memory:list payload; delete goes
   through memory:remove (main owns memory.json). */

let memoryFacts: MemoryFact[] = []
let memoryFilter: 'all' | 'global' | 'project' = 'all'
let currentProject: () => { id: string; name: string } | null = () => null

/** The payload each chip sends; the Project chip is disabled without one. */
function memoryListReq(): { scope?: string } | undefined {
  if (memoryFilter === 'global') return { scope: 'global' }
  if (memoryFilter === 'project') {
    const p = currentProject()
    return p ? { scope: p.id } : undefined
  }
  return undefined
}

async function loadMemoryFacts(): Promise<void> {
  // the Project filter left on from a project session falls back to All on a
  // session without a project: the chip is disabled there and must not stay
  // highlighted over the full list (review 1, S3)
  if (memoryFilter === 'project' && currentProject() === null) memoryFilter = 'all'
  try {
    memoryFacts = await window.purr.memory.list(memoryListReq())
  } catch {
    memoryFacts = []
  }
}

/** row 83: the fact under the inline "Delete this fact? Delete / Keep" */
let memoryConfirm: string | null = null
let projectName: (id: string) => string | null = () => null

function renderMemory(): void {
  const p = currentProject()
  const projChip = $<HTMLButtonElement>('#memFilterProject')
  projChip.textContent = p ? p.name : 'Project'
  projChip.disabled = p === null
  projChip.title = p ? `The facts of ${p.name}` : 'Open a project chat to see its facts'
  const chips: Array<[string, 'all' | 'global' | 'project']> = [
    ['#memFilterAll', 'all'],
    ['#memFilterGlobal', 'global'],
    ['#memFilterProject', 'project'],
  ]
  for (const [sel, f] of chips) {
    $(sel).classList.toggle('on', f === memoryFilter)
    $(sel).classList.toggle('primary', f === memoryFilter)
    $(sel).setAttribute('aria-pressed', f === memoryFilter ? 'true' : 'false')
  }
  $<HTMLInputElement>('#setMemoryAuto').checked = settings.memoryAuto !== false
  const box = $('#settingsMemory')
  box.innerHTML = ''
  $<HTMLElement>('#memCount').textContent = `${memoryFacts.length} fact${memoryFacts.length === 1 ? '' : 's'}`
  if (memoryFacts.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'st-empty empty-hint'
    hint.textContent = 'Nothing here yet. Say "remember that..." in a chat, or let purr learn from longer chats.'
    box.appendChild(hint)
    return
  }
  for (const f of memoryFacts) {
    const row = document.createElement('div')
    row.className = 'st-item tight ep-row'
    row.setAttribute('data-fact', f.id)
    const name = document.createElement('span')
    name.className = 'ep-name'
    name.style.cssText = 'flex:1 1 280px;min-width:0;font-size:13.5px;color:var(--text);white-space:normal;'
    name.textContent = f.fact
    const scope = document.createElement('span')
    const global = f.scope === 'global'
    scope.className = 'st-pill scope' + (global ? ' muted' : '')
    scope.setAttribute('data-role', 'mem-scope')
    scope.textContent = global ? 'Global' : `Project: ${projectName(f.scope) ?? (currentProject()?.id === f.scope ? currentProject()?.name : null) ?? 'a project'}`
    // row 42 part 18: the source stays readable (manual / auto) as the tip
    scope.title = f.source === 'auto' ? 'Learned from a chat' : 'Saved on an explicit request (remember_fact or plain chat)'
    row.append(name, scope)
    if (memoryConfirm === f.id) {
      const wrap = document.createElement('span')
      wrap.className = 'st-confirm'
      wrap.setAttribute('data-role', 'mem-confirm')
      wrap.innerHTML = '<span class="st-confirm-text">Delete this fact?</span>'
      const yes = document.createElement('button')
      yes.type = 'button'
      yes.className = 'st-btn danger sm'
      yes.setAttribute('data-role', 'mem-confirm-yes')
      yes.textContent = 'Delete'
      yes.addEventListener('click', () => { memoryConfirm = null; void forgetMemoryFact(f.id) })
      const no = document.createElement('button')
      no.type = 'button'
      no.className = 'st-btn ghost sm'
      no.setAttribute('data-role', 'mem-confirm-no')
      no.textContent = 'Keep'
      no.addEventListener('click', () => { memoryConfirm = null; renderMemory() })
      wrap.append(yes, no)
      row.appendChild(wrap)
    } else {
      row.appendChild(inlineTrash('mem-remove', 'Delete fact', () => { memoryConfirm = f.id; renderMemory() }))
    }
    box.appendChild(row)
  }
}

/** row 83: the trash button of a row whose delete confirms inline. */
function inlineTrash(role: string, ariaLabel: string, onAsk: () => void): HTMLElement {
  const del = document.createElement('button')
  del.type = 'button'
  del.className = 'st-icon-btn trash-btn'
  del.setAttribute('data-role', role)
  del.setAttribute('aria-label', ariaLabel)
  del.title = ariaLabel
  del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>'
  del.addEventListener('click', (ev) => { ev.stopPropagation(); onAsk() })
  return del
}

/** row 83: an inline "question? Yes / Keep" that replaces a row's trash. */
function inlineConfirm(role: string, question: string, yesLabel: string, onYes: () => void, onNo: () => void): HTMLElement {
  const wrap = document.createElement('span')
  wrap.className = 'st-confirm'
  wrap.setAttribute('data-role', `${role}-confirm`)
  const q = document.createElement('span')
  q.className = 'st-confirm-text'
  q.textContent = question
  const yes = document.createElement('button')
  yes.type = 'button'
  yes.className = 'st-btn danger sm'
  yes.setAttribute('data-role', `${role}-confirm-yes`)
  yes.textContent = yesLabel
  yes.addEventListener('click', (ev) => { ev.stopPropagation(); onYes() })
  const no = document.createElement('button')
  no.type = 'button'
  no.className = 'st-btn ghost sm'
  no.setAttribute('data-role', `${role}-confirm-no`)
  no.textContent = 'Keep'
  no.addEventListener('click', (ev) => { ev.stopPropagation(); onNo() })
  wrap.append(q, yes, no)
  return wrap
}

async function forgetMemoryFact(id: string): Promise<void> {
  try {
    const removed = await window.purr.memory.remove({ id })
    if (!removed) {
      toastFn('That fact is already gone', '!')
      return
    }
    toastFn('Fact forgotten')
    await loadMemoryFacts()
    renderMemory()
  } catch (e) {
    toastFn(`Could not forget the fact: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

function wireMemory(): void {
  const chips: Array<[string, 'all' | 'global' | 'project']> = [
    ['#memFilterAll', 'all'],
    ['#memFilterGlobal', 'global'],
    ['#memFilterProject', 'project'],
  ]
  for (const [sel, f] of chips) {
    $(sel).addEventListener('click', () => {
      if (memoryFilter === f) return
      memoryFilter = f
      void (async () => {
        await loadMemoryFacts()
        renderMemory()
      })()
    })
  }
}

/* ---------------- row 25: the skills block (extensions design §3) ---------------- */
/* One .ep-row per discovered skill: name, scope badge, enable checkbox and
   an Open folder button; invalid skills are listed with their reason (§6).
   The enable toggle persists through the existing settings:set path
   (Settings.disabledSkills, addendum 3); Import opens the native folder
   picker and lets main copy the folder (addendum 4), with the trust warning
   toast the plan fixes. Open folder and Import are native/desktop actions;
   V40 only checks that the buttons exist, it never clicks them. */

let skills: SkillMeta[] = []
let invalidSkills: InvalidSkill[] = []
let getProjectRoot: () => string | null = () => null

async function loadSkills(): Promise<void> {
  try {
    const res = await window.purr.skills.list({ projectRoot: getProjectRoot() })
    skills = res.skills
    invalidSkills = res.invalid
  } catch {
    skills = []
    invalidSkills = []
  }
}

/** row 83: the skill under the inline "Delete its folder?" */
let skillConfirm: string | null = null

function renderSkills(): void {
  const box = $('#settingsSkills')
  box.innerHTML = ''
  $<HTMLElement>('#skillCount').textContent = `${skills.length} skill${skills.length === 1 ? '' : 's'}`
  if (skills.length === 0 && invalidSkills.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'st-empty empty-hint'
    hint.textContent = 'No skills yet. Add one below: from a link, from a folder, or write it here.'
    box.appendChild(hint)
    return
  }
  const project = currentProject()
  for (const s of skills) {
    const row = document.createElement('div')
    row.className = 'st-item ep-row'
    row.setAttribute('data-skill', s.name)
    const text = document.createElement('div')
    text.className = 'st-item-text'
    const head = document.createElement('div')
    head.className = 'st-name sm'
    const name = document.createElement('span')
    name.className = 'ep-name'
    name.style.cssText = 'font-size:14px;color:var(--text);'
    name.textContent = s.name
    const badge = document.createElement('span')
    badge.className = 'st-pill badge' + (s.scope === 'global' ? ' muted' : '')
    badge.setAttribute('data-role', 'skill-scope')
    badge.textContent = s.scope === 'global' ? 'Global' : `Project${project ? `: ${project.name}` : ''}`
    // row 46 part 3: the source (folder / url / created) stays as the tip
    badge.title = s.source === 'url' ? 'Added from a link' : s.source === 'created' ? 'Created in Settings' : 'Added from a folder'
    head.append(name, badge)
    const desc = document.createElement('div')
    desc.className = 'st-line'
    desc.textContent = s.description
    text.append(head, desc)
    const toggle = document.createElement('input')
    toggle.type = 'checkbox'
    toggle.className = 'st-switch'
    toggle.setAttribute('role', 'switch')
    toggle.checked = s.enabled
    toggle.setAttribute('aria-label', `Enable skill ${s.name}`)
    toggle.addEventListener('change', () => {
      void toggleSkillEnabled(s, toggle.checked)
    })
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'st-btn ghost'
    open.setAttribute('data-role', 'skill-open')
    open.textContent = 'Open folder'
    open.addEventListener('click', () => {
      void openSkillFolder(s)
    })
    row.append(text, toggle, open)
    // row 46 part 3: Remove is for the global skills only (a project skill
    // lives in the user's repository folder); row 83: inline confirmation
    if (s.scope === 'global') {
      if (skillConfirm === s.name) {
        row.append(inlineConfirm('skill', 'Delete its folder?', 'Remove', () => { skillConfirm = null; void removeSkill(s) }, () => { skillConfirm = null; renderSkills() }))
      } else {
        row.append(inlineTrash('skill-remove', `Remove ${s.name}`, () => { skillConfirm = s.name; renderSkills() }))
      }
    }
    box.appendChild(row)
  }
  // invalid skills: listed with the reason, never in the prompt (§6)
  for (const inv of invalidSkills) {
    const row = document.createElement('div')
    row.className = 'st-item ep-row'
    row.setAttribute('data-skill-invalid', inv.folder ?? '')
    const text = document.createElement('div')
    text.className = 'st-item-text'
    const head = document.createElement('div')
    head.className = 'st-name sm'
    head.textContent = inv.folder ?? '(unnamed folder)'
    head.title = inv.dir
    const badge = document.createElement('span')
    badge.className = 'st-pill badge warn'
    badge.textContent = 'invalid'
    head.appendChild(badge)
    const why = document.createElement('div')
    why.className = 'st-line'
    why.style.color = 'var(--warn)'
    why.textContent = `Not loaded: ${inv.error}. Fix it or remove the skill.`
    text.append(head, why)
    const toggle = document.createElement('input')
    toggle.type = 'checkbox'
    toggle.className = 'st-switch'
    toggle.disabled = true
    toggle.setAttribute('aria-label', `Skill ${inv.folder ?? ''} is not loaded`)
    row.append(text, toggle)
    box.appendChild(row)
  }
}

/** The enable toggle: adds/removes the `scope:name` entry of
    Settings.disabledSkills through the existing persist path. */
async function toggleSkillEnabled(s: SkillMeta, enable: boolean): Promise<void> {
  const entry = `${s.scope}:${s.name}`
  const current = settings.disabledSkills ?? []
  const next = enable ? current.filter((e) => e !== entry) : [...current, entry]
  if (next.length === current.length && enable) return // already enabled: nothing saved
  await persist({ ...settings, disabledSkills: next }, enable ? `Skill enabled: ${s.name}` : `Skill disabled: ${s.name}`)
  await loadSkills()
  renderSkills()
}

async function openSkillFolder(s: SkillMeta): Promise<void> {
  try {
    // review-1 F2: scope + the session's project root, so a project skill
    // (or one overriding a global of the same name) opens its own folder
    await window.purr.skills.open({ name: s.name, scope: s.scope, projectRoot: s.scope === 'project' ? getProjectRoot() : null })
  } catch (e) {
    toastFn(`Could not open the skill folder: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

async function importSkillFolder(): Promise<void> {
  // the native picker: cancel ends it silently (the existing fs pattern)
  let folder: string | null = null
  try {
    folder = await window.purr.fs.pickFolder()
  } catch (e) {
    toastFn(`Could not open the folder picker: ${e instanceof Error ? e.message : String(e)}`, '!')
    return
  }
  if (!folder) return
  try {
    const res = await window.purr.skills.import({ folder })
    // the warning the plan fixes (§3): skills from others must be trusted
    // like software
    toastFn(`Skill imported: ${res.name}. Skills from others must be trusted like software: audit them before use.`)
    await loadSkills()
    renderSkills()
  } catch (e) {
    toastFn(`Skill import refused: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

/* ---------------- row 46 part 3: Add skill (folder / URL / create) ---------------- */

/** which Add-skill block is open right now (renderer UI state only) */
let skillAddMode: 'url' | 'folder' | 'create' = 'url'
/** the fetched From-URL preview awaiting the user's Install click */
let skillUrlPreview: { previewId: string; name: string; description: string; skillText: string; files: { path: string; size: number }[]; url: string } | null = null

/** row 83: the three tabs of Add a skill (From a link / From a folder /
    Create one); 'none' (an old caller) means the link tab. */
function setSkillAddMode(mode: 'none' | 'url' | 'folder' | 'create'): void {
  skillAddMode = mode === 'none' ? 'url' : mode
  $<HTMLElement>('#skillUrlBlock').style.display = skillAddMode === 'url' ? '' : 'none'
  $<HTMLElement>('#skillFolderBlock').style.display = skillAddMode === 'folder' ? '' : 'none'
  $<HTMLElement>('#skillCreateBlock').style.display = skillAddMode === 'create' ? '' : 'none'
  for (const b of document.querySelectorAll<HTMLElement>('[data-skill-tab]')) {
    const on = b.getAttribute('data-skill-tab') === skillAddMode
    b.classList.toggle('on', on)
    b.setAttribute('aria-selected', on ? 'true' : 'false')
  }
  if (skillAddMode !== 'url' || mode === 'none') {
    skillUrlPreview = null
    renderSkillUrlPreview()
  }
}

/** The preview step: the SKILL.md text and the file list, before anything
    is written; Install confirms, Cancel discards (nothing was written). */
function renderSkillUrlPreview(): void {
  const box = $('#skillUrlPreview')
  const actions = $('#skillUrlActions')
  box.innerHTML = ''
  if (!skillUrlPreview) {
    box.style.display = 'none'
    actions.style.display = 'none'
    return
  }
  box.style.display = ''
  actions.style.display = ''
  const n = skillUrlPreview.files.length
  box.innerHTML = `<div style="margin-top:12px;padding:12px;border-radius:10px;background:var(--bg);border:1px solid var(--border);">
    <div class="st-name sm ep-row" style="padding:0;"><span class="ep-name" style="font-size:14px;color:var(--text);flex:none;">${escHtml(skillUrlPreview.name)}</span> <span class="st-pill badge muted">${n} file${n === 1 ? '' : 's'}</span></div>
    <div class="st-line" style="margin-top:4px;">${escHtml(skillUrlPreview.description)} Checked: ${n === 1 ? 'one file' : `${n} files`}, all inside the skill folder.</div>
    <details class="st-details"><summary>Files and SKILL.md</summary>
      <div data-role="skill-url-files" class="st-log">${skillUrlPreview.files.map((f) => `${escHtml(f.path)}  ${f.size} B`).join('\n')}</div>
      <div data-role="skill-url-text" class="st-log">${escHtml(skillUrlPreview.skillText)}</div>
    </details>
  </div>`
}

async function fetchSkillFromUrl(): Promise<void> {
  const input = $<HTMLInputElement>('#setSkillUrl')
  const url = input.value.trim()
  if (!url) {
    toastFn('Type the https URL of the skill first', '!')
    return
  }
  try {
    skillUrlPreview = await window.purr.skills.fetchUrl({ url })
    renderSkillUrlPreview()
  } catch (e) {
    skillUrlPreview = null
    renderSkillUrlPreview()
    toastFn(`Skill URL refused: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

async function installSkillFromUrl(): Promise<void> {
  if (!skillUrlPreview) return
  try {
    const res = await window.purr.skills.installFromUrl({ previewId: skillUrlPreview.previewId })
    skillUrlPreview = null
    $<HTMLInputElement>('#setSkillUrl').value = ''
    renderSkillUrlPreview()
    // the same trust warning the folder import carries (row 25 §3)
    toastFn(`Skill installed: ${res.name}. Skills from others must be trusted like software: audit them before use.`)
    await loadSkills()
    renderSkills()
  } catch (e) {
    toastFn(`Skill install refused: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

async function createSkillFromForm(): Promise<void> {
  const name = $<HTMLInputElement>('#setSkillName').value.trim()
  const description = $<HTMLInputElement>('#setSkillDesc').value.trim()
  const body = $<HTMLTextAreaElement>('#setSkillBody').value
  try {
    const res = await window.purr.skills.create({ name, description, body })
    $<HTMLInputElement>('#setSkillName').value = ''
    $<HTMLInputElement>('#setSkillDesc').value = ''
    $<HTMLTextAreaElement>('#setSkillBody').value = ''
    setSkillAddMode('none')
    toastFn(`Skill created: ${res.name}`)
    await loadSkills()
    renderSkills()
  } catch (e) {
    toastFn(`Skill not created: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

/** row 46 part 3: Remove - the global skill folder (QUESTIONS.md 5). */
async function removeSkill(s: SkillMeta): Promise<void> {
  try {
    const removed = await window.purr.skills.remove({ name: s.name })
    if (!removed) {
      toastFn(`Skill ${s.name} is already gone`, '!')
    } else {
      toastFn(`Skill removed: ${s.name}`)
    }
    await loadSkills()
    renderSkills()
  } catch (e) {
    toastFn(`Could not remove the skill: ${e instanceof Error ? e.message : String(e)}`, '!')
  }
}

/* ---------------- row 26: the mcp servers block (extensions design §4.4) ---------------- */
/* One .ep-row per configured server: dot (connected), name, transport badge,
   Tools .act expanding the per-tool checkboxes (opt-in, 16-tool total cap -
   the 17th checkbox is refused with the cap message, §6), Log .act expanding
   the capped stderr log, and delete. The add form (.set-input / .set-select)
   carries name, transport, command + args or URL, env / headers as KEY=value
   lines and the trusted checkbox with its warning. Every change goes through
   persist -> settings:set -> normalizeSettings (normalizeMcpServers). */

let mcpStatus: McpServerStatus[] = []
/** which server's Tools expansion is open right now (id or null) */
let mcpToolsOpen: string | null = null
/** which server's Log expansion is open right now (id or null) */
let mcpLogOpen: string | null = null
/** row 59 part 1: which server's Env / Headers expansion is open (id or null) */
let mcpSecretsOpen: string | null = null
/** row 59 part 1: the stored value being replaced right now: `<id>\n<name>` */
let mcpSecretReplacing: string | null = null

async function loadMcpStatus(): Promise<void> {
  try {
    mcpStatus = await window.purr.mcp.status()
  } catch {
    mcpStatus = []
  }
}

/** The total number of enabled tools across all servers (the 16 cap). */
function mcpEnabledToolCount(): number {
  return (settings.mcpServers ?? []).reduce((n, c) => n + (c.enabledTools ?? []).length, 0)
}

/* row 62 part 2: one .ep-row per protected folder with the row 49 trash
   button (the MCP-list pattern); the count line shows the length. The list
   holds the user's additions only - the platform defaults always apply on
   top and are not listed. */
function renderProtectedFolders(): void {
  const box = $('#settingsProtected')
  if (!box) return
  const list = settings.protectedFolders ?? []
  $<HTMLElement>('#protectedCount').textContent = list.length ? `· ${list.length} folder${list.length === 1 ? '' : 's'} added` : ''
  box.innerHTML = ''
  box.style.display = list.length ? '' : 'none'
  if (list.length === 0) return
  for (const p of list) {
    const row = document.createElement('div')
    row.className = 'ep-row'
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;'
    const name = document.createElement('span')
    name.className = 'ep-name mono-sm'
    name.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere;color:var(--st-text-2);'
    name.textContent = p
    name.title = p
    const del = buildTrashButton(
      'protected-remove',
      `Remove protected folder ${p}`,
      { title: 'Remove protected folder', text: `Remove "${p}" from the protected folders list? The platform defaults still apply.`, okLabel: 'Remove' },
      () => {
        void persist(
          { ...settings, protectedFolders: (settings.protectedFolders ?? []).filter((x) => x !== p) },
          'Protected folder removed',
        ).then(() => renderProtectedFolders())
      },
    )
    row.append(name, del)
    box.appendChild(row)
  }
}

/** row 83: the server under the inline delete confirmation, the one whose
    Edit panel is open, and the last Test answer per server */
let mcpConfirm: string | null = null
let mcpEditOpen: string | null = null
const mcpTestText = new Map<string, string>()

function mcpStateOf(cfg: McpServerConfig, status: McpServerStatus | undefined): { text: string; cls: string } {
  if (!cfg.enabled) return { text: 'Off', cls: 'muted' }
  if (status?.connected) return { text: 'Running', cls: 'ok' }
  if (status?.error) return { text: 'Error', cls: 'bad' }
  return { text: 'Starts when needed', cls: 'muted' }
}

function renderMcp(): void {
  const box = $('#settingsMcp')
  box.innerHTML = ''
  const servers = settings.mcpServers ?? []
  $<HTMLElement>('#mcpCount').textContent = `${servers.length} server${servers.length === 1 ? '' : 's'} · ${mcpEnabledToolCount()}/${MCP_TOOLS_CAP} tools on`
  if (servers.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'st-empty empty-hint'
    hint.textContent = 'No servers yet. Add one below.'
    box.appendChild(hint)
    return
  }
  for (const cfg of servers) {
    const status = mcpStatus.find((s) => s.id === cfg.id)
    const row = document.createElement('div')
    row.className = 'st-item ep-row'
    row.setAttribute('data-mcp-id', cfg.id)
    const text = document.createElement('div')
    text.className = 'st-item-text'
    const head = document.createElement('div')
    head.className = 'st-name sm'
    const name = document.createElement('span')
    name.className = 'ep-name'
    name.style.cssText = 'font-size:14px;color:var(--text);'
    name.textContent = cfg.name
    const st = mcpStateOf(cfg, status)
    const pill = document.createElement('span')
    pill.className = `st-pill badge ${st.cls}`
    pill.setAttribute('data-role', 'mcp-state')
    pill.textContent = st.text
    pill.title = status?.error ?? ''
    head.append(name, pill)
    if (cfg.trusted) {
      const trust = document.createElement('span')
      trust.className = 'st-pill badge muted'
      trust.textContent = 'trusted'
      trust.title = 'Trusted: read-only tools skip the confirmation'
      head.append(trust)
    }
    const cmd = document.createElement('div')
    cmd.className = 'st-line mono-sm'
    cmd.textContent = cfg.transport === 'stdio' ? `${cfg.command ?? ''} ${(cfg.args ?? []).join(' ')}`.trim() : (cfg.url ?? '')
    text.append(head, cmd)
    const tested = mcpTestText.get(cfg.id)
    if (tested) {
      const tl = document.createElement('div')
      tl.className = 'st-note'
      tl.setAttribute('data-role', 'mcp-test-line')
      tl.style.marginTop = '3px'
      tl.textContent = tested
      text.appendChild(tl)
    }
    const mk = (label: string, role: string, expanded: boolean | null, fn: () => void): HTMLButtonElement => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'st-btn ghost'
      b.setAttribute('data-role', role)
      if (expanded !== null) b.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      b.textContent = label
      b.addEventListener('click', fn)
      return b
    }
    const toolsBtn = mk(`Tools (${(cfg.enabledTools ?? []).length})`, 'mcp-tools', mcpToolsOpen === cfg.id, () => {
      mcpToolsOpen = mcpToolsOpen === cfg.id ? null : cfg.id
      renderMcp()
    })
    const testBtn = mk('Test', 'mcp-test', null, () => { void testMcpServer(cfg) })
    const editBtn = mk('Edit', 'mcp-edit', mcpEditOpen === cfg.id, () => {
      mcpEditOpen = mcpEditOpen === cfg.id ? null : cfg.id
      mcpSecretReplacing = null
      renderMcp()
    })
    row.append(text, toolsBtn, testBtn, editBtn)
    if (mcpConfirm === cfg.id) {
      row.append(inlineConfirm('mcp', 'Delete this server?', 'Delete', () => {
        mcpConfirm = null
        void persist(
          { ...settings, mcpServers: servers.filter((x) => x.id !== cfg.id) },
          `MCP server removed: ${cfg.name}`,
        ).then(async () => {
          if (mcpToolsOpen === cfg.id) mcpToolsOpen = null
          if (mcpLogOpen === cfg.id) mcpLogOpen = null
          if (mcpEditOpen === cfg.id) mcpEditOpen = null
          await loadMcpStatus()
          renderMcp()
        })
      }, () => { mcpConfirm = null; renderMcp() }))
    } else {
      row.append(inlineTrash('mcp-remove', `Remove ${cfg.name}`, () => { mcpConfirm = cfg.id; renderMcp() }))
    }
    box.appendChild(row)
    if (mcpEditOpen === cfg.id) box.appendChild(buildMcpEditPanel(cfg, status))
    if (mcpToolsOpen === cfg.id) box.appendChild(buildMcpToolsPanel(cfg, status))
  }
}

/** row 83: Test reads the server's state again (main starts an enabled
    server that is not running yet) and says what it found. */
async function testMcpServer(cfg: McpServerConfig): Promise<void> {
  mcpTestText.set(cfg.id, 'Testing...')
  renderMcp()
  await loadMcpStatus()
  const st = mcpStatus.find((x) => x.id === cfg.id)
  const n = st?.tools.length ?? 0
  mcpTestText.set(cfg.id, st?.connected
    ? `Test: connected · ${n} tool${n === 1 ? '' : 's'} listed`
    : `Test: not connected${st?.error ? ` · ${st.error}` : ''}`)
  renderMcp()
}

/** row 83: Edit - the command (or address), the trust, the stored env /
    headers (names only, write-only values) and the server's log. */
function buildMcpEditPanel(cfg: McpServerConfig, status: McpServerStatus | undefined): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'st-card st-grid'
  wrap.setAttribute('data-role', 'mcp-edit-panel')
  wrap.setAttribute('data-mcp-id', cfg.id)
  const cmdLab = document.createElement('label')
  cmdLab.className = 'st-label'
  cmdLab.textContent = cfg.transport === 'stdio' ? 'Command (runs on this computer)' : 'Address (http)'
  const cmdIn = document.createElement('input')
  cmdIn.className = 'st-input wide mono'
  cmdIn.setAttribute('data-role', 'mcp-edit-command')
  cmdIn.value = cfg.transport === 'stdio' ? `${cfg.command ?? ''} ${(cfg.args ?? []).join(' ')}`.trim() : (cfg.url ?? '')
  cmdLab.appendChild(cmdIn)
  const trust = document.createElement('label')
  trust.className = 'st-check'
  const trustBox = document.createElement('input')
  trustBox.type = 'checkbox'
  trustBox.checked = cfg.trusted === true
  trustBox.setAttribute('data-role', 'mcp-edit-trusted')
  trust.append(trustBox, document.createTextNode(' I trust this server (its read-only tools run without asking)'))
  const enabled = document.createElement('label')
  enabled.className = 'st-check'
  const enBox = document.createElement('input')
  enBox.type = 'checkbox'
  enBox.checked = cfg.enabled
  enBox.setAttribute('data-role', 'mcp-edit-enabled')
  enabled.append(enBox, document.createTextNode(' On (the agent can use its tools)'))
  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'st-btn primary'
  save.setAttribute('data-role', 'mcp-edit-save')
  save.textContent = 'Save'
  save.addEventListener('click', () => {
    const raw = cmdIn.value.trim()
    let patch: Partial<McpServerConfig>
    if (cfg.transport === 'stdio') {
      const parts = raw.split(/\s+/).filter(Boolean)
      if (parts.length === 0) { toastFn('A stdio server needs a command', '!'); return }
      patch = { command: parts[0], args: parts.slice(1) }
    } else {
      if (!/^https?:\/\/\S+$/i.test(raw)) { toastFn('An http server URL must start with http:// or https://', '!'); return }
      patch = { url: raw }
    }
    const servers = settings.mcpServers ?? []
    void persist({ ...settings, mcpServers: servers.map((c) => (c.id === cfg.id ? { ...c, ...patch, trusted: trustBox.checked, enabled: enBox.checked } : c)) }, `MCP server saved: ${cfg.name}`).then(async () => {
      await loadMcpStatus()
      renderMcp()
    })
  })
  const saveRow = document.createElement('div')
  saveRow.className = 'st-inline'
  saveRow.appendChild(save)
  const secLab = document.createElement('div')
  secLab.className = 'st-label'
  secLab.style.marginTop = '6px'
  secLab.textContent = cfg.transport === 'http' ? 'Headers (stored only on this computer)' : 'Environment (stored only on this computer)'
  const logDetails = document.createElement('details')
  logDetails.className = 'st-details'
  if (mcpLogOpen === cfg.id) logDetails.open = true
  logDetails.addEventListener('toggle', () => { mcpLogOpen = logDetails.open ? cfg.id : (mcpLogOpen === cfg.id ? null : mcpLogOpen) })
  const sum = document.createElement('summary')
  sum.setAttribute('data-role', 'mcp-log')
  sum.textContent = 'Log'
  logDetails.append(sum, buildMcpLogPanel(status))
  wrap.append(cmdLab, enabled, trust, saveRow, secLab, buildMcpSecretsPanel(cfg), logDetails)
  return wrap
}

/** The per-tool checkbox panel of one server: opt-in (checked = the agent may
    call the tool), the 16-tool total cap refuses the checkbox that would cross
    it (§6) with the cap message and saves nothing. */
function buildMcpToolsPanel(cfg: McpServerConfig, status: McpServerStatus | undefined): HTMLElement {
  const wrap = document.createElement('div')
  wrap.setAttribute('data-role', 'mcp-tools-panel')
  wrap.setAttribute('data-mcp-id', cfg.id)
  wrap.style.cssText = 'padding:2px 2px 6px 20px;'
  if (status && !status.connected) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.style.fontSize = '10.5px'
    hint.textContent = status.error ?? 'Not connected. The server starts when an agent run needs it.'
    wrap.appendChild(hint)
  }
  const tools = status?.tools ?? []
  if (tools.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.style.fontSize = '10.5px'
    hint.textContent = status?.connected ? 'The server lists no tools.' : 'No tools yet.'
    wrap.appendChild(hint)
    return wrap
  }
  for (const t of tools) {
    const row = document.createElement('div')
    row.className = 'set-row'
    row.style.marginTop = '2px'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = (cfg.enabledTools ?? []).includes(t.name)
    cb.setAttribute('data-role', 'mcp-tool-check')
    cb.setAttribute('data-tool', t.name)
    cb.setAttribute('aria-label', `Enable MCP tool ${t.name} of server ${cfg.name}`)
    cb.addEventListener('change', () => {
      void toggleMcpTool(cfg.id, t.name, cb.checked)
    })
    const name = document.createElement('span')
    name.style.cssText = 'font-size:11px;color:var(--text-2);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
    name.textContent = t.name
    name.title = t.description
    row.append(cb, name)
    if (t.readOnlyHint) {
      const ro = document.createElement('span')
      ro.className = 'm-badge'
      ro.textContent = 'read-only'
      ro.title = 'The server marks this tool read-only; a trusted server skips its confirmation'
      row.append(ro)
    }
    wrap.appendChild(row)
  }
  return wrap
}

/** Row 59 part 1: the env (stdio) / headers (http) panel of one server.
    Each stored name shows 'set' with Replace / Remove; a new name or a
    replaced value is sent once (write-only) and main merges it; Remove sends
    the name in clearEnv / clearHeaders. No value is ever shown or kept. */
function buildMcpSecretsPanel(cfg: McpServerConfig): HTMLElement {
  const isHttp = cfg.transport === 'http'
  const what = isHttp ? 'header' : 'env variable'
  const wrap = document.createElement('div')
  wrap.setAttribute('data-role', 'mcp-secrets-panel')
  wrap.setAttribute('data-mcp-id', cfg.id)
  wrap.style.cssText = 'padding:2px 2px 6px 20px;'
  const names = (isHttp ? cfg.headersSet : cfg.envSet) ?? []
  if (names.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.style.fontSize = '10.5px'
    hint.textContent = isHttp ? 'No headers set.' : 'No env variables set.'
    wrap.appendChild(hint)
  }
  const send = (patch: Partial<McpServerConfig>, message: string): void => {
    const servers = settings.mcpServers ?? []
    void persist({ ...settings, mcpServers: servers.map((c) => (c.id === cfg.id ? { ...c, ...patch } : c)) }, message).then(() => {
      mcpSecretReplacing = null
      renderMcp()
    })
  }
  const valueInput = (label: string): HTMLInputElement => {
    const input = document.createElement('input')
    input.className = 'set-input'
    input.type = 'password'
    input.autocomplete = 'off'
    input.placeholder = 'New value'
    input.setAttribute('aria-label', label)
    input.style.cssText = 'flex:1;min-width:0;'
    return input
  }
  for (const { name } of names) {
    const row = document.createElement('div')
    row.className = 'set-row'
    row.style.marginTop = '2px'
    row.setAttribute('data-role', 'mcp-secret-row')
    row.setAttribute('data-name', name)
    const label = document.createElement('span')
    label.className = 'mono'
    label.style.cssText = 'font-size:11px;color:var(--text-2);flex:none;max-width:140px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
    label.textContent = name
    label.title = name
    row.appendChild(label)
    if (mcpSecretReplacing === `${cfg.id}\n${name}`) {
      const input = valueInput(`New value of ${what} ${name}`)
      input.setAttribute('data-role', 'mcp-secret-value')
      const save = document.createElement('button')
      save.className = 'act'
      save.setAttribute('data-role', 'mcp-secret-save')
      save.textContent = 'Save'
      save.addEventListener('click', () => {
        const value = input.value
        input.value = ''
        send(isHttp ? { headers: { [name]: value } } : { env: { [name]: value } }, `MCP ${what} replaced: ${cfg.name}/${name}`)
      })
      const cancel = document.createElement('button')
      cancel.className = 'act'
      cancel.setAttribute('data-role', 'mcp-secret-cancel')
      cancel.textContent = 'Cancel'
      cancel.addEventListener('click', () => {
        mcpSecretReplacing = null
        renderMcp()
      })
      row.append(input, save, cancel)
      queueMicrotask(() => input.focus())
    } else {
      const state = document.createElement('span')
      state.setAttribute('data-role', 'mcp-secret-state')
      state.style.cssText = 'font-size:11px;color:var(--text-3);flex:1;'
      state.textContent = 'set'
      const replace = document.createElement('button')
      replace.className = 'act'
      replace.setAttribute('data-role', 'mcp-secret-replace')
      replace.textContent = 'Replace'
      replace.addEventListener('click', () => {
        mcpSecretReplacing = `${cfg.id}\n${name}`
        renderMcp()
      })
      const remove = document.createElement('button')
      remove.className = 'act'
      remove.setAttribute('data-role', 'mcp-secret-remove')
      remove.textContent = 'Remove'
      remove.addEventListener('click', () => {
        send(isHttp ? { clearHeaders: [name] } : { clearEnv: [name] }, `MCP ${what} removed: ${cfg.name}/${name}`)
      })
      row.append(state, replace, remove)
    }
    wrap.appendChild(row)
  }
  // a new name: KEY + value, sent once
  const add = document.createElement('div')
  add.className = 'set-row'
  add.style.marginTop = '4px'
  const keyInput = document.createElement('input')
  keyInput.className = 'set-input'
  keyInput.placeholder = isHttp ? 'Header name' : 'KEY'
  keyInput.setAttribute('aria-label', isHttp ? 'New header name' : 'New env variable name')
  keyInput.setAttribute('data-role', 'mcp-secret-new-name')
  keyInput.style.cssText = 'flex:1;min-width:0;'
  const newValue = valueInput(isHttp ? 'New header value' : 'New env variable value')
  newValue.placeholder = 'value'
  newValue.setAttribute('data-role', 'mcp-secret-new-value')
  const addBtn = document.createElement('button')
  addBtn.className = 'act'
  addBtn.setAttribute('data-role', 'mcp-secret-add')
  addBtn.textContent = 'Add'
  addBtn.addEventListener('click', () => {
    const key = keyInput.value.trim()
    const value = newValue.value
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
      toastFn(`Invalid ${isHttp ? 'header name' : 'env key'}: use A-Z, a-z, 0-9, _ and -`, '!')
      return
    }
    newValue.value = ''
    keyInput.value = ''
    send(isHttp ? { headers: { [key]: value } } : { env: { [key]: value } }, `MCP ${what} set: ${cfg.name}/${key}`)
  })
  add.append(keyInput, newValue, addBtn)
  wrap.appendChild(add)
  return wrap
}

function buildMcpLogPanel(status: McpServerStatus | undefined): HTMLElement {
  const wrap = document.createElement('div')
  wrap.setAttribute('data-role', 'mcp-log-panel')
  wrap.style.cssText = 'padding:2px 2px 6px 20px;'
  const pre = document.createElement('div')
  pre.style.cssText = 'font-family:var(--mono);font-size:10px;color:var(--text-3);white-space:pre-wrap;max-height:120px;overflow:auto;'
  const lines = status?.log ?? []
  pre.textContent = lines.length === 0 ? '(no log lines)' : lines.join('\n')
  wrap.appendChild(pre)
  return wrap
}

/** One per-tool toggle through the existing persist path; the 17th checkbox
    is refused with the cap message and the checkbox goes back (§6). */
async function toggleMcpTool(serverId: string, toolName: string, enable: boolean): Promise<void> {
  const servers = settings.mcpServers ?? []
  const cfg = servers.find((c) => c.id === serverId)
  if (!cfg) return
  const current = cfg.enabledTools ?? []
  if (enable) {
    if (current.includes(toolName)) return
    if (mcpEnabledToolCount() >= MCP_TOOLS_CAP) {
      toastFn(`Tool limit reached: at most ${MCP_TOOLS_CAP} MCP tools can be enabled. Uncheck one first.`, '!')
      // the checkbox goes back to the value in effect
      await loadMcpStatus()
      renderMcp()
      return
    }
  } else if (!current.includes(toolName)) {
    return
  }
  const next = enable ? [...current, toolName] : current.filter((t) => t !== toolName)
  await persist(
    { ...settings, mcpServers: servers.map((c) => (c.id === serverId ? { ...c, enabledTools: next } : c)) },
    enable ? `MCP tool enabled: ${cfg.name}/${toolName}` : `MCP tool disabled: ${cfg.name}/${toolName}`,
  )
  renderMcp()
}

/** KEY=value lines (the add form's env / headers box) -> Record; a line
    without '=' is a typo and stops the add with a toast. */
function parseEnvLines(text: string): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  const env: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const idx = line.indexOf('=')
    if (idx <= 0) return { ok: false, error: `Invalid env line: "${line.slice(0, 40)}" (use KEY=value)` }
    const key = line.slice(0, idx).trim()
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) return { ok: false, error: `Invalid env key: "${key.slice(0, 40)}"` }
    env[key] = line.slice(idx + 1).trim()
  }
  return { ok: true, env }
}

async function addMcpServer(): Promise<void> {
  const nameInput = $<HTMLInputElement>('#setMcpName')
  const commandInput = $<HTMLInputElement>('#setMcpCommand')
  const envInput = $<HTMLTextAreaElement>('#setMcpEnv')
  const trustedInput = $<HTMLInputElement>('#setMcpTrusted')
  const servers = settings.mcpServers ?? []
  const name = nameInput.value.trim()
  if (!/^[a-z0-9-]{1,32}$/.test(name)) {
    toastFn('Server name must be 1-32 chars: a-z, 0-9 and hyphens', '!')
    return
  }
  if (servers.some((c) => c.name === name)) {
    toastFn('That server name is already in the list', '!')
    return
  }
  if (servers.length >= MCP_SERVERS_CAP) {
    toastFn(`Server limit reached: at most ${MCP_SERVERS_CAP} MCP servers`, '!')
    return
  }
  // row 83: one field - an http(s) address is an http server, anything else
  // a command line (the program, then its arguments)
  const typed = commandInput.value.trim()
  const transport = /^https?:\/\//i.test(typed) ? 'http' : 'stdio'
  const words = typed.split(/\s+/).filter(Boolean)
  const command = transport === 'http' ? typed : (words[0] ?? '')
  if (transport === 'stdio') {
    if (!command) {
      toastFn('A stdio server needs a command', '!')
      return
    }
  } else if (!/^https?:\/\/\S+$/i.test(command)) {
    toastFn('An http server URL must start with http:// or https://', '!')
    return
  }
  const parsedEnv = parseEnvLines(envInput.value)
  if (!parsedEnv.ok) {
    toastFn(parsedEnv.error, '!')
    return
  }
  const args = transport === 'stdio' ? words.slice(1) : []
  const cfg: McpServerConfig = {
    // 'mcp-' + random, never from the name (the name is editable)
    id: `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    transport,
    ...(transport === 'stdio' ? { command, args, env: parsedEnv.env } : { url: command, headers: parsedEnv.env }),
    enabled: true,
    trusted: trustedInput.checked,
    enabledTools: [],
  }
  await persist({ ...settings, mcpServers: [...servers, cfg] }, `MCP server added: ${name}`)
  nameInput.value = ''
  commandInput.value = ''
  envInput.value = ''
  trustedInput.checked = false
  await loadMcpStatus()
  renderMcp()
}

/* ---------------- row 15: the per-model controls (model controls design sec. 5) ---------------- */
/* One .ep-row per model of the last probe: main.ts passes the probe state
   through the getEngine hook of initSettingsView (no new IPC channel). Edit
   expands the config editor under the row: the three token fields, the default
   thinking select, the seven sampling inputs, the four preset chips and Reset.
   Every change goes through the existing persist -> settings:set ->
   normalizeSettings path. Row 15 decision (checked before launch): an invalid
   number is never saved and never clamped - the input goes back to the value
   in effect and a '!' toast names the field; no style is added, main has no
   invalid styling of .set-input. The numeric inputs are type text (not number)
   so the non-numeric case stays observable: a number input would sanitize
   'abc' to '' and the decided 'invalid number' path could never fire. */

let getEngine: () => { providers: ProviderInfo[]; models: ModelMeta[] } = () => ({ providers: [], models: [] })
/** the model whose editor is expanded right now (null: none); UI state only */
let expandedModelKey: string | null = null
/** row 46 part 2: the 'Advanced' disclosure of the sampling fields is open */
let mcAdvancedOpen = false
/** row 46 part 2: the short 'Saved' mark in the editor header (1.5 s) */
let savedMarkKey: string | null = null
let savedMarkUntil = 0
/** every editor change goes through this chain: two quick edits cannot read the
    same stale settings snapshot and silently lose one of them */
let modelPersistChain: Promise<unknown> = Promise.resolve()
/** a queued editor change that found nothing to change: no save, no toast */
const MC_UNCHANGED = Symbol('unchanged')

/** Hides the 'Saved' mark shortly after it was shown; the re-render that
    follows a save draws it from the state above, this only takes it away. */
function scheduleSavedMarkHide(key: string): void {
  window.setTimeout(() => {
    if (savedMarkKey !== key) return
    savedMarkKey = null
    const el = document.querySelector<HTMLElement>('[data-role="mc-saved"]')
    if (el && el.closest('[data-model-key]')?.getAttribute('data-model-key') === key) el.style.display = 'none'
  }, 1600)
}

type McTopField = 'contextWindow' | 'maxOutputTokens' | 'agentTurnTokens'

interface McFieldSpec {
  field: McTopField | keyof SamplingParams
  label: string
  /** true: the field lives under cfg.sampling; false: a direct cfg field */
  sampling: boolean
  /** the section 1.1 validity rule, the very rules sanitizeSampling uses */
  valid: (value: unknown) => boolean
  /** the range hint of the '!' toast */
  hint: string
}

// row 46 part 2: the 'Output' group of the editor. Review-1 F2 (answer to
// QUESTIONS.md 1): the row 15 context-window override stays in the editor -
// "the seven fields" of the row name the Sampling group only, and dropping
// the field would leave no way to correct a wrong or missing probed context
// length (the compaction budget reads it).
const MC_OUTPUT_FIELDS: McFieldSpec[] = [
  { field: 'contextWindow', label: 'context window', sampling: false, valid: isValidContextWindow, hint: '512 to 1048576' },
  { field: 'maxOutputTokens', label: 'max answer tokens', sampling: false, valid: (v) => inIntRange(v, 64, 131072), hint: '64 to 131072' },
  { field: 'agentTurnTokens', label: 'agent turn tokens', sampling: false, valid: (v) => inIntRange(v, 512, 65536), hint: '512 to 65536' },
]

const MC_SAMPLING_FIELDS: McFieldSpec[] = [
  { field: 'temperature', label: 'temperature', sampling: true, valid: (v) => inNumberRange(v, 0, 2), hint: '0 to 2' },
  { field: 'topP', label: 'top_p', sampling: true, valid: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1, hint: 'above 0 up to 1' },
  { field: 'topK', label: 'top_k', sampling: true, valid: (v) => inIntRange(v, 0, 1000), hint: 'integer 0 to 1000' },
  { field: 'minP', label: 'min_p', sampling: true, valid: (v) => inNumberRange(v, 0, 1), hint: '0 to 1' },
  { field: 'repeatPenalty', label: 'repeat penalty', sampling: true, valid: (v) => inNumberRange(v, 0.5, 2), hint: '0.5 to 2' },
  { field: 'presencePenalty', label: 'presence penalty', sampling: true, valid: (v) => inNumberRange(v, -2, 2), hint: '-2 to 2' },
  { field: 'seed', label: 'seed', sampling: true, valid: (v) => inIntRange(v, 0, 2147483647), hint: 'integer 0 to 2147483647' },
]

function mcFindConfig(key: string): ModelConfig | undefined {
  return (settings.modelConfigs ?? []).find((c) => c.key === key)
}

/** The model name of a config key (modelKey splits on the first '::'). */
function mcModelName(key: string): string {
  const idx = key.indexOf('::')
  return idx >= 0 ? key.slice(idx + 2) : key
}

function mcGet(cfg: ModelConfig | undefined, spec: McFieldSpec): number | undefined {
  if (!cfg) return undefined
  return spec.sampling ? cfg.sampling?.[spec.field as keyof SamplingParams] : cfg[spec.field as McTopField]
}

/** True when only the key is left: an all-cleared config is no config (the
    plan's Reset), it is never kept as a {key}-only ghost entry. */
function mcIsEmpty(cfg: ModelConfig): boolean {
  return Object.keys(cfg).length === 1
}

/** The config after setting (or clearing, value undefined) one field; null
    when nothing but the key would be left. */
function mcApply(cfg: ModelConfig, spec: McFieldSpec, value: number | undefined): ModelConfig | null {
  const next: ModelConfig = { ...cfg }
  if (spec.sampling) {
    const sampling: SamplingParams = { ...(cfg.sampling ?? {}) }
    if (value === undefined) delete sampling[spec.field as keyof SamplingParams]
    else sampling[spec.field as keyof SamplingParams] = value
    if (Object.keys(sampling).length > 0) next.sampling = sampling
    else delete next.sampling
  } else if (value === undefined) {
    delete next[spec.field as McTopField]
  } else {
    next[spec.field as McTopField] = value
  }
  return mcIsEmpty(next) ? null : next
}

/** Queues one editor change through the existing persist path. `build` gets
    the current config (or {key} when none exists) and returns the next config
    or null to remove it. The chain keeps two quick edits from reading the same
    stale snapshot; after each save the block re-renders, so the inputs show
    the normalized values main returned. */
function queueModelChange(key: string, build: (base: ModelConfig) => ModelConfig | null | typeof MC_UNCHANGED, message: string): void {
  modelPersistChain = modelPersistChain.then(async () => {
    const list = settings.modelConfigs ?? []
    const existing = mcFindConfig(key)
    if (!existing) {
      const created = build({ key })
      // nothing to remove and no config to create: the change saved nothing
      if (created === null || created === MC_UNCHANGED) return
      await persist({ ...settings, modelConfigs: [...list, created] }, message)
    } else {
      const next = build(existing)
      if (next === MC_UNCHANGED) return
      const nextList = next === null
        ? list.filter((c) => c.key !== key)
        : list.map((c) => (c.key === key ? next : c))
      await persist({ ...settings, modelConfigs: nextList }, message)
    }
    // row 46 part 2: the short 'Saved' mark in the editor header after a save
    savedMarkKey = key
    savedMarkUntil = Date.now() + 1500
    renderConnections()
    scheduleSavedMarkHide(key)
  })
}

function commitModelField(key: string, spec: McFieldSpec, input: HTMLInputElement): void {
  const raw = input.value.trim()
  // package 66: the "unchanged" test runs INSIDE the queue, against the config
  // the earlier queued saves left. Decided here, it read the renderer's copy
  // from before a still-pending save, so clearing a field right after setting
  // it (while settings:set waits on the disk write) compared '' with the old
  // 'not set', called it unchanged and dropped the clear.
  if (raw === '') {
    // empty means "do not send the field" (plan sec. 5); nothing to remove
    queueModelChange(key, (base) => (mcGet(base, spec) === undefined ? MC_UNCHANGED : mcApply(base, spec, undefined)), 'Model settings saved')
    return
  }
  const n = Number(raw)
  if (!spec.valid(n)) {
    // row 15 decision: never clamp, never save; the input goes back to the
    // value in effect and the '!' toast names the field (and its range)
    toastFn(`Invalid ${spec.label} (use ${spec.hint})`, '!')
    const current = mcGet(mcFindConfig(key), spec)
    input.value = current === undefined ? '' : String(current)
    return
  }
  // unchanged: no save, no toast
  queueModelChange(key, (base) => (mcGet(base, spec) === n ? MC_UNCHANGED : mcApply(base, spec, n)), 'Model settings saved')
}

function commitModelReasoning(key: string, sel: { value: string }): void {
  const value = sel.value === '' ? undefined : (sel.value as ReasoningLevel)
  queueModelChange(key, (base) => {
    const next: ModelConfig = { ...base }
    if (value === undefined) delete next.reasoning
    else next.reasoning = value
    return mcIsEmpty(next) ? null : next
  }, 'Model settings saved')
}

/** The chip replaces the model's WHOLE sampling (row 15 decision) and saves at
    once; 'Server default' carries {} and clears all seven fields. */
function applySamplingPreset(key: string, preset: SamplingPreset): void {
  queueModelChange(key, (base) => {
    const next: ModelConfig = { ...base }
    const params: SamplingParams = { ...preset.params }
    if (Object.keys(params).length > 0) next.sampling = params
    else delete next.sampling
    return mcIsEmpty(next) ? null : next
  }, `Sampling set to ${preset.label}`)
}

function resetModelConfig(key: string): void {
  queueModelChange(key, () => null, `Config removed: ${mcModelName(key)}`)
}

/** The endpoint label of a provider id (the badges and the editor header). */
function mcProviderLabel(pid: string): string {
  return getEngine().providers.find((p) => p.id === pid)?.label ?? pid
}

/** row 46 part 1: one model row inside a connection card's models panel; the
    editor expands under the row whose Edit was clicked. The row 15 cap check
    and the data-model-key / data-role="model-edit" contract stay. */
function buildModelRow(m: ModelMeta, provider: ProviderInfo, key: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'ep-row'
  row.setAttribute('data-model-key', key)
  const name = document.createElement('span')
  name.className = 'ep-name'
  name.textContent = m.name
  name.title = m.displayName && m.displayName !== m.name ? `${m.name} - ${m.displayName}` : m.name
  // row 51 part 5: the price per 1M tokens on each OpenRouter row
  if (m.pricing) {
    const price = document.createElement('span')
    price.className = 'm-badge'
    price.setAttribute('data-role', 'model-price')
    price.title = 'USD per 1M tokens (prompt / completion)'
    price.textContent = `$${m.pricing.prompt.toFixed(2)} / $${m.pricing.completion.toFixed(2)} per 1M`
    row.append(name, price)
  } else {
    row.appendChild(name)
  }
  // row 56 part 8: the effective context window ('32k context (auto)' /
  // '64k context (set)'): what an Ollama request sends as num_ctx and what
  // the loop budgets with
  const eff = effectiveModelContext(provider.kind === 'ollama', mcFindConfig(key)?.contextWindow, m.contextLength, m.contextMax)
  const ctxBadges: HTMLElement[] = []
  if (eff) {
    const ctx = document.createElement('span')
    ctx.className = 'm-badge'
    ctx.setAttribute('data-role', 'model-context')
    ctx.textContent = `${ctxK(eff.tokens)} context (${eff.source})`
    ctxBadges.push(ctx)
  }
  const badge = document.createElement('span')
  badge.className = 'm-badge'
  badge.textContent = provider.label
  const edit = document.createElement('button')
  edit.className = 'act'
  edit.setAttribute('data-role', 'model-edit')
  edit.setAttribute('aria-expanded', expandedModelKey === key ? 'true' : 'false')
  edit.textContent = 'Edit'
  edit.addEventListener('click', () => {
    if (expandedModelKey === key) {
      expandedModelKey = null
      mcAdvancedOpen = false
      renderConnections()
      return
    }
    // plan sec. 7: at the 50-config cap, Edit on a model without a config
    // shows the toast and saves nothing (an existing config still edits)
    if (!mcFindConfig(key) && (settings.modelConfigs ?? []).length >= MAX_MODEL_CONFIGS) {
      toastFn('Too many model configurations; reset one first', '!')
      return
    }
    expandedModelKey = key
    renderConnections()
  })
  row.append(name, badge, ...ctxBadges, edit)
  return row
}

/** configs of models the last probe did not list (plan sec. 5/7): the config
    survives the model's absence; the row here carries Reset only */
function renderModelAbsentBox(): void {
  const absentBox = $('#settingsModelsAbsent')
  const absentLab = $('#settingsModelsAbsentLab')
  absentBox.innerHTML = ''
  const { models } = getEngine()
  const probed = new Set(models.map((m) => modelKey(m.providerId, m.name)))
  const orphans = (settings.modelConfigs ?? []).filter((c) => !probed.has(c.key))
  absentLab.style.display = orphans.length === 0 ? 'none' : ''
  for (const c of orphans) {
    const row = document.createElement('div')
    row.className = 'ep-row'
    row.setAttribute('data-model-key', c.key)
    const name = document.createElement('span')
    name.className = 'ep-name'
    name.textContent = mcModelName(c.key)
    name.title = c.key
    const idx = c.key.indexOf('::')
    const badge = document.createElement('span')
    badge.className = 'm-badge'
    badge.textContent = mcProviderLabel(idx >= 0 ? c.key.slice(0, idx) : c.key)
    const reset = document.createElement('button')
    reset.className = 'act'
    reset.setAttribute('data-role', 'model-reset')
    reset.textContent = 'Reset'
    reset.addEventListener('click', () => resetModelConfig(c.key))
    row.append(name, badge, reset)
    absentBox.appendChild(row)
  }
}

/** Deep equality of two sampling objects: the preset chips highlight by it
    (the active preset, or 'Custom' when the values match none). */
function samplingEquals(a: SamplingParams | undefined, b: SamplingParams): boolean {
  const aa = a ?? {}
  const ka = Object.keys(aa)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return kb.every((k) => aa[k as keyof SamplingParams] === b[k as keyof SamplingParams])
}

/** row 46 part 2: the per-model editor. Header: the model name + the endpoint
    badge (+ the short 'Saved' mark). 'Output' group: max answer tokens, agent
    turn tokens, default thinking. 'Sampling' group: the preset chips FIRST
    (the active one highlighted, 'Custom' when the values match no preset),
    the seven fields under the 'Advanced' disclosure. One placeholder wording
    everywhere: 'server default'. */
function buildModelEditor(m: ModelMeta, key: string): HTMLElement {
  const cfg = mcFindConfig(key)
  const wrap = document.createElement('div')
  wrap.setAttribute('data-role', 'model-editor')
  wrap.setAttribute('data-model-key', key)

  const labelSpan = (text: string): HTMLElement => {
    const lab = document.createElement('span')
    lab.style.cssText = 'font-size:10px;color:var(--text-3);width:112px;flex:none;'
    lab.textContent = text
    return lab
  }

  // header: the model name + the endpoint it belongs to
  const head = document.createElement('div')
  head.className = 'ep-row'
  head.setAttribute('data-role', 'mc-head')
  const headName = document.createElement('span')
  headName.className = 'ep-name'
  headName.textContent = m.name
  headName.title = m.name
  const headEp = document.createElement('span')
  headEp.className = 'm-badge'
  headEp.textContent = mcProviderLabel(m.providerId)
  headEp.title = mcProviderLabel(m.providerId)
  const saved = document.createElement('span')
  saved.setAttribute('data-role', 'mc-saved')
  saved.style.cssText = 'font-size:10px;color:var(--text-3);margin-left:auto;flex:none;'
  saved.textContent = 'Saved'
  saved.style.display = savedMarkKey === key && Date.now() < savedMarkUntil ? '' : 'none'
  head.append(headName, headEp, saved)
  wrap.appendChild(head)

  const groupLabel = (text: string): HTMLElement => {
    const g = document.createElement('div')
    g.style.cssText = 'font-size:10px;color:var(--text-3);margin-top:4px;'
    g.textContent = text
    return g
  }

  const numRow = (spec: McFieldSpec, placeholder: string): HTMLElement => {
    const row = document.createElement('div')
    row.className = 'set-row'
    row.append(labelSpan(spec.label))
    const input = document.createElement('input')
    // type text, not number: see the section comment for the row 15 decision
    input.type = 'text'
    input.inputMode = 'decimal'
    input.className = 'set-input'
    input.setAttribute('data-field', spec.field)
    input.setAttribute('aria-label', `${spec.label} for ${m.name}`)
    input.placeholder = placeholder
    const v = mcGet(cfg, spec)
    if (v !== undefined) input.value = String(v)
    const rendered = input.value
    input.addEventListener('change', () => commitModelField(key, spec, input))
    // row 46 part 2: tabbing out commits too. change already fired when the
    // value differed, and commitModelField skips the unchanged case, so the
    // two never double-save.
    // Package 68: a blur commits only a value the user edited in THIS input.
    // The re-render after each queued save replaces the focused input, and
    // Chromium fires blur on it as it is removed: the value there is the one
    // that re-render wrote (an intermediate saved state, e.g. 32768 between
    // 'set 32768' and 'clear'), and committing it re-saved the old value
    // after the later queued changes, then looped (every save re-rendered,
    // every re-render blurred and saved again).
    input.addEventListener('blur', () => {
      if (input.value === rendered) return
      commitModelField(key, spec, input)
    })
    row.appendChild(input)
    return row
  }

  // 'Output' group: max answer tokens, agent turn tokens, default thinking
  wrap.appendChild(groupLabel('Output'))
  for (const spec of MC_OUTPUT_FIELDS) wrap.appendChild(numRow(spec, 'server default'))

  // default thinking: Auto sends no reasoning field at all
  const thinkRow = document.createElement('div')
  thinkRow.className = 'set-row'
  thinkRow.append(labelSpan('default thinking'))
  // row 34 (B): the custom dropdown replaces the native select; the root keeps
  // data-field="reasoning" (the tests and the commit read it)
  const thinkDD = createDropdown({
    ariaLabel: `Default thinking for ${m.name}`,
    options: [['', 'Auto'], ...REASONING_LEVELS.map((l) => [l, l.charAt(0).toUpperCase() + l.slice(1)] as [string, string])].map(([value, label]) => ({ value, label })),
    value: cfg?.reasoning ?? '',
  })
  thinkDD.setAttribute('data-field', 'reasoning')
  thinkDD.addEventListener('change', () => commitModelReasoning(key, thinkDD))
  thinkRow.appendChild(thinkDD)
  wrap.appendChild(thinkRow)

  // 'Sampling' group: the preset chips FIRST, the active one highlighted.
  // Row 51 part 3: sampling is never sent to Claude (version 2026-10-21
  // answers 400 to temperature/top_p/top_k on every model), so the controls
  // of an Anthropic preset model show the row's note instead
  const anthropicModel = settings.endpoints.some((e) => e.id === m.providerId && e.preset === 'anthropic')
  wrap.appendChild(groupLabel('Sampling'))
  if (anthropicModel) {
    const note = document.createElement('div')
    note.className = 'set-row'
    note.setAttribute('data-role', 'mc-sampling-note')
    note.style.cssText = 'font-size:10px;color:var(--text-3);'
    note.textContent = ANTHROPIC_SAMPLING_NOTE
    wrap.appendChild(note)
  } else {
    const chipRow = document.createElement('div')
    chipRow.className = 'set-row'
    const activePreset = SAMPLING_PRESETS.find((p) => samplingEquals(cfg?.sampling, p.params))
    const customActive = cfg?.sampling !== undefined && Object.keys(cfg.sampling ?? {}).length > 0 && activePreset === undefined
    for (const preset of SAMPLING_PRESETS) {
      const chip = document.createElement('button')
      chip.className = 'act' + (activePreset === preset ? ' primary' : '')
      chip.setAttribute('data-preset', preset.id)
      chip.setAttribute('aria-pressed', activePreset === preset ? 'true' : 'false')
      chip.textContent = preset.label
      chip.addEventListener('click', () => applySamplingPreset(key, preset))
      chipRow.appendChild(chip)
    }
    const customChip = document.createElement('button')
    customChip.className = 'act' + (customActive ? ' primary' : '')
    customChip.setAttribute('data-preset', 'custom')
    customChip.setAttribute('aria-pressed', customActive ? 'true' : 'false')
    customChip.textContent = 'Custom'
    customChip.title = 'The sampling values match no preset'
    chipRow.appendChild(customChip)
    wrap.appendChild(chipRow)

    // the seven sampling fields live under the 'Advanced' disclosure
    const advRow = document.createElement('div')
    advRow.className = 'set-row'
    const advBtn = document.createElement('button')
    advBtn.className = 'act'
    advBtn.setAttribute('data-role', 'mc-advanced')
    advBtn.setAttribute('aria-expanded', mcAdvancedOpen ? 'true' : 'false')
    advBtn.textContent = 'Advanced'
    advBtn.addEventListener('click', () => {
      mcAdvancedOpen = !mcAdvancedOpen
      renderConnections()
    })
    advRow.appendChild(advBtn)
    wrap.appendChild(advRow)
    if (mcAdvancedOpen) {
      for (const spec of MC_SAMPLING_FIELDS) wrap.appendChild(numRow(spec, 'server default'))
    }
  }

  // Reset: only meaningful while the model actually has a config
  if (cfg) {
    const resetRow = document.createElement('div')
    resetRow.className = 'set-row'
    const reset = document.createElement('button')
    reset.className = 'act'
    reset.setAttribute('data-role', 'model-reset')
    reset.textContent = 'Reset to server defaults'
    reset.addEventListener('click', () => resetModelConfig(key))
    resetRow.appendChild(reset)
    wrap.appendChild(resetRow)
  }
  return wrap
}

/* ---------------- row 49 part 6b/6c: the agent presets + Advanced ----------------
   The presets on top of the Agent section. The mapping is on the existing
   settings, in the row's own words: Recommended = confirmDestructive on,
   maxStepsCode 40, fetchUrls on; Careful = on, 20, off; Fast = off (new
   sessions default to Auto-accept edits), 60, on (decis de Claude, de
   confirmat - QUESTIONS.md). The active one is highlighted; 'Custom' when the
   three fields match no preset. The technical fields (reserve, divisor) live
   under the 'Advanced' disclosure, collapsed by default (6c). */

const AGENT_PRESETS = [
  { btnId: 'Recommended', label: 'Recommended', permMode: 'ask', maxStepsCode: 40, fetchUrls: true },
  { btnId: 'Careful', label: 'Careful', permMode: 'ask', maxStepsCode: 20, fetchUrls: false },
  { btnId: 'Fast', label: 'Fast and autonomous', permMode: 'auto-accept', maxStepsCode: 60, fetchUrls: true },
] as const


function activeAgentPreset(): (typeof AGENT_PRESETS)[number] | null {
  return AGENT_PRESETS.find((p) =>
    p.permMode === settings.permMode &&
    p.maxStepsCode === settings.maxStepsCode &&
    p.fetchUrls === settings.fetchUrls,
  ) ?? null
}

/** Row 58 part 2: the Settings > Agent permission choice follows the global
    value; Bypass active shows in the warning colour (the pill's --warn). */
function renderPermModeChoice(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#setPermModeRow button[data-perm]')) {
    const on = btn.dataset.perm === settings.permMode
    const bypass = btn.dataset.perm === 'bypass'
    // row 83: the mockup's segmented choice; Bypass on shows in amber
    btn.classList.toggle('on', on)
    btn.classList.toggle('warn', on && bypass)
    btn.classList.toggle('primary', on && !bypass)
    btn.setAttribute('aria-checked', on ? 'true' : 'false')
  }
}

function renderAgentPresets(): void {
  const active = activeAgentPreset()
  for (const p of AGENT_PRESETS) {
    const btn = document.getElementById(`presetAgent${p.btnId}`)
    if (!btn) continue
    const on = active?.btnId === p.btnId
    btn.classList.toggle('on', on)
    btn.classList.toggle('primary', on)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
  // the highlighted card says it; the state stays readable for assistive tech
  $<HTMLElement>('#agentPresetState').textContent = active ? active.label : 'Custom'
}

/* ---------------- actiuni ---------------- */

function readNumberInput(sel: string, min: number, max: number, fallback: number): number {
  const n = Number($<HTMLInputElement>(sel).value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function wireForm(): void {
  // row 49 part 5: '+ Add connection' opens the wizard modal
  $('#btnAddConnection').addEventListener('click', () => openConnWizard(null))

  const commitNumbers = (message = 'Settings saved'): void => {
    void persist(
      {
        ...settings,
        contextReserveTokens: readNumberInput('#setReserve', 0, 65536, settings.contextReserveTokens),
        speedDivisor: readNumberInput('#setDivisor', 1, 64, settings.speedDivisor),
        // row 49 part 6d: the single 'Max agent steps' field IS maxStepsCode
        // (the budget every run uses after row 48); maxSteps stays in the
        // Settings type unused
        maxStepsCode: readNumberInput('#setMaxStepsCode', 1, 100, settings.maxStepsCode),
      },
      message,
      // row 49 part 6: the saved values flow back into the fields and the
      // preset indicator (an edited step count makes it 'Custom')
    ).then(() => renderAll())
  }
  for (const sel of ['#setReserve', '#setDivisor', '#setMaxStepsCode']) {
    $<HTMLInputElement>(sel).addEventListener('change', () => commitNumbers())
  }

  // row 49 part 6b: picking a preset sets the three mapped fields and saves
  for (const p of AGENT_PRESETS) {
    const btn = document.getElementById(`presetAgent${p.btnId}`)
    btn?.addEventListener('click', () => {
      void persist(
        { ...settings, permMode: p.permMode, maxStepsCode: p.maxStepsCode, fetchUrls: p.fetchUrls },
        `Preset applied: ${p.label}`,
      ).then(() => renderAll())
    })
  }

  // row 49 part 6c / row 83: the 'Advanced' disclosure (a <details>)
  const advDetails = $<HTMLDetailsElement>('#agentAdvanced')
  advDetails.addEventListener('toggle', () => {
    $('#btnAgentAdvanced').setAttribute('aria-expanded', advDetails.open ? 'true' : 'false')
  })
  $('#btnAgentAdvanced').setAttribute('aria-expanded', 'false')

  // row 62 part 2 / row 83: '+ Add folder' shows the path field
  $('#btnShowAddProtected').addEventListener('click', () => {
    const row = $<HTMLElement>('#protectedAddRow')
    const show = row.style.display === 'none'
    row.style.display = show ? '' : 'none'
    $('#btnShowAddProtected').setAttribute('aria-expanded', show ? 'true' : 'false')
    if (show) $<HTMLInputElement>('#setProtectedPath').focus()
  })
  $<HTMLInputElement>('#setProtectedPath').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); $('#btnAddProtected').click() }
  })

  // row 83: Memory > Remember things automatically (main gates the extraction)
  $<HTMLInputElement>('#setMemoryAuto').addEventListener('change', () => {
    const onNow = $<HTMLInputElement>('#setMemoryAuto').checked
    void persist({ ...settings, memoryAuto: onNow }, onNow ? 'purr remembers lasting facts from longer chats' : 'purr no longer learns facts by itself')
  })
  // row 83 (row 84 backend): About > Open purr when you log in
  $<HTMLInputElement>('#setOpenAtLogin').addEventListener('change', () => {
    const onNow = $<HTMLInputElement>('#setOpenAtLogin').checked
    void persist({ ...settings, openAtLogin: onNow }, onNow ? 'purr opens when you log in' : 'purr no longer opens when you log in')
  })

  // row 58 part 2: the three-way permission choice (replaces the row 42
  // checkbox); saving it notifies the composer pill through onChange
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#setPermModeRow button[data-perm]')) {
    btn.addEventListener('click', () => {
      const v = btn.dataset.perm
      if (v !== 'ask' && v !== 'auto-accept' && v !== 'bypass') return
      if (v === settings.permMode) return
      void persist({ ...settings, permMode: v }, permModeToast(v)).then(() => {
        renderPermModeChoice()
        renderAgentPresets()
      })
    })
  }
  // the composer changed the mode: the open settings follow at once
  on('settings:changed', ({ settings: next }) => {
    settings = next
    renderPermModeChoice()
    renderAgentPresets()
  })

  // row 06 (decis (c)): the same pattern as the checkbox above; the toggle
  // persists through the existing settings:set IPC, no new channel
  $<HTMLInputElement>('#setFetchUrls').addEventListener('change', () => {
    void persist(
      { ...settings, fetchUrls: $<HTMLInputElement>('#setFetchUrls').checked },
      'Settings saved',
    ).then(() => renderAgentPresets())
  })

  // row 62 part 2: the Computer access switch; turning it on is the
  // main-side action that approves the home root (store.ts setSettings),
  // the renderer only ever sends the boolean
  $<HTMLInputElement>('#setComputerAccess').addEventListener('change', () => {
    void persist(
      { ...settings, computerAccess: $<HTMLInputElement>('#setComputerAccess').checked },
      'Settings saved',
    )
  })

  // row 62 part 2: the Protected folders add button; main normalizes on
  // save (absolute only, deduped, capped), and the renderer pre-checks with
  // the very same normalizer so a rejected path says so at once
  const protectedInput = $<HTMLInputElement>('#setProtectedPath')
  $<HTMLElement>('#btnAddProtected').addEventListener('click', () => {
    const typed = protectedInput.value.trim()
    if (!typed) return
    const normalized = normalizeProtectedFolders([typed])
    if (normalized.length === 0) {
      toastFn('Protected folder rejected: use an absolute path (posix /..., Windows X:\\... or a UNC share)', '!')
      return
    }
    const current = settings.protectedFolders ?? []
    if (current.includes(normalized[0])) {
      toastFn('Already in the protected folders list', '!')
      return
    }
    if (current.length >= PROTECTED_FOLDERS_CAP) {
      toastFn(`The protected folders list is full (${PROTECTED_FOLDERS_CAP} folders)`, '!')
      return
    }
    void persist({ ...settings, protectedFolders: [...current, normalized[0]] }, 'Protected folder added').then(() => {
      protectedInput.value = ''
      renderProtectedFolders()
    })
  })

  // row 11 (plan §5.2): the search endpoint input; empty means DuckDuckGo
  // HTML Lite. Main normalizes the value on save (http(s), max 300 chars,
  // else ''), so after the save resolves the input shows the stored value
  // (same pattern as the prompt box above)
  const searchInput = $<HTMLInputElement>('#setSearchEndpoint')
  searchInput.addEventListener('change', () => {
    const typed = searchInput.value.trim()
    if (typed === settings.searchEndpoint) return
    void persist({ ...settings, searchEndpoint: typed }, 'Settings saved').then(() => {
      if (searchInput.value.trim() === typed) searchInput.value = settings.searchEndpoint ?? ''
    })
  })

  // row 63: the GitHub token travels once, write-only (main merges it like
  // the Hugging Face token, row 59); an empty field saves nothing, Remove
  // sends clearGithubToken. The value is never shown back: the placeholder
  // follows the hasGithubToken flag of the next settings read
  $<HTMLButtonElement>('#setGithubTokenSave').addEventListener('click', () => {
    const input = $<HTMLInputElement>('#setGithubToken')
    const token = input.value.trim()
    if (!token) {
      toastFn('Enter a GitHub token first', '!')
      return
    }
    input.value = ''
    void persist({ ...settings, githubToken: token }, 'GitHub token saved')
  })
  $<HTMLButtonElement>('#setGithubTokenClear').addEventListener('click', () => {
    if (settings.hasGithubToken !== true) {
      toastFn('No GitHub token is stored', '!')
      return
    }
    void persist({ ...settings, clearGithubToken: true }, 'GitHub token removed')
  })

  // M5A (plan §1.1): prompt-ul de sistem editabil. Textarea-ul comite pe
  // change/blur prin persist-ul existent; chips-urile de preset il completeaza
  // si salveaza imediat. Dupa salvare afisam valoarea normalizata de main.
  const promptBox = $<HTMLTextAreaElement>('#setSystemPrompt')
  // change si blur vin amandoua la iesirea din camp: comitem o singura data,
  // si doar daca textul difera de cel salvat; dupa salvare rescriem campul cu
  // valoarea normalizata doar daca nu l-a schimbat intre timp un chip
  // (lastPrompt = ultimul text trimis, sincron: settings se actualizeaza abia
  // cand raspunde main-ul, iar blur vine imediat dupa change)
  let lastPrompt: string | null = null
  const commitPrompt = (): void => {
    const typed = promptBox.value.trim()
    if (typed === (lastPrompt ?? settings.systemPrompt)) return
    lastPrompt = typed
    void persist({ ...settings, systemPrompt: typed }, 'System prompt saved').then(() => {
      if (lastPrompt === typed) lastPrompt = null
      if (promptBox.value.trim() === typed) promptBox.value = settings.systemPrompt
    })
  }
  promptBox.addEventListener('change', commitPrompt)
  promptBox.addEventListener('blur', commitPrompt)
  for (const preset of PROMPT_PRESETS) {
    const chip = document.getElementById(`preset${preset.id.charAt(0).toUpperCase()}${preset.id.slice(1)}`)
    if (!chip) continue
    chip.addEventListener('click', () => {
      promptBox.value = preset.prompt
      lastPrompt = preset.prompt
      void persist({ ...settings, systemPrompt: preset.prompt }, `System prompt set to ${preset.label}`).then(() => {
        if (lastPrompt === preset.prompt) lastPrompt = null
      })
    })
  }

  // row 83: Restore defaults confirms inline (Reset all settings? Reset / Cancel)
  const askDefaults = (show: boolean): void => {
    $<HTMLElement>('#restoreDefaultsAsk').style.display = show ? '' : 'none'
    $<HTMLElement>('#btnSettingsDefaultsAsk').style.display = show ? 'none' : ''
  }
  $('#btnSettingsDefaultsAsk').addEventListener('click', () => askDefaults(true))
  $('#btnSettingsDefaultsCancel').addEventListener('click', () => askDefaults(false))
  $('#btnSettingsDefaults').addEventListener('click', () => {
    askDefaults(false)
    // renderAll dupa salvare: "Restore defaults" trebuie sa vada si campul de
    // prompt caut la default, nu doar setarile din spate
    void persist(structuredCloneSafe(DEFAULT_SETTINGS), 'Defaults restored').then(async () => {
      renderAll()
      await loadMcpStatus()
      renderMcp()
      aiRender()
    })
  })
}

/** Row 83: opens the settings on a section (and, for AI, a page). */
export function openSettingsAt(section: string): void {
  if (!isOpen()) setOpen(true)
  showSectionRef(section)
}

/**
 * The settings modal: the gear button opens it, the Close button (X), Esc
 * and a click outside close it.
 */
export function initSettingsView(opts: {
  onChange: (s: Settings) => void
  toast: Toast
  /** row 03: the current session's project (id + name) for the memory chips */
  currentProject?: () => { id: string; name: string } | null
  /** row 83: a project's name by id (the memory facts' scope pills) */
  projectName?: (id: string) => string | null
  /** row 15: the last probe's providers + models (connections, model editor) */
  getEngine?: () => { providers: ProviderInfo[]; models: ModelMeta[] }
  /** row 25: the current session's project rootFolder (project skills) */
  getProjectRoot?: () => string | null
  /** row 75: selects a model for a connection the wizard just saved */
  selectConnectionModel?: (providerId: string, explicit: string | null, auto: boolean) => Promise<void>
}): { openConnectionsAdd: () => void; onEngineUpdate: () => void } {
  notify = opts.onChange
  toastFn = opts.toast
  if (opts.currentProject) currentProject = opts.currentProject
  if (opts.projectName) projectName = opts.projectName
  if (opts.getEngine) getEngine = opts.getEngine
  if (opts.getProjectRoot) getProjectRoot = opts.getProjectRoot
  if (opts.selectConnectionModel) selectConnectionModel = opts.selectConnectionModel
  settings = structuredCloneSafe(DEFAULT_SETTINGS)

  button().addEventListener('click', (ev) => {
    ev.stopPropagation()
    setOpen(!isOpen())
  })
  $('#btnSettingsPopClose').addEventListener('click', () => setOpen(false))
  // Esc: the confirmation first, then the Add a provider page, then the modal
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return
    if ($('#confirmModal').classList.contains('open')) { closeConfirm(); return }
    if (!isOpen()) return
    if (wizardOpenNow()) { closeConnWizard(); return }
    setOpen(false)
  })
  // the section menu: the selected section shows on the right, scrolling on
  // its own; renderer UI state only, AI first
  const navItems = [...pop().querySelectorAll<HTMLElement>('.set-nav-item')]
  const showSection = (id: string): void => {
    for (const item of navItems) {
      const on = item.dataset.section === id
      item.classList.toggle('active', on)
      item.setAttribute('aria-selected', on ? 'true' : 'false')
    }
    for (const panel of [...pop().querySelectorAll<HTMLElement>('.set-section')]) {
      panel.style.display = panel.dataset.sectionPanel === id ? '' : 'none'
    }
    $('#settingsMain').scrollTo({ top: 0 })
  }
  showSectionRef = showSection
  for (const item of navItems) {
    item.addEventListener('click', () => {
      const id = item.dataset.section ?? 'ai'
      // the AI item always lands on the AI main page
      if (id === 'ai') {
        if (wizardOpenNow()) closeConnWizard()
        aiShowMain()
      }
      showSection(id)
    })
  }
  showSection('ai')
  // a click on the backdrop (outside the modal) closes it
  pop().addEventListener('click', (ev) => {
    if (ev.target === pop() && !$('#confirmModal').classList.contains('open')) setOpen(false)
  })
  $('#connWizardBack').addEventListener('click', () => closeConnWizard())

  wireForm()
  wireMemory()
  wireAbout()
  // row 83: the three tabs of Add a skill
  for (const b of document.querySelectorAll<HTMLElement>('[data-skill-tab]')) {
    b.addEventListener('click', () => setSkillAddMode((b.getAttribute('data-skill-tab') as 'url' | 'folder' | 'create') ?? 'url'))
  }
  $('#btnSkillFolder').addEventListener('click', () => { void importSkillFolder() })
  // row 49 part 4: the confirmation modal (Cancel / backdrop / Esc close it)
  $('#confirmCancel').addEventListener('click', () => closeConfirm())
  $('#confirmOk').addEventListener('click', () => {
    const fn = confirmOkFn
    closeConfirm()
    fn?.()
  })
  $('#confirmModal').addEventListener('click', (ev) => {
    if (ev.target === $('#confirmModal')) closeConfirm()
  })
  $('#btnSkillUrlFetch').addEventListener('click', () => { void fetchSkillFromUrl() })
  $<HTMLInputElement>('#setSkillUrl').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void fetchSkillFromUrl() }
  })
  $('#btnSkillUrlInstall').addEventListener('click', () => { void installSkillFromUrl() })
  $('#btnSkillUrlCancel').addEventListener('click', () => {
    skillUrlPreview = null
    $<HTMLInputElement>('#setSkillUrl').value = ''
    renderSkillUrlPreview()
  })
  $('#btnSkillCreate').addEventListener('click', () => { void createSkillFromForm() })
  $('#btnSkillCreateCancel').addEventListener('click', () => {
    $<HTMLInputElement>('#setSkillName').value = ''
    $<HTMLInputElement>('#setSkillDesc').value = ''
    $<HTMLTextAreaElement>('#setSkillBody').value = ''
  })
  // row 26: the Add server action (the name field also commits on Enter)
  $('#btnAddMcp').addEventListener('click', () => { void addMcpServer() })
  $<HTMLInputElement>('#setMcpName').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void addMcpServer() }
  })
  // row 83: Settings > AI (aiSection.ts)
  initAiSection({
    toast: (m, i) => toastFn(m, i),
    getSettings: () => settings,
    persist: (patch, message) => persist({ ...settings, ...patch }, message),
    openProvider: (id) => openConnWizard(id),
    isOpen,
  })
  void window.purr.settings.get().then((s) => {
    settings = s
    notify(settings)
  })

  return {
    // the cards read the live engine state at render time; this follows the
    // probe while the settings are open
    onEngineUpdate: () => {
      if (isOpen()) {
        renderConnections({ keepDrafts: true })
        aiRender()
      }
    },
    // row 49 part 1 / row 83: 'Connect a cloud API' opens Settings > AI >
    // Add a provider
    openConnectionsAdd: () => {
      openConnWizard(null)
    },
  }
}
