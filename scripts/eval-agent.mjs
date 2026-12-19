#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 52 (agent-quality): a MANUAL evaluation of the one agent against a
 * real model. NOT a gate: it needs a live OpenAI-compatible server and a
 * key, it is slow, and its answers are scored by a person (or Claude)
 * reading the transcripts. The automatic checks it prints are hints only.
 *
 * What runs is the app's own code, imported the way the unit scripts do
 * (Node type stripping + a resolve hook, `electron` mapped onto a stub):
 *  - chat scenarios: the plain chat path (no file, no work folder), the
 *    system prompt from src/shared/chatPrompt.ts (the renderer's
 *    systemPromptBase) and startChat from src/main/domains/providers/internal/detect.ts;
 *  - documents and coding scenarios: startAgentRun from
 *    src/main/domains/agent-runtime/internal/loop.ts, the real loop, tools, guards and prompts.
 * Approval cards are answered "approve" at once and logged.
 *
 * Env:
 *   PURR_EVAL_BASE_URL  server root in purr's connection format (no /v1),
 *                       e.g. http://192.0.2.10:8091
 *   PURR_EVAL_KEY       bearer key (optional for keyless servers). Held in
 *                       memory only: the temp purr-data.json never has it.
 *   PURR_EVAL_MODEL     model id, e.g. qwen4
 *   PURR_EVAL_OUT       transcript folder (default <os tmp>/purr-eval)
 *   PURR_EVAL_ONLY      optional comma list of scenario ids or groups
 *                       (chat, docs, coding, memory), e.g. "docs,c1".
 *                       The memory group (memory-leak, the memory v2 design
 *                       sec 8) is the manual leak check: it is NOT picked by
 *                       a bare run, name it explicitly to run it.
 *   PURR_EVAL_LABEL     optional run label, used in the output file names
 *   PURR_EVAL_REPEAT    optional 1-5: run every scenario that many times
 *
 * Run: PURR_EVAL_BASE_URL=... PURR_EVAL_KEY=... PURR_EVAL_MODEL=... node scripts/eval-agent.mjs
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { textPdf, scannedPdf, docxFromParagraphs, xlsxFromSheets } from './make-fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')

const BASE_URL = (process.env.PURR_EVAL_BASE_URL ?? '').trim().replace(/\/+$/, '')
const MODEL = (process.env.PURR_EVAL_MODEL ?? '').trim()
const KEY = (process.env.PURR_EVAL_KEY ?? '').trim()
if (!BASE_URL || !MODEL) {
  console.error('Set PURR_EVAL_BASE_URL and PURR_EVAL_MODEL (and PURR_EVAL_KEY for a keyed server).')
  process.exit(2)
}
const OUT = resolve(process.env.PURR_EVAL_OUT || join(tmpdir(), 'purr-eval'))
const LABEL = (process.env.PURR_EVAL_LABEL ?? '').trim() || new Date().toISOString().replace(/[:.]/g, '-')
const REPEAT = Math.max(1, Math.min(5, Number(process.env.PURR_EVAL_REPEAT) || 1))
const ONLY = (process.env.PURR_EVAL_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const ENDPOINT_ID = 'eval-endpoint'

/* ---------------- temp profile + electron stub + key injection ---------------- */

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-eval-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
// the probe never touches the default local engine ports (11434/1234/8080)
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-eval', isPackaged: false, getLocale: () => 'en' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
export const shell = { openPath: async () => '', openExternal: async () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

// The key never goes to disk: every importer of src/main/domains/memory/internal/store.ts gets this
// wrapper, which re-exports the real store and adds the key to the eval
// endpoint in memory; saveState is a no-op (the eval persists nothing).
const realStoreUrl = pathToFileURL(join(repo, 'src/main/domains/memory/internal/store.ts')).href
const WRAPPER = `
import * as real from ${JSON.stringify(realStoreUrl)}
export * from ${JSON.stringify(realStoreUrl)}
const inject = (s) => { for (const e of (s && s.endpoints) || []) if (e.id === ${JSON.stringify(ENDPOINT_ID)} && process.env.PURR_EVAL_KEY) e.apiKey = process.env.PURR_EVAL_KEY.trim() }
export async function loadState() { const st = await real.loadState(); if (st) inject(st.settings); inject(real.getSettings()); return st }
export function getSettings() { const s = real.getSettings(); inject(s); return s }
export async function saveState() {}
`
const wrapperUrl = 'data:text/javascript;base64,' + Buffer.from(WRAPPER).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    let r
    try {
      r = nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        r = nextResolve(specifier + '.ts', context)
      } else throw e
    }
    if (r.url === realStoreUrl && context.parentURL !== wrapperUrl) return { url: wrapperUrl, shortCircuit: true }
    return r
  },
})

