#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit tests for row 63 (web-research): the three read-only research
 * helpers (wikipedia_lookup, github_search, stackoverflow_search) through
 * executeTool exactly as the loop calls it, plus the pure helpers (the
 * language resolver, the test-env bases, the Settings githubToken shape),
 * the prompt rule and the registry wiring.
 *
 * Every network check runs against scripts/fake-webapis-server.mjs, a
 * node:http server bound to an ephemeral port on 127.0.0.1 whose answers
 * were recorded from the three providers on 2026-12-16; no check touches
 * the internet, the real Wikipedia / GitHub / Stack Exchange APIs, the
 * owner's engine ports (11434/1234/8080) or the owner's purr profile.
 * Every check has a positive control where an empty pass would be
 * possible. Zero external dependencies.
 * Run: node scripts/test-web-research.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* electron stub: only for the tools.ts module-level imports (files.ts pulls
   in dialog / BrowserWindow); the tests never call them. The pattern of
   scripts/test-fetch-url.mjs. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const tools = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const {
  executeTool,
  wikipediaLookup,
  stackoverflowSearch,
  githubSearch,
  webResearchBasesFromEnv,
  wikiLangFromLocale,
  GITHUB_SEARCH_TYPES,
  RESEARCH_MAX_RESULTS,
  RESEARCH_MAX_RESULTS_CAP,
  SO_EXCERPT_MAX_CHARS,
} = tools
const { ALL_TOOLS, systemPrompt } = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
const { normalizeSettings, redactSettings, mergeSettingsSecrets, DEFAULT_SETTINGS } = await import('../src/shared/settings.ts')
const { actionPhase } = await import('../src/shared/uxFixes.ts')
const { TRUNCATION_MARKER } = await import('../src/shared/truncate.ts')
const { WEB_SEARCH_MAX_OBSERVATION_BYTES, WEB_SEARCH_TIMEOUT_MS } = await import('../src/main/domains/agent-runtime/internal/webSearch.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const ctxFor = (extra = {}) => ({ workFolder: null, attachedFiles: [], ...extra })
const call = (name, args) => ({ id: 'c-' + name, name, args })

/* ---------------- the loopback fake ---------------- */

/* fake-webapis-server.mjs listens on an ephemeral port and reports it on
   stdout (PURR_FAKE_READY); the real APIs are never contacted. */
const fake = spawn(process.execPath, [join(scriptDir, 'fake-webapis-server.mjs')], {
  stdio: ['ignore', 'pipe', 'inherit'],
})
const base = await new Promise((resolve, reject) => {
  let buf = ''
  const timer = setTimeout(() => reject(new Error('fake-webapis-server did not report its port')), 10_000)
  fake.stdout.on('data', (d) => {
    buf += String(d)
    const m = /PURR_FAKE_READY fake-webapis-server (\d+)/.exec(buf)
    if (m) {
      clearTimeout(timer)
      resolve(`http://127.0.0.1:${m[1]}`)
    }
  })
  fake.on('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`fake-webapis-server exited with ${code}`))
  })
})
const getHits = async () => {
  try {
    return await fetch(`${base}/hits`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json())
  } catch {
    return null
  }
}

/* the test-only env overrides (row 39 pattern): honoured only with
   PURR_TEST_HIDDEN=1; set for the whole run so the executeTool checks go
   through the SAME env path the runtime suite uses. */
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_WIKI_BASE = base
process.env.PURR_TEST_GITHUB_SEARCH_BASE = base
process.env.PURR_TEST_STACKEXCHANGE_BASE = base

/* ================= the constants ================= */

await check('WR1: the helpers keep the existing caps: 15 s deadline, 8 KB observation, 5 default results (cap 10)', () => {
  assert.equal(WEB_SEARCH_TIMEOUT_MS, 15_000)
  assert.equal(WEB_SEARCH_MAX_OBSERVATION_BYTES, 8 * 1024)
  assert.equal(RESEARCH_MAX_RESULTS, 5)
  assert.equal(RESEARCH_MAX_RESULTS_CAP, 10)
  assert.equal(SO_EXCERPT_MAX_CHARS, 240)
  // positive control: the deadline stays under the loop's 30 s race
  assert.ok(WEB_SEARCH_TIMEOUT_MS < 30_000)
})