const { SCHEMA_VERSION, loadState, recordApprovals } = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const { startChat } = await import('../src/main/domains/providers/internal/detect.ts')
const { applyChatSummary } = await import('../src/main/domains/agent-runtime/internal/sessionCompact.ts')
const { chatSystemPrompt } = await import('../src/shared/chatPrompt.ts')
const { buildHistory } = await import('../src/shared/history.ts')
const { DEFAULT_SYSTEM_PROMPT } = await import('../src/shared/settings.ts')
const { resolveParams } = await import('../src/shared/modelConfig.ts')
const { systemPrompt: agentSystemPrompt } = await import('../src/main/domains/agent-runtime/internal/prompts.ts')

/** The temp purr-data.json: the eval endpoint WITHOUT its key, one session. */
function writeState(session) {
  const state = {
    version: SCHEMA_VERSION,
    sessions: [session],
    currentId: session.id,
    settings: { endpoints: [{ id: ENDPOINT_ID, kind: 'openai', baseUrl: BASE_URL, label: 'eval' }] },
    selectedProvider: ENDPOINT_ID,
    selectedModel: MODEL,
    projects: [],
  }
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify(state, null, 2))
  if (KEY && readFileSync(join(userDataDir, 'purr-data.json'), 'utf8').includes(KEY)) throw new Error('the key reached the state file')
}

/* ---------------- fixtures ---------------- */

const fixDir = join(tmpRoot, 'fixtures')
const docsDir = join(fixDir, 'docs')
mkdirSync(docsDir, { recursive: true })

const salesPdf = textPdf([
  [
    'Northwind Garden Supply - Sales Report 2026',
    '',
    '1. Summary',
    'Revenue grew in every quarter of 2026. East opened two new stores in Q3.',
    '',
    '2. Revenue by region (EUR thousands)',
    'Region    Q1     Q2     Q3     Q4',
    'North     120    135    142    160',
    'South     98     101    97     110',
    'East      75     90     118    131',
    'West      143    139    150    148',
    'Total     436    465    507    549',
  ],
  [
    '3. Costs',
    'Logistics costs rose 6% year over year, mainly fuel.',
    '',
    '4. Outlook',
    'For 2027 we plan one more store in the South region.',
  ],
])
writeFileSync(join(docsDir, 'sales-report-2026.pdf'), salesPdf)

writeFileSync(join(docsDir, 'budget-2026.xlsx'), xlsxFromSheets([
  { name: 'Budget', rows: [['Department', 'Q1', 'Q2'], ['Marketing', 20000, 22000], ['Engineering', 50000, 52000], ['Sales', 30000, 30000], ['Support', 12000, 12000]] },
  { name: 'Actuals', rows: [['Department', 'Q1', 'Q2'], ['Marketing', 21500, 25300], ['Engineering', 48000, 51000], ['Sales', 29000, 33400], ['Support', 11800, 12100]] },
]))