/* ================= the pure helpers ================= */

await check('WR2: wikiLangFromLocale takes the primary subtag of the user language, en when unparseable', () => {
  assert.equal(wikiLangFromLocale('ro-RO'), 'ro')
  assert.equal(wikiLangFromLocale('en-US'), 'en')
  assert.equal(wikiLangFromLocale('zh'), 'zh')
  assert.equal(wikiLangFromLocale(undefined), 'en')
  assert.equal(wikiLangFromLocale(''), 'en')
  assert.equal(wikiLangFromLocale('!!!'), 'en')
  // positive control: the SAME regex keeps a real two-letter code with a
  // region (the 'en' fallbacks above are not matching everything)
  assert.equal(wikiLangFromLocale('fr-CA'), 'fr')
})

await check('WR3: webResearchBasesFromEnv honours the loopback bases ONLY with PURR_TEST_HIDDEN=1', () => {
  // no hidden mode: production never reads the overrides
  assert.deepEqual(webResearchBasesFromEnv({
    PURR_TEST_WIKI_BASE: 'http://127.0.0.1:1',
    PURR_TEST_GITHUB_SEARCH_BASE: 'http://127.0.0.1:2',
    PURR_TEST_STACKEXCHANGE_BASE: 'http://127.0.0.1:3',
  }), {})
  // hidden mode + loopback: the three bases come through
  const on = webResearchBasesFromEnv({
    PURR_TEST_HIDDEN: '1',
    PURR_TEST_WIKI_BASE: 'http://127.0.0.1:11',
    PURR_TEST_GITHUB_SEARCH_BASE: 'http://localhost:12/',
    PURR_TEST_STACKEXCHANGE_BASE: 'http://127.0.0.1:13',
  })
  assert.equal(on.wikiBase, 'http://127.0.0.1:11')
  // the trailing slash is trimmed
  assert.equal(on.githubBase, 'http://localhost:12')
  assert.equal(on.stackBase, 'http://127.0.0.1:13')
  // a non-loopback host is ignored even in hidden mode (the override can
  // never point the tools at a real host)
  const away = webResearchBasesFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_WIKI_BASE: 'https://en.wikipedia.org' })
  assert.equal(away.wikiBase, undefined)
  // a malformed value is ignored too
  const bad = webResearchBasesFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_STACKEXCHANGE_BASE: 'not a url' })
  assert.equal(bad.stackBase, undefined)
  // positive control: the very same lookup finds the base when it is there,
  // and cannot find it in a copy the entry was removed from
  assert.ok(webResearchBasesFromEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_WIKI_BASE: 'http://127.0.0.1:9' }).wikiBase)
  assert.equal(webResearchBasesFromEnv({ PURR_TEST_HIDDEN: '1' }).wikiBase, undefined)
})

/* ================= the Settings githubToken shape ================= */

await check('WR4: githubToken normalizes like hfToken (trim, cap 300, absent = empty)', () => {
  const s = normalizeSettings({ githubToken: '  ghp_v63token  ', hfToken: 'x' })
  assert.equal(s.githubToken, 'ghp_v63token')
  assert.equal(normalizeSettings(null).githubToken, '')
  assert.equal(DEFAULT_SETTINGS.githubToken, '')
  // a non-string falls to ''
  assert.equal(normalizeSettings({ githubToken: 42 }).githubToken, '')
  // positive control: the same normalizer keeps another string field
  assert.equal(normalizeSettings({ searchEndpoint: 'http://x.example/s' }).searchEndpoint, 'http://x.example/s')
})