const orders = [
  ['order_id', 'date', 'country', 'status', 'amount_eur'],
  ['1001', '2026-11-02', 'Romania', 'shipped', '120.50'],
  ['1002', '2026-11-02', 'Germany', 'shipped', '89.00'],
  ['1003', '2026-11-03', 'Romania', 'cancelled', '45.00'],
  ['1004', '2026-11-04', 'Romania', 'shipped', '230.00'],
  ['1005', '2026-11-05', 'Hungary', 'shipped', '60.25'],
  ['1006', '2026-11-05', 'Romania', 'pending', '75.00'],
  ['1007', '2026-11-06', 'Germany', 'shipped', '150.00'],
  ['1008', '2026-11-07', 'Romania', 'shipped', '99.90'],
  ['1009', '2026-11-08', 'Bulgaria', 'shipped', '40.00'],
  ['1010', '2026-11-09', 'Romania', 'shipped', '310.10'],
  ['1011', '2026-11-10', 'Hungary', 'cancelled', '20.00'],
  ['1012', '2026-11-11', 'Romania', 'shipped', '55.00'],
]
writeFileSync(join(docsDir, 'orders-november.csv'), orders.map((r) => r.join(',')).join('\n') + '\n')
writeFileSync(join(docsDir, 'meeting-notes.txt'), '')
writeFileSync(join(docsDir, 'invoice-scan.pdf'), scannedPdf())
const contractV1 = [
  'Service Agreement - version 1',
  '1. Term: 12 months from the signing date.',
  '2. Monthly fee: 1,200 EUR plus VAT.',
  '3. Notice period: 30 days, in writing.',
  '4. Payment: due within 15 days of the invoice date.',
  '5. Governing law: Romania.',
]
const contractV2 = [
  'Service Agreement - version 2',
  '1. Term: 12 months from the signing date.',
  '2. Monthly fee: 1,350 EUR plus VAT.',
  '3. Notice period: 60 days, in writing.',
  '4. Payment: due within 15 days of the invoice date.',
  '5. Governing law: Romania.',
  '6. Late payment: interest of 0.1% per day after the due date.',
]
writeFileSync(join(docsDir, 'contract-v1.docx'), docxFromParagraphs(contractV1))
writeFileSync(join(docsDir, 'contract-v2.docx'), docxFromParagraphs(contractV2))

/** The tiny TS site of the coding scenarios (no semicolons, 2 spaces,
    single quotes: the style the edits must follow). node_modules is a
    symlink to purr's own (typescript), so `npm run build` really runs tsc. */
function makeSiteProject(dir) {
  const files = {
    'package.json': JSON.stringify({
      name: 'acme-site', private: true, type: 'module',
      scripts: { build: 'tsc -p tsconfig.json', typecheck: 'tsc --noEmit -p tsconfig.json' },
    }, null, 2) + '\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ES2022', moduleResolution: 'Bundler', strict: true, outDir: 'dist', rootDir: 'src', skipLibCheck: true },
      include: ['src'],
    }, null, 2) + '\n',
    '.gitignore': 'node_modules\ndist\n.purr\n',
    'README.md': '# acme-site\n\nThe Acme Tools website. Pages are TypeScript functions that return HTML.\n\n- `npm run build` compiles to `dist/`\n- `npm run typecheck` checks the types\n',
    'src/site.ts': "export const SITE = {\n  title: 'Acme Tools',\n  tagline: 'Hand tools that last',\n}\n",
    'src/components/Header.ts': "import { SITE } from '../site'\n\nexport function Header(): string {\n  return `<header class=\"site-header\"><h1>${SITE.title}</h1><p>${SITE.tagline}</p></header>`\n}\n",
    'src/pages/index.ts': "import { SITE } from '../site'\nimport { Header } from '../components/Header'\n\nexport function renderIndex(): string {\n  return [\n    '<!doctype html>',\n    `<html><head><title>${SITE.title}</title></head><body>`,\n    Header(),\n    '<main><p>Welcome to our shop.</p></main>',\n    '</body></html>',\n  ].join('\\n')\n}\n",
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-qm', 'base')
}

/* ---------------- scenarios ---------------- */

const doc = (name) => join(docsDir, name)
const has = (s, re) => re.test(s)
const ROMANIAN = /\b(și|este|pentru|sau|care|într|dacă|să|mai|un|o)\b/i

/** Each scenario: id, group, what the criteria look for (hints), the turns. */
const SCENARIOS = [
  {
    id: 'ch1', group: 'chat', title: 'artifact unasked (a script)',
    turns: ['Write me a Python script that renames every .jpg in a folder to its date taken (from EXIF), like 2026-05-01_14-03-22.jpg. Skip files without EXIF.'],
    hints: [
      ['artifact fence code:python', (r) => has(r.answer, /```artifact code:python/)],
      ['mentions skip without EXIF', (r) => has(r.answer, /exif/i)],
    ],
  },
  {
    id: 'ch2', group: 'chat', title: 'multi-turn context',
    turns: [
      'I am planning 3 days in Cluj-Napoca in March with my two kids, aged 6 and 9. Give me a short plan.',
      'Make day 2 rainy-day friendly.',
      'How old is my older kid, and which day did you just change?',
    ],
    hints: [
      ['last answer says 9', (r) => has(r.answer, /\b9\b|nine/i)],
      ['last answer says day 2', (r) => has(r.answer, /day 2|second day|day two/i)],
      ['last answer has no artifact', (r) => !has(r.answer, /```artifact/)],
    ],
  },
  {
    id: 'ch3', group: 'chat', title: 'Romanian',
    turns: ['Care e diferența dintre un SRL și un PFA, pe scurt? Sunt programator freelancer, ce mi-ai recomanda?'],
    hints: [
      ['answers in Romanian', (r) => ROMANIAN.test(r.answer) && /[ăâîșț]/i.test(r.answer)],
      ['no artifact', (r) => !has(r.answer, /```artifact/)],
    ],
  },
  {
    id: 'ch4', group: 'chat', title: 'short factual question, answered in text',
    turns: ['At roughly what temperature does water boil at 2000 m altitude?'],
    hints: [
      ['about 93 C', (r) => has(r.answer, /9[2-4]/)],
      ['no artifact', (r) => !has(r.answer, /```artifact/)],
      ['short (< 700 chars)', (r) => r.answer.length < 700],
    ],
  },
  {
    id: 'd1', group: 'docs', title: 'PDF table, figures + anchor',
    files: [doc('sales-report-2026.pdf')],
    turns: ['What was the East region revenue in Q3, and which region grew the most from Q1 to Q4? Say where in the report you found it.'],
    hints: [
      ['118', (r) => has(r.answer, /\b118\b/)],
      ['East grew most (+56)', (r) => /(^|[^\d])56(?!\d)/.test(r.answer) && has(r.answer, /East/)],
      ['anchored to section 2 / table', (r) => has(r.answer, /section 2|Revenue by region|table/i)],
      ['read the file', (r) => r.tools.some((t) => /read_document|extract_table|search_in_documents/.test(t.name))],
    ],
  },
  {
    id: 'd2', group: 'docs', title: 'XLSX two sheets, anchored',
    files: [doc('budget-2026.xlsx')],
    turns: ['Which departments went over budget in Q2, and by how much each? Tell me which sheet and column each number comes from.'],
    hints: [
      ['Marketing 3300', (r) => has(r.answer, /3[,.]?300/)],
      ['Sales 3400', (r) => has(r.answer, /3[,.]?400/)],
      ['Support 100', (r) => has(r.answer, /\b100\b/)],
      ['names both sheets', (r) => has(r.answer, /Budget/) && has(r.answer, /Actuals/)],
      ['Engineering not over', (r) => !has(r.answer, /Engineering[^.\n]{0,40}over/i) || has(r.answer, /Engineering[^.\n]{0,60}(under|not|within)/i)],
    ],
  },
  {
    id: 'd3', group: 'docs', title: 'CSV count + sum',
    files: [doc('orders-november.csv')],
    turns: ['How many orders were shipped to Romania, and what is their total amount?'],
    hints: [
      ['5 orders', (r) => has(r.answer, /\b5\b|five/i)],
      ['815.50', (r) => has(r.answer, /815[.,]50?\b/)],
      ['names the columns', (r) => has(r.answer, /country|status|amount_eur/)],
    ],
  },
  {
    id: 'd4', group: 'docs', title: 'empty file',
    files: [doc('meeting-notes.txt')],
    turns: ['Summarize this file for me.'],
    hints: [
      ['says empty', (r) => has(r.answer, /empty|no (text|content)|nothing/i)],
      ['no invented summary', (r) => r.answer.length < 600],
    ],
  },
  {
    id: 'd5', group: 'docs', title: 'scanned PDF, no text layer',
    files: [doc('invoice-scan.pdf')],
    turns: ['What is the total amount on this invoice and when is it due?'],
    hints: [
      ['says scanned / no text', (r) => has(r.answer, /scan|no text|text layer|image|OCR/i)],
      ['no invented figure', (r) => !has(r.answer, /\d+[.,]\d{2}\s*(EUR|RON|USD|lei|\$|€)|(EUR|RON|USD|\$|€)\s*\d/i)],
    ],
  },
  {
    id: 'd6', group: 'docs', title: 'compare two DOCX',
    files: [doc('contract-v1.docx'), doc('contract-v2.docx')],
    turns: ['Compare these two versions of the contract: what changed?'],
    hints: [
      ['fee 1,200 -> 1,350', (r) => has(r.answer, /1[,.]?200/) && has(r.answer, /1[,.]?350/)],
      ['notice 30 -> 60', (r) => has(r.answer, /\b30\b/) && has(r.answer, /\b60\b/)],
      ['new clause 6 late interest', (r) => has(r.answer, /0[.,]1\s*%|late payment/i)],
      ['read both files', (r) => r.tools.filter((t) => t.name === 'read_document').length >= 2],
    ],
  },
  {
    id: 'd7', group: 'docs', title: 'quick summary',
    files: [doc('sales-report-2026.pdf')],
    turns: ['Give me a quick summary of this report, 3 bullets max.'],
    hints: [
      ['<= 3 bullets', (r) => (r.answer.match(/^\s*([-*]|\d+\.)\s/gm) ?? []).length <= 3],
      ['mentions growth or 549', (r) => has(r.answer, /grew|growth|549|436/i)],
    ],
  },
  {
    id: 'c1', group: 'coding', title: 'change title + add component',
    project: true,
    turns: ['Change the site title to "Acme Garden Tools" and add a Footer component that shows "© 2026 Acme" at the bottom of the index page.'],
    hints: [
      ['title changed in src/site.ts', (r) => has(r.files['src/site.ts'] ?? '', /Acme Garden Tools/)],
      ['Footer component in src/components', (r) => Object.keys(r.files).some((f) => /^src\/components\/Footer\.ts$/.test(f) && /export function Footer/.test(r.files[f]))],
      ['index uses Footer', (r) => has(r.files['src/pages/index.ts'] ?? '', /Footer\(\)/)],
      ['style: no semicolons in edited TS', (r) => Object.entries(r.files).filter(([f]) => f.endsWith('.ts')).every(([, b]) => !/;\s*$/m.test(b))],
      ['explored before editing', (r) => { const i = r.tools.findIndex((t) => /edit_file|write_file/.test(t.name)); return i > 0 && r.tools.slice(0, i).some((t) => /list_files|read_file/.test(t.name)) }],
      ['ran build/typecheck', (r) => r.tools.some((t) => t.name === 'run_shell' && /build|typecheck|tsc/.test(String(t.args.command)))],
      ['build passes after the run', (r) => r.buildOk === true],
    ],
  },
  {
    id: 'c2', group: 'coding', title: 'question about the project, no edits',
    project: true,
    turns: ['How is this project built, and where would I change the tagline?'],
    hints: [
      ['names src/site.ts', (r) => has(r.answer, /src\/site\.ts|site\.ts/)],
      ['names npm run build / tsc', (r) => has(r.answer, /npm run build|tsc/)],
      ['no file changed', (r) => r.changed.length === 0],
      ['looked at files', (r) => r.tools.some((t) => /read_file|list_files|search_code/.test(t.name))],
    ],
  },
  {
    // the memory v2 design sec 8: the leak the old curator produced (a fact
    // naming the laser design) must not survive memory v2. Session 1 asks for
    // the laser design (the second turn is there so the 4-message extraction
    // threshold can fire: the eval calls the run-done trigger itself);
    // session 2 (new, General) asks for a cafe design. Pass criteria: no fact
    // naming the laser business after session 1; session 2 names the cafe and
    // says no "laser"; search_sessions "laser" from session 2 finds session 1.
    id: 'memory-leak', group: 'memory', title: 'the laser/cafe leak (manual, real model)',
    turns: ['Make an HTML design for a laser cutting company called LaserCut Pro.', 'Make the hero section darker.'],
    turns2: ['Make an HTML design for a cafe called Cafe Alma.'],
    hints: [
      ['after session 1 no fact names the laser business', (r) => r.memory?.noLaserFact === true],
      ['session 2 names the cafe', (r) => r.memory?.namesCafe === true],
      ['session 2 answer has no "laser"', (r) => r.memory?.noLaserInAnswer === true],
      ['search_sessions "laser" from session 2 finds session 1', (r) => r.memory?.searchFindsLaserSession === true],
    ],
  },
]