await check('WR5: redactSettings never shows the token (githubToken empty, hasGithubToken flag)', () => {
  const stored = normalizeSettings({ githubToken: 'ghp_v63secret' })
  const seen = redactSettings(stored)
  assert.equal(seen.githubToken, '')
  assert.equal(seen.hasGithubToken, true)
  // no token stored: no flag at all
  const empty = redactSettings(normalizeSettings(null))
  assert.equal(empty.hasGithubToken, undefined)
  assert.equal(empty.githubToken, '')
  // positive control: another field survives the redaction untouched
  assert.equal(seen.searchEndpoint, '')
  assert.equal(seen.permMode, 'ask')
})

await check('WR6: mergeSettingsSecrets keeps the stored token unless the payload replaces or clears it', () => {
  const stored = normalizeSettings({ githubToken: 'ghp_stored' })
  // an unrelated write keeps the stored token (the renderer never holds it)
  const kept = mergeSettingsSecrets({ fetchUrls: false }, stored)
  assert.equal(kept.githubToken, 'ghp_stored')
  // a non-empty githubToken in the payload is the new one
  const replaced = mergeSettingsSecrets({ githubToken: 'ghp_new' }, stored)
  assert.equal(replaced.githubToken, 'ghp_new')
  // clearGithubToken removes it
  const cleared = mergeSettingsSecrets({ clearGithubToken: true }, stored)
  assert.equal(cleared.githubToken, '')
  // the write-only / display-only fields never pass through
  const leaked = mergeSettingsSecrets({ hasGithubToken: true, clearGithubToken: true }, stored)
  assert.equal(leaked.hasGithubToken, undefined)
  assert.equal(leaked.clearGithubToken, undefined)
  // and the merged value normalizes to itself (the store's round trip)
  assert.equal(normalizeSettings(mergeSettingsSecrets({ permMode: 'bypass' }, stored)).githubToken, 'ghp_stored')
  // positive control: the same merge keeps another secret (the hfToken)
  const both = mergeSettingsSecrets({}, normalizeSettings({ hfToken: 'hf', githubToken: 'gh' }))
  assert.equal(both.hfToken, 'hf')
  assert.equal(both.githubToken, 'gh')
})

/* ================= the prompt and the registry ================= */

await check('WR7: the one prompt carries the three helper schemas, the widened network sentence and the research rule (row 63)', () => {
  const p = systemPrompt({ workFolder: null, attachedFiles: [] })
  assert.ok(p.includes('- {"tool": "wikipedia_lookup"'), 'the prompt lost the wikipedia_lookup schema line')
  assert.ok(p.includes('- {"tool": "github_search"'), 'the prompt lost the github_search schema line')
  assert.ok(p.includes('- {"tool": "stackoverflow_search"'), 'the prompt lost the stackoverflow_search schema line')
  // the narrowing sentence now names all five tools that may contact the
  // network (row 06/11 sentence updated, not weakened)
  assert.ok(
    p.includes('fetch_url, web_search, wikipedia_lookup, github_search and stackoverflow_search may contact the network; no other tool does.'),
    'the prompt lost the widened narrowing sentence',
  )
  assert.ok(!p.includes('fetch_url and web_search may contact the network'), 'the prompt still carries the old two-tool sentence')
  // the research rule (row 63): search when unsure / current docs / error
  // messages, and cite the URLs used
  assert.ok(p.includes('search the web before answering'), 'the prompt lost the research rule')
  assert.ok(p.includes('Cite the URLs you used in the answer.'), 'the prompt lost the cite-URLs rule')
  // positive control: the same includes() finds another tool's schema line
  // in the same prompt, so the checks are not passing on an empty prompt
  assert.ok(p.includes('- {"tool": "list_files"'), 'the schema lines are missing entirely')
  // positive control: the research-rule search can also fail
  assert.ok(!p.replace('search the web before answering', '').includes('search the web before answering'))
})

await check('WR8: the shared tool registry carries the three helpers next to web_search and fetch_url', () => {
  for (const t of ['fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search']) {
    assert.ok(ALL_TOOLS.includes(t), `ALL_TOOLS lost ${t}`)
  }
  // positive control: a tool that does not exist is not in the list
  assert.ok(!ALL_TOOLS.includes('delete_everything'))
})

await check('WR9: loop.ts passes the GitHub token and the user language into the ContainmentContext (row 63)', () => {
  const loopSrc = readFileSync(new URL('../src/main/domains/agent-runtime/internal/loop.ts', import.meta.url), 'utf8')
  assert.match(loopSrc, /githubToken: settings\.githubToken/, 'loop.ts does not pass settings.githubToken into ctx')
  assert.match(loopSrc, /userLanguage: app\.getLocale\(\)/, 'loop.ts does not pass the user language into ctx')
  // positive control: the same regexes reject wrong field names
  assert.ok(!/githubToken: settings\.hfToken/.test(loopSrc))
  assert.ok(!/userLanguage: app\.getName\(\)/.test(loopSrc))
})

await check('WR10: the run card labels the three helpers (activity phase)', () => {
  assert.deepEqual(actionPhase('wikipedia_lookup', { query: 'x' }, false), { key: 'web', label: 'Look up on Wikipedia' })
  assert.deepEqual(actionPhase('github_search', { query: 'x' }, false), { key: 'web', label: 'Search GitHub' })
  assert.deepEqual(actionPhase('stackoverflow_search', { query: 'x' }, false), { key: 'web', label: 'Search Stack Overflow' })
  // positive control: an unknown tool keeps the generic label
  assert.equal(actionPhase('some_other_tool', {}, false).label, 'Use some_other_tool')
})

/* ================= wikipedia_lookup ================= */

await check('WR11: wikipedia_lookup returns the clean-text summary + article text, in the user language wiki', async () => {
  const before = await getHits()
  const r = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor({ userLanguage: 'en-US' }))
  assert.equal(r.ok, true, r.observation)
  // the observation is clean text: header, URL, description, summary, text
  assert.ok(r.observation.startsWith('Wikipedia (en): V63 Fake Article'), r.observation.slice(0, 120))
  assert.ok(r.observation.includes('URL: https://fake-wiki.example/wiki/V63_Fake_Article'), r.observation)
  assert.ok(r.observation.includes('V63 fake article description'), r.observation)
  assert.ok(r.observation.includes('V63 SUMMARY EXTRACT'), r.observation)
  assert.ok(r.observation.includes('V63 ARTICLE TEXT section one and section two'), r.observation)
  // no raw HTML markup anywhere in the observation
  assert.ok(!/<[a-z]/i.test(r.observation), 'raw HTML leaked into the observation')
  // the request really went to the fake (the env override is honoured)
  const after = await getHits()
  assert.equal(after.hits.wikiSummary, before.hits.wikiSummary + 1)
  assert.equal(after.hits.wikiExtracts, before.hits.wikiExtracts + 1)
  // positive control: the language comes from the user language ('ro-RO'
  // shows in the header), so the header above is not a fixed string
  const ro = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor({ userLanguage: 'ro-RO' }))
  assert.ok(ro.observation.startsWith('Wikipedia (ro): V63 Fake Article'), ro.observation.slice(0, 80))
  const absent = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor())
  assert.ok(absent.observation.startsWith('Wikipedia (en):'), 'absent user language must fall to en')
})

await check('WR12: a title miss resolves through the Wikipedia search, then the summary and text come back', async () => {
  const r = await executeTool(call('wikipedia_lookup', { query: 'resolved-topic' }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('V63 Fake Resolved Article'), r.observation.slice(0, 160))
  // positive control: an exact title does NOT go through the search
  const before = await getHits()
  await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor())
  const after = await getHits()
  assert.equal(after.hits.wikiSearch, before.hits.wikiSearch, 'an exact title must not hit the search route')
})