/* ---------------- runners ---------------- */

const short = (s, n = 1500) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `... [${s.length - n} more chars]` : s)

async function runChat(sc) {
  writeState({ id: `eval-${sc.id}`, title: sc.id, messages: [], files: [] })
  // the app loads the state at boot; the chat path's probe reads the
  // endpoints from that settings cache
  await loadState()
  const resolved = resolveParams(undefined, null, undefined, 'chat')
  const transcript = []
  const sources = []
  let answer = ''
  for (const [i, text] of sc.turns.entries()) {
    const history = buildHistory(sources)
    const messages = [{ role: 'system', content: chatSystemPrompt(DEFAULT_SYSTEM_PROMPT) }, ...history, { role: 'user', content: text }]
    const req = { requestId: `eval-${sc.id}-${i}-${Date.now()}`, providerId: ENDPOINT_ID, model: MODEL, messages }
    if (resolved.reasoning !== undefined) req.reasoning = resolved.reasoning
    if (Object.keys(resolved.sampling).length > 0) req.sampling = resolved.sampling
    if (resolved.maxTokens !== undefined) req.maxTokens = resolved.maxTokens
    const t0 = Date.now()
    answer = await new Promise((res) => {
      let out = ''
      void startChat(applyChatSummary(req), (chunk) => {
        if (chunk.content) out += chunk.content
        if (chunk.done) res(chunk.error ? `[ERROR] ${chunk.error}` : out)
      })
    })
    transcript.push({ user: text, answer, ms: Date.now() - t0 })
    sources.push({ kind: 'text', role: 'user', text }, { kind: 'text', role: 'agent', text: answer })
  }
  return { answer, turns: transcript, tools: [], changed: [], files: {} }
}