await check('WR13: a language wiki that cannot serve the query retries once on en', async () => {
  // 'No-Page-Here' 404s the summary and the search finds nothing: the 'xx'
  // attempt retries on 'en' (two attempts, two searches)
  const before = await getHits()
  const r = await executeTool(call('wikipedia_lookup', { query: 'No-Page-Here' }), ctxFor({ userLanguage: 'xx-XX' }))
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('found no Wikipedia article'), r.observation)
  const afterXx = await getHits()
  assert.equal(afterXx.hits.wikiSummary - before.hits.wikiSummary, 2, 'the en retry must fetch the summary again')
  assert.equal(afterXx.hits.wikiSearch - before.hits.wikiSearch, 2, 'the en retry must search again')
  // positive control: with 'en' there is no retry (one attempt each)
  const beforeEn = await getHits()
  await executeTool(call('wikipedia_lookup', { query: 'No-Page-Here' }), ctxFor({ userLanguage: 'en' }))
  const afterEn = await getHits()
  assert.equal(afterEn.hits.wikiSummary - beforeEn.hits.wikiSummary, 1)
  assert.equal(afterEn.hits.wikiSearch - beforeEn.hits.wikiSearch, 1)
})

await check('WR14: the wikipedia_lookup disabled gate refuses BEFORE any request (Allow web access)', async () => {
  const before = await getHits()
  const r = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor({ fetchUrls: false }))
  assert.equal(r.ok, false)
  assert.equal(r.observation, 'TOOL ERROR: wikipedia_lookup is disabled in Settings (Allow web access)')
  const after = await getHits()
  assert.equal(after.hits.wikiSummary, before.hits.wikiSummary, 'the disabled call still reached the network')
  // positive control: the very same call WITH the toggle on is served
  const on = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor({ fetchUrls: true }))
  assert.equal(on.ok, true, on.observation)
})

/* ================= github_search ================= */

await check('WR15: github_search returns the clean-text results of the public search API', async () => {
  const before = await getHits()
  const r = await executeTool(call('github_search', { query: 'purr v63' }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.startsWith('GitHub repositories results for "purr v63" (2 total):'), r.observation.slice(0, 120))
  assert.ok(r.observation.includes('1. v63/fake-repo-one'), r.observation)
  assert.ok(r.observation.includes('https://fake-github.example/v63/fake-repo-one'), r.observation)
  assert.ok(r.observation.includes('V63 fake repo description one - 42 stars - TypeScript'), r.observation)
  assert.ok(r.observation.includes('2. v63/fake-repo-two'), r.observation)
  // the default per_page is the default result count
  assert.equal((await getHits()).lastGithubPerPage, '5')
  assert.equal((await getHits()).hits.ghRepositories, before.hits.ghRepositories + 1)
  // positive control: maxResults narrows both the request and the list
  // (the fake answers two items; the cut to one keeps the second away)
  const one = await executeTool(call('github_search', { query: 'purr v63', maxResults: 1 }), ctxFor())
  assert.ok(one.observation.includes('1. v63/fake-repo-one') && !one.observation.includes('2. v63/fake-repo-two'), one.observation)
  assert.equal((await getHits()).lastGithubPerPage, '1')
})

await check('WR16: the Settings token travels to GitHub as a Bearer header, and never without one', async () => {
  await executeTool(call('github_search', { query: 'purr v63' }), ctxFor({ githubToken: 'ghp_v63token' }))
  assert.equal((await getHits()).lastGithubAuth, 'Bearer ghp_v63token')
  // positive control: the SAME recording shows no header without a token,
  // so the check above is the token, not a fixed value
  await executeTool(call('github_search', { query: 'purr v63' }), ctxFor())
  assert.equal((await getHits()).lastGithubAuth, '')
})

await check('WR17: code search needs a token: the recorded 401 becomes the way-out observation', async () => {
  const noToken = await executeTool(call('github_search', { query: 'purr v63', type: 'code' }), ctxFor())
  assert.equal(noToken.ok, false)
  assert.ok(noToken.observation.includes('GitHub requires authentication for code search'), noToken.observation)
  assert.ok(noToken.observation.includes('add a GitHub token in Settings'), noToken.observation)
  // positive control: with the token the very same call is served
  const withToken = await executeTool(call('github_search', { query: 'purr v63', type: 'code' }), ctxFor({ githubToken: 'ghp_v63token' }))
  assert.equal(withToken.ok, true, withToken.observation)
  assert.ok(withToken.observation.includes('V63 code match fragment with <markup>'), withToken.observation)
  // the code item's repo and path are in the line
  assert.ok(withToken.observation.includes('classes.js (src/attributes/classes.js) in v63/fake-one'), withToken.observation)
})

await check('WR18: the GitHub rate limit is an observation naming the limit, the reset and the token way out', async () => {
  const r = await executeTool(call('github_search', { query: 'ratelimited' }), ctxFor())
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('GitHub rate limit reached'), r.observation)
  assert.ok(r.observation.includes('resets at'), r.observation)
  assert.ok(r.observation.includes('10 requests per minute'), r.observation)
  assert.ok(r.observation.includes('A GitHub token in Settings raises the limit'), r.observation)
  // positive control: a normal query on the same server is served
  const ok = await executeTool(call('github_search', { query: 'purr v63' }), ctxFor())
  assert.equal(ok.ok, true, ok.observation)
})