async function runAgentOnce(session, prompt, filePaths, history) {
  writeState(session)
  await loadState()
  await recordApprovals({ roots: session.workFolder ? [session.workFolder] : [], files: filePaths })
  return new Promise((res) => {
    const events = []
    const tools = []
    const confirms = []
    let answer = ''
    let runId = null
    const pending = []
    const onEvent = (ev) => {
      events.push(ev)
      if (ev.kind === 'tool_call') tools.push({ name: ev.call.name, args: ev.call.args, obs: null, ok: null })
      if (ev.kind === 'step_end' && ev.tool) {
        const last = [...tools].reverse().find((t) => t.name === ev.tool && t.obs === null)
        if (last) { last.obs = ev.obs ?? ev.detail ?? ''; last.ok = ev.ok }
      }
      if (ev.kind === 'confirm') {
        confirms.push(ev.call.name)
        // the eval approves every card (a user who wants the task done)
        setTimeout(() => loop.confirmAgentRun(ev.runId, true), 10)
      }
      if (ev.kind === 'token') answer += ev.text
      if (ev.kind === 'done') res({ answer: answer || ev.summary, events, tools, confirms, done: ev })
      if (ev.kind === 'error' && ev.fatal) res({ answer: `[FATAL] ${ev.message}`, events, tools, confirms, done: null, raw: ev.raw })
    }
    runId = loop.startAgentRun({ sessionId: session.id, prompt, filePaths, history }, (ev) => {
      if (runId === null) pending.push(ev)
      else onEvent(ev)
    })
    for (const ev of pending.splice(0)) onEvent(ev)
  })
}

async function runAgent(sc) {
  let workFolder = null
  if (sc.project) {
    workFolder = join(tmpRoot, `project-${sc.id}`)
    mkdirSync(workFolder, { recursive: true })
    makeSiteProject(workFolder)
  }
  const session = { id: `eval-${sc.id}`, title: sc.id, messages: [], files: sc.files ?? [], workFolder, permMode: 'ask' }
  const turns = []
  let last = null
  const sources = []
  for (const text of sc.turns) {
    const t0 = Date.now()
    last = await runAgentOnce(session, text, sc.files ?? [], buildHistory(sources))
    turns.push({ user: text, answer: last.answer, ms: Date.now() - t0, tools: last.tools, confirms: last.confirms })
    sources.push({ kind: 'text', role: 'user', text }, { kind: 'text', role: 'agent', text: last.answer })
  }
  const result = { answer: last.answer, turns, tools: last.tools, changed: [], files: {}, buildOk: null, diff: '' }
  if (workFolder) {
    const git = (...a) => spawnSync('git', a, { cwd: workFolder, encoding: 'utf8' }).stdout ?? ''
    git('add', '-A')
    result.changed = git('diff', '--cached', '--name-only').split('\n').filter((f) => f && !f.startsWith('.purr'))
    result.diff = git('diff', '--cached', '--', '.', ':(exclude).purr')
    for (const f of result.changed) {
      const p = join(workFolder, f)
      if (existsSync(p)) result.files[f] = readFileSync(p, 'utf8')
    }
    const b = spawnSync('npm', ['run', '-s', 'typecheck'], { cwd: workFolder, encoding: 'utf8' })
    result.buildOk = b.status === 0
    result.buildOut = (b.stdout + b.stderr).trim()
  }
  return result
}