await check('WR19: an invalid type and a missing query are error observations', async () => {
  const badType = await executeTool(call('github_search', { query: 'x', type: 'wikis' }), ctxFor())
  assert.equal(badType.ok, false)
  assert.ok(badType.observation.includes('must be one of repositories, code, issues'), badType.observation)
  const missing = await executeTool(call('github_search', {}), ctxFor())
  assert.ok(missing.observation.includes('missing or blank "query"'), missing.observation)
  // positive control: the three documented types are accepted (code needs
  // the token, which the context carries here)
  for (const type of GITHUB_SEARCH_TYPES) {
    const ok = await executeTool(call('github_search', { query: 'purr v63', type }), ctxFor({ githubToken: 'ghp_v63token' }))
    assert.equal(ok.ok, true, `${type}: ${ok.observation}`)
  }
})

/* ================= stackoverflow_search ================= */

await check('WR20: stackoverflow_search returns the results with cleaned excerpts', async () => {
  const before = await getHits()
  const r = await executeTool(call('stackoverflow_search', { query: 'purr v63' }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.startsWith('Stack Overflow results for "purr v63" (2):'), r.observation.slice(0, 120))
  assert.ok(r.observation.includes('1. V63 fake SO question one (score 100, 2 answers, answered)'), r.observation)
  assert.ok(r.observation.includes('https://fake-so.example/questions/901/v63-fake-question-one'), r.observation)
  assert.ok(r.observation.includes('tags: javascript, v63'), r.observation)
  // the excerpt comes from the withbody call, cleaned of its markup
  assert.ok(r.observation.includes('Excerpt: V63 fake question body for 901: an excerpt with <markup> that must be cleaned.'), r.observation)
  // no real HTML tag anywhere in the observation ('<markup>' is decoded
  // TEXT the source escaped, not a tag: the check names real tags)
  assert.ok(!/<\/?\s*(p|b|i|div|span|br|a|code|pre|ul|li)\b/i.test(r.observation), 'raw HTML leaked into the observation')
  const after = await getHits()
  assert.equal(after.hits.seSearch, before.hits.seSearch + 1)
  assert.equal(after.hits.seQuestions, before.hits.seQuestions + 1)
  // positive control: the unanswered second question shows its own facts
  assert.ok(r.observation.includes('2. V63 fake SO question two (score 1, 0 answers)'), r.observation)
})

await check('WR21: a Stack Exchange failure is an error observation, never a throw', async () => {
  const boom = await executeTool(call('stackoverflow_search', { query: 'boom' }), ctxFor())
  assert.equal(boom.ok, false)
  assert.ok(boom.observation.includes('HTTP 500'), boom.observation)
  const missing = await executeTool(call('stackoverflow_search', {}), ctxFor())
  assert.ok(missing.observation.includes('missing or blank "query"'), missing.observation)
  // positive control: the same server serves a normal query
  const ok = await executeTool(call('stackoverflow_search', { query: 'purr v63' }), ctxFor())
  assert.equal(ok.ok, true, ok.observation)
})

await check('WR22: the stackoverflow_search disabled gate refuses BEFORE any request (Allow web access)', async () => {
  const before = await getHits()
  const r = await executeTool(call('stackoverflow_search', { query: 'purr v63' }), ctxFor({ fetchUrls: false }))
  assert.equal(r.observation, 'TOOL ERROR: stackoverflow_search is disabled in Settings (Allow web access)')
  const after = await getHits()
  assert.equal(after.hits.seSearch, before.hits.seSearch, 'the disabled call still reached the network')
})

await check('WR23: github_search and the two others refuse with the disabled gate too', async () => {
  const r = await executeTool(call('github_search', { query: 'x' }), ctxFor({ fetchUrls: false }))
  assert.equal(r.observation, 'TOOL ERROR: github_search is disabled in Settings (Allow web access)')
  // positive control: fetch_url and web_search keep their own gates
  const f = await executeTool(call('fetch_url', { url: 'http://127.0.0.1:1/x' }), ctxFor({ fetchUrls: false }))
  assert.equal(f.observation, 'TOOL ERROR: fetch_url is disabled in Settings')
  const w = await executeTool(call('web_search', { query: 'x' }), ctxFor({ fetchUrls: false, searchEndpoint: `${base}/search` }))
  assert.equal(w.observation, 'TOOL ERROR: web_search is disabled in Settings (Allow web access)')
})

/* ================= the caps and the deadline ================= */

await check('WR24: the 8 KB observation cap cuts a huge article with the shared marker', async () => {
  const r = await executeTool(call('wikipedia_lookup', { query: 'HUGE-topic' }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(Buffer.byteLength(r.observation, 'utf8') <= WEB_SEARCH_MAX_OBSERVATION_BYTES, 'the observation passed the 8 KB cap')
  assert.ok(r.observation.includes(TRUNCATION_MARKER), 'the cut observation lacks the marker')
  // positive control: a small result carries no marker
  const small = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic' }), ctxFor())
  assert.ok(!small.observation.includes(TRUNCATION_MARKER), 'a small observation got the marker anyway')
})

await check('WR25: the shared 15 s deadline turns a hanging service into a timeout observation', async () => {
  // the loop always runs with the 15 s default; the parameter exists so this
  // check exercises the SAME code path in 300 ms instead of 15 s
  const t0 = Date.now()
  const r = await stackoverflowSearch({ query: 'hang' }, { enabled: true, stackBase: base, timeoutMs: 300 })
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('timed out'), r.observation)
  assert.ok(Date.now() - t0 < 5_000, 'the timeout path did not end at the deadline')
  // positive control: the same small deadline serves a live route
  const ok = await stackoverflowSearch({ query: 'purr v63' }, { enabled: true, stackBase: base, timeoutMs: 5_000 })
  assert.equal(ok.ok, true, ok.observation)
})

await check('WR26: an unreachable service is an observation naming the cause (ECONNREFUSED)', async () => {
  // a port that was just free: the tools name the transport failure
  const r = await githubSearch({ query: 'x' }, { enabled: true, githubBase: 'http://127.0.0.1:1', timeoutMs: 2_000 })
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('could not reach the service'), r.observation)
  // positive control: the live fake on this machine IS reachable
  const ok = await githubSearch({ query: 'purr v63' }, { enabled: true, githubBase: base, timeoutMs: 5_000 })
  assert.equal(ok.ok, true, ok.observation)
})

/* ================= review fixes ================= */

await check('WR28 (review): the "lang" argument overrides the OS locale; an invalid one falls back to it', async () => {
  const ro = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic', lang: 'ro' }), ctxFor({ userLanguage: 'en-US' }))
  assert.ok(ro.observation.startsWith('Wikipedia (ro):'), ro.observation.slice(0, 80))
  // positive control: a lang that is not a language code is ignored
  const bad = await executeTool(call('wikipedia_lookup', { query: 'V63 Topic', lang: 'ro/../x' }), ctxFor({ userLanguage: 'de-DE' }))
  assert.ok(bad.observation.startsWith('Wikipedia (de):'), bad.observation.slice(0, 80))
})

await check('WR29 (review): a language edition answering 5xx retries once on en', async () => {
  const before = await getHits()
  const r = await executeTool(call('wikipedia_lookup', { query: 'Wiki500' }), ctxFor({ userLanguage: 'nb-NO' }))
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('HTTP 500'), r.observation)
  const after = await getHits()
  assert.equal(after.hits.wikiSummary - before.hits.wikiSummary, 2, 'the 5xx on nb must retry on en')
  // positive control: on en itself there is no retry
  const b2 = await getHits()
  await executeTool(call('wikipedia_lookup', { query: 'Wiki500' }), ctxFor({ userLanguage: 'en' }))
  assert.equal((await getHits()).hits.wikiSummary - b2.hits.wikiSummary, 1)
})