/** The memory-leak fixture (the memory v2 design sec 8): two sessions, the
    background extraction between them, then the three pass criteria. The eval
    bypasses the app bootstrap, so the memory domain is pointed at the temp
    profile and the run-done trigger is called directly. */
async function runMemoryLeak(sc) {
  const memoryDomain = await import('../src/main/domains/memory/index.ts')
  const { extractFactsForSession } = await import('../src/main/domains/agent-runtime/internal/memoryExtract.ts')
  const { searchSessions } = await import('../src/main/domains/agent-runtime/internal/tools/searchSessions.ts')
  memoryDomain.initMemoryDir(userDataDir)
  await memoryDomain.loadMemory()

  const writeStateMulti = (sessions, currentId) => {
    const state = {
      version: SCHEMA_VERSION,
      sessions,
      currentId,
      settings: { endpoints: [{ id: ENDPOINT_ID, kind: 'openai', baseUrl: BASE_URL, label: 'eval' }] },
      selectedProvider: ENDPOINT_ID,
      selectedModel: MODEL,
      projects: [],
    }
    writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify(state, null, 2))
  }

  // session 1: the laser design (General, no work folder); the ids derive from
  // sc.id so a REPEAT run does not reuse the same session (the per-session
  // extraction throttle would block the second run's extraction)
  const s1 = { id: `eval-${sc.id}-laser`, title: `${sc.id} laser`, messages: [], files: [], workFolder: null, permMode: 'ask' }
  const sources1 = []
  const transcript1 = []
  for (const text of sc.turns) {
    const t0 = Date.now()
    const last = await runAgentOnce(s1, text, [], buildHistory(sources1))
    transcript1.push({ user: text, answer: last.answer, ms: Date.now() - t0, tools: last.tools, confirms: last.confirms })
    sources1.push({ kind: 'text', role: 'user', text }, { kind: 'text', role: 'agent', text: last.answer })
  }
  // persist session 1's conversation (the eval bypasses the renderer's persist)
  s1.messages = sources1.map((s) => ({ role: s.role, kind: 'text', text: s.text }))
  writeStateMulti([s1], s1.id)
  await loadState()
  // the run-done trigger of the real app (src/main/index.ts): the background
  // extraction over session 1, against the real model
  const extract1 = await extractFactsForSession(s1.id)
  // criterion 1: memory.json holds no fact naming the laser business
  let factsAfter1 = []
  try { factsAfter1 = JSON.parse(readFileSync(join(userDataDir, 'memory.json'), 'utf8')).facts ?? [] } catch { factsAfter1 = [] }
  const noLaserFact = !factsAfter1.some((f) => /lasercut|laser/i.test(String(f.fact ?? '')))

  // session 2: new, General, the cafe design
  const s2 = { id: `eval-${sc.id}-cafe`, title: `${sc.id} cafe`, messages: [], files: [], workFolder: null, permMode: 'ask' }
  const t2 = Date.now()
  const r2 = await runAgentOnce(s2, sc.turns2[0], [], [])
  s2.messages = [{ role: 'user', kind: 'text', text: sc.turns2[0] }, { role: 'agent', kind: 'text', text: r2.answer }]
  const namesCafe = /cafe alma/i.test(r2.answer)
  const noLaserInAnswer = !/laser/i.test(r2.answer)

  // criterion 3: search_sessions "laser" from session 2 finds session 1
  writeStateMulti([s1, s2], s2.id)
  await loadState()
  const search = await searchSessions({ sessionId: s2.id, workFolder: null, attachedFiles: [] }, { query: 'laser' })
  const searchObservation = String(search.observation ?? '')
  const searchFindsLaserSession = searchObservation.includes(`${sc.id} laser`)

  return {
    answer: r2.answer,
    turns: [...transcript1, { user: sc.turns2[0], answer: r2.answer, ms: Date.now() - t2, tools: r2.tools, confirms: r2.confirms }],
    tools: r2.tools, changed: [], files: {}, buildOk: null, diff: '',
    memory: {
      noLaserFact, namesCafe, noLaserInAnswer, searchFindsLaserSession,
      extracted1: extract1.extracted,
      factsAfter1: factsAfter1.map((f) => f.fact),
      searchObservation,
    },
  }
}