await check('WR30 (review): a deadline that fires while the body streams is a timeout observation, never a throw', async () => {
  const r = await stackoverflowSearch({ query: 'midbody' }, { enabled: true, stackBase: base, timeoutMs: 300 })
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('timed out'), r.observation)
})

await check('WR31 (review): a Stack Exchange 400 names its error_message', async () => {
  const r = await executeTool(call('stackoverflow_search', { query: 'badparam' }), ctxFor())
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('HTTP 400') && r.observation.includes('No site found for name'), r.observation)
})

await check('WR32 (review): github_search asks for the text-match media type (code excerpts)', async () => {
  await executeTool(call('github_search', { query: 'purr v63' }), ctxFor())
  assert.equal((await getHits()).lastGithubAccept, 'application/vnd.github.text-match+json')
})

/* the gate entry itself is checked by the internal docs gate (row 61: the
   unit scripts are shipped and never read the private gate list) */

/* ================= standing rule: the dash scan (row 63) ================= */

// standing rule: no em dash or en dash character anywhere. The
// row 56 precedent (the 'no en/em dash in the files row 56 track A wrote'
// check in scripts/test-ux-batch4-a.mjs), extended to the files row 63
// wrote or edited.
await check('WR27: no en/em dash in the files row 63 wrote', () => {
  const files = [
    'src/shared/contracts/agent.ts',
    'src/shared/settings.ts',
    'src/shared/uxFixes.ts',
    'src/main/domains/safety/internal/guards.ts',
    'src/main/domains/agent-runtime/internal/webSearch.ts',
    'src/main/domains/agent-runtime/internal/tools/webResearch.ts',
    'src/main/domains/agent-runtime/internal/tools.ts',
    'src/main/domains/agent-runtime/internal/prompts.ts',
    'src/main/domains/agent-runtime/internal/loop.ts',
    'src/renderer/index.html',
    'src/renderer/src/settingsView.ts',
    'src/renderer/src/agentView.ts',
    'scripts/fake-webapis-server.mjs',
    'scripts/test-web-research.mjs',
  ]
  const dash = /[\u2013\u2014]/
  // positive control: the same regex finds a violation in a sample line, so
  // the check is not passing because the pattern matches nothing
  assert.ok(dash.test('a sample \u2014 line with an en dash \u2013 here'))
  for (const rel of files) {
    const src = readFileSync(join(scriptDir, '..', rel), 'utf8')
    assert.ok(!dash.test(src), `row 63 file carries an en/em dash: ${rel}`)
  }
})

fake.kill()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('WEB_RESEARCH_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_WEB_RESEARCH_TESTS_PASSED')
process.exit(0)