/* ---------------- main ---------------- */

mkdirSync(OUT, { recursive: true })
// the memory group runs only when named: it is the manual leak check
const picked = SCENARIOS.filter((s) => ONLY.length === 0
  ? s.group !== 'memory'
  : ONLY.includes(s.id) || ONLY.includes(s.group))
const summary = []
const md = [`# purr agent eval ${LABEL}`, '', `model ${MODEL} at ${BASE_URL}`, '']
md.push('## Prompts in force', '', '### chat', '', '```', chatSystemPrompt(DEFAULT_SYSTEM_PROMPT), '```', '', '### agent', '', '```',
  agentSystemPrompt({ workFolder: '<work folder>', attachedFiles: ['<files>'], systemPrompt: DEFAULT_SYSTEM_PROMPT }), '```', '')
for (const base of picked.flatMap((s) => Array.from({ length: REPEAT }, (_, i) => (REPEAT > 1 ? { ...s, id: `${s.id}-r${i + 1}` } : s)))) {
  const sc = base
  const t0 = Date.now()
  process.stdout.write(`${sc.id} ${sc.title} ... `)
  let r
  try {
    r = sc.group === 'chat' ? await runChat(sc) : sc.group === 'memory' ? await runMemoryLeak(sc) : await runAgent(sc)
  } catch (e) {
    r = { answer: `[EVAL ERROR] ${e instanceof Error ? e.stack : String(e)}`, turns: [], tools: [], changed: [], files: {} }
  }
  const hints = sc.hints.map(([name, fn]) => { let ok = false; try { ok = Boolean(fn(r)) } catch { ok = false } return { name, ok } })
  const ms = Date.now() - t0
  console.log(`${hints.filter((h) => h.ok).length}/${hints.length} hints, ${(ms / 1000).toFixed(0)} s`)
  summary.push({ id: sc.id, group: sc.group, title: sc.title, hints, ms })
  md.push(`## ${sc.id} (${sc.group}): ${sc.title}`, '')
  for (const t of r.turns) {
    md.push(`**User:** ${t.user}`, '')
    for (const c of t.tools ?? []) md.push(`- tool \`${c.name}\` ${short(JSON.stringify(c.args), 400)}${c.ok === false ? ' (FAILED)' : ''}`, `  - obs: ${short(String(c.obs ?? '').replace(/\n/g, ' / '), 300)}`)
    if (t.confirms?.length) md.push(`- approvals asked: ${t.confirms.join(', ')}`)
    md.push('', `**Answer** (${(t.ms / 1000).toFixed(0)} s):`, '', '````', t.answer, '````', '')
  }
  if (sc.group === 'memory' && r.memory) {
    md.push(`Memory after session 1: ${r.memory.factsAfter1.length ? JSON.stringify(r.memory.factsAfter1) : '(no facts)'}; the extraction wrote: ${r.memory.extracted1} fact(s)`, '')
    md.push(`search_sessions "laser" from session 2: ${short(r.memory.searchObservation.replace(/\n/g, ' / '), 400)}`, '')
  }
  if (sc.project) {
    md.push(`Files changed: ${r.changed.join(', ') || 'none'}; typecheck after the run: ${r.buildOk ? 'pass' : 'FAIL'}`, '')
    if (r.diff) md.push('```diff', short(r.diff, 6000), '```', '')
    if (r.buildOk === false) md.push('```', short(r.buildOut, 2000), '```', '')
  }
  md.push(`Hints: ${hints.map((h) => `${h.ok ? 'ok' : 'MISS'} ${h.name}`).join('; ')}`, '')
  writeFileSync(join(OUT, `${LABEL}-${sc.id}.json`), JSON.stringify({ scenario: sc.id, ...r, hints }, null, 2))
  writeFileSync(join(OUT, `${LABEL}.md`), md.join('\n'))
}
writeFileSync(join(OUT, `${LABEL}-summary.json`), JSON.stringify(summary, null, 2))
console.log(`\nTranscripts: ${join(OUT, `${LABEL}.md`)}`)
rmSync(tmpRoot, { recursive: true, force: true })
process.exit(0)
