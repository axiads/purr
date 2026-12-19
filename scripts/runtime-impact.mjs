#!/usr/bin/env node
// Which runtime checks a change probably breaks, BEFORE the 15-minute run.
//
// Usage (from the repository root):
//   node scripts/runtime-impact.mjs [--base <ref>] [--tests-at <ref>] [--all]
//
//   --base <ref>      compare src/ against this commit (default: the latest
//                     'release:' commit; when HEAD is that commit and the tree
//                     is clean, the release before it). Uncommitted changes
//                     are always included.
//   --head <ref>      compare base..<ref> instead of base..working tree (src/
//                     is read at <ref> too; a fixed pair replays a past run)
//   --tests-at <ref>  read the test files as they were at <ref> instead of
//                     the working tree (to check the tool against a known run)
//   --all             also list tokens that changed but still exist in src/
//   --top <n>         how many ranked checks to list (default 60)
//
// What it does: from the diff of src/ it takes the tokens a UI test hooks
// on (element ids, CSS classes, data-* attributes, aria-labels and the
// user-visible string literals of toasts, labels, prompts and markers) that
// the change REMOVED, i.e. no longer found anywhere in src/. Every place a
// runtime test, a fake server or a screenshot script still uses one of them
// is listed with its line and the check it belongs to. A hit is a check to
// read before the run: update it when the change is intended, fix the code
// when it is not. Nothing is run and nothing is changed.
//
// Owner 2026-12-19: a removed token is only one way to break a check; most
// breaks are behaviour changes with every token still in place (the right
// panel that stays off in a chat, one more model request, the streaming
// pace, a figure that left a header). Two more signals feed a ranked list
// of the checks to read:
//   - touched tokens: an id, class or data-* attribute on a changed line of
//     src/ (added or removed, still in src/) that a check hooks on;
//   - behaviour areas (AREAS below): a change in src/ that matches an area's
//     source pattern flags every check whose lines match its test pattern
//     (e.g. a new model request flags the checks that read 'the last
//     request' a fake received).
// The ranked list orders the checks by how many signals point at them.
//
// And a syntax pass: every template literal a check sends to the page
// (evalJs(`...`)) is compiled here, its ${...} parts standing in as (0). A
// page-side script that cannot parse (a regex whose backslash the template
// ate, /tok\/s/ written as /tok/s/) fails on every read at run time and
// reads as 'no data'; here it shows in a second, with its line.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/* ---------- the base ---------- */
function defaultBase() {
  const releases = git('log', '--format=%H', '--grep=^release:', '-2').split('\n').filter(Boolean);
  if (releases.length === 0) throw new Error('no release: commit found; pass --base <ref>');
  const head = git('rev-parse', 'HEAD').trim();
  const dirty = git('status', '--porcelain', '--', 'src').trim() !== '';
  return releases[0] === head && !dirty && releases[1] ? releases[1] : releases[0];
}
const base = argValue('--base') ?? defaultBase();
const testsAt = argValue('--tests-at');
const headRef = argValue('--head');
const listAll = args.includes('--all');
const topN = Number(argValue('--top') ?? 60);

/* ---------- behaviour areas: what a change in src/ can break with every
   token still in place (owner 2026-12-19, from the checks a release run
   broke that the removed-token scan could not see) ---------- */
const AREAS = [
  {
    name: 'model requests (a new or changed call to the model)',
    src: /\bcallModel\(|claimJudge|judgeSays|chat\/completions|\/api\/chat\b|maxTokens\s*:|reasoning\s*:\s*'off'/,
    tests: /lastOllamaReq|lastAgentReq|last-agent-request|__last(?:Request|Req)\b|\/__requests|requests\s*===\s*\d|requests\.length|body\?\.messages/,
  },
  {
    name: 'live streaming render (pace, throttle, partial answer)',
    src: /renderStreamingInto|splitStreamingBlocks|setDomUpdater|paceAnswer|revealedAnswer|answer_replace|kind: 'token'|requestAnimationFrame|createStreamGate|lastTokenRenderAt/,
    tests: /MutationObserver|dataset\.status\s*===\s*'running'|mid-?stream|midStream|\.caret\b|status === 'running'|addEventListener\('message'|Frames\b/,
  },
  {
    name: 'right panel and canvas visibility',
    src: /right-off|btnRightToggle|syncRightPanelVisibility|setRightView|canvasViewOpen|toggleRight|hasWorkFolder|artifactsSection|canvasArtifacts/,
    tests: /#rightPanel|#artifactsSection|#artifactsList|#explorerSection|#explorerEmpty|right-off|#btnRightToggle|#canvasSection|#canvasArtifacts|#canvasBody/,
  },
  {
    name: 'run card header, footer and figures',
    src: /run-top|run-foot|run-meta|run-title|tok\/s|formatTokSpeed|fillStatsLine/,
    tests: /run-top|run-foot|run-meta|tok\\?\/s|\.run-card[^\n]*textContent/,
  },
  {
    // a hidden test window runs no animation frames: a transition that now
    // runs where a check measures freezes the measured value at its start
    name: 'CSS transitions and animations (frozen in a hidden test window)',
    src: /transition\s*:(?!\s*none)|animation\s*:|right-off|\.classList\.toggle\('right-off'/,
    tests: /getComputedStyle\([^)]*\)\.(?:color|width|height|opacity|transform)|getBoundingClientRect\(\)\.(?:width|height)|Math\.round\(\w+\.width\)/,
  },
  {
    name: 'session switch and persistence',
    src: /session:leaving|schedulePersist|flushPersist|currentId\s*=|setRightManualOpen|switchSession/,
    tests: /clickSession|__purrSeedSave|settlePersist|location\.reload/,
  },
];

/* ---------- the tokens a test can hook on ---------- */
const TOKEN_RES = [
  { kind: 'id', re: /\bid=["']([A-Za-z][\w-]{2,})["']/g },
  { kind: 'id', re: /#([A-Za-z][\w-]{2,})(?=[\s.:,>\[\]'"`{)]|$)/g },
  { kind: 'class', re: /\bclass(?:Name)?\s*=\s*["'`]([^"'`$]+)["'`]/g, split: true },
  { kind: 'class', re: /classList\.(?:add|toggle|remove|contains)\(\s*['"]([\w-]{3,})['"]/g },
  { kind: 'class', re: /(?:^|[\s,>(])\.([a-z][\w-]{2,})(?=[\s.:,>\[{)]|$)/g },
  { kind: 'attr', re: /\b(data-[\w-]{2,})\b/g },
  { kind: 'aria', re: /aria-label=["']([^"'$]{3,})["']/g },
  { kind: 'aria', re: /setAttribute\(\s*'aria-label'\s*,\s*'([^'$]{3,})'/g },
];
// user-visible text: a literal with a space and a letter, 12+ chars, not code
const TEXT_RE = /(['"`])((?:(?!\1)[^\\\n]|\\.){12,600}?)\1/g;
const looksLikeText = (s) => /[A-Za-z]/.test(s) && / /.test(s) && !/[{};=<>]/.test(s) && !/^\s|\s$/.test(s) && !/^(?:https?:|\.\.?\/|\/)/.test(s);

function tokensOf(line) {
  const out = [];
  for (const { kind, re, split } of TOKEN_RES) {
    for (const m of line.matchAll(re)) {
      const vals = split ? m[1].split(/\s+/) : [m[1]];
      for (const v of vals) if (v && v.length >= 3 && !/^\d/.test(v)) out.push({ kind, value: v });
    }
  }
  for (const m of line.matchAll(TEXT_RE)) {
    const s = m[2];
    if (!looksLikeText(s) || s.includes('${')) continue;
    // a long text is matched sentence by sentence (a test or a fake keys on
    // one sentence of a prompt, never on the whole paragraph)
    const parts = s.length > 80 ? s.split(/(?<=[.:!?])\s+/).filter((x) => x.length >= 12 && looksLikeText(x)) : [s];
    for (const part of parts) out.push({ kind: 'text', value: part });
  }
  return out;
}

/* ---------- the diff of src/ ---------- */
const diff = headRef ? git('diff', '--unified=0', base, headRef, '--', 'src') : git('diff', '--unified=0', base, '--', 'src');
const removed = new Map(); // value -> { kind, files:Set }
const added = new Set();
const touched = new Map(); // id/class/attr on any changed line -> { kind, files:Set }
const areaHits = new Map(); // area name -> Set of src files
let file = '';
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) { file = line.slice(6); continue; }
  if (line.startsWith('--- ')) continue;
  const isDel = line.startsWith('-');
  const isAdd = line.startsWith('+');
  if (!isDel && !isAdd) continue;
  const body = line.slice(1);
  if (/^\s*(\/\/|\*|\/\*)/.test(body)) continue; // comments
  for (const a of AREAS) {
    if (!a.src.test(body)) continue
    const set = areaHits.get(a.name) ?? new Set()
    set.add(file)
    areaHits.set(a.name, set)
  }
  for (const t of tokensOf(body)) {
    if (t.kind !== 'text') {
      const cur = touched.get(t.value) ?? { kind: t.kind, files: new Set() }
      cur.files.add(file)
      touched.set(t.value, cur)
    }
    if (isAdd) { added.add(t.value); continue; }
    const cur = removed.get(t.value) ?? { kind: t.kind, files: new Set() };
    cur.files.add(file);
    removed.set(t.value, cur);
  }
}

/* ---------- what is still in src/ ---------- */
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|html|css)$/.test(e.name)) out.push(p);
  }
  return out;
}
const srcFiles = headRef
  ? git('ls-tree', '-r', '--name-only', headRef, 'src/').split('\n')
    .filter((p) => /\.(ts|tsx|js|mjs|html|css)$/.test(p))
    .map((p) => ({ p, text: git('show', `${headRef}:${p}`) }))
  : walk(join(ROOT, 'src')).map((p) => ({ p, text: readFileSync(p, 'utf8') }));
const srcText = srcFiles.map((f) => f.text).join('\n');
// markup and code only: an id or class kept by a leftover CSS rule but never
// created by the markup or the code any more is gone for a test
const markupText = srcFiles.filter((f) => !/\.css$/.test(f.p))
  .map((f) => f.text.replace(/<style[\s\S]*?<\/style>/g, '')).join('\n');
const stillThere = (v, kind = 'text') => (kind === 'id' || kind === 'class' ? markupText : srcText).includes(v);

const candidates = [...removed.entries()]
  .filter(([v, info]) => listAll ? true : !stillThere(v, info.kind))
  .map(([value, info]) => ({ value, ...info, gone: !stillThere(value, info.kind) }));

/* ---------- the test files ---------- */
const TEST_FILE = /^(verify-.*|fake-.*|readme-screenshots|settings-screenshots|runtime-harness)\.mjs$/;
function testFiles() {
  if (testsAt) {
    return git('ls-tree', '--name-only', testsAt, 'scripts/').split('\n')
      .filter((p) => TEST_FILE.test(p.replace(/^scripts\//, '')))
      .map((p) => ({ name: p, text: git('show', `${testsAt}:${p}`) }));
  }
  return readdirSync(join(ROOT, 'scripts')).filter((n) => TEST_FILE.test(n))
    .map((n) => ({ name: `scripts/${n}`, text: readFileSync(join(ROOT, 'scripts', n), 'utf8') }));
}

/** The check a line belongs to: the next check('...' within 60 lines. */
function checkNameNear(lines, i) {
  for (let k = i; k < Math.min(lines.length, i + 60); k++) {
    const m = lines[k].match(/check\(\s*[`'"]([^`'"]{3,160})/);
    if (m) return m[1];
  }
  return '';
}

const hits = new Map(); // value -> [{ file, line, check, text }]
for (const { name, text } of testFiles()) {
  const lines = text.split('\n');
  lines.forEach((ln, i) => {
    if (/^\s*\/\//.test(ln)) return; // a comment naming the old token is not a check
    for (const c of candidates) {
      if (!ln.includes(c.value)) continue;
      // an id or class must appear as a selector or attribute, not inside a word
      if (c.kind !== 'text' && !new RegExp(`(^|[^\\w-])${c.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`).test(ln)) continue;
      const list = hits.get(c.value) ?? [];
      list.push({ file: name, line: i + 1, check: checkNameNear(lines, i), text: ln.trim().slice(0, 140) });
      hits.set(c.value, list);
    }
  });
}

/* ---------- ranked checks: gone tokens, touched tokens, areas ---------- */
const escRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ranked = new Map() // file::check -> { file, check, line, score, reasons:Set }

/** The checks a test line feeds: the next check, and, when the line sits in
    a probe (`const x = await ...evalJs(`), every check in the next 120 lines
    that reads that probe's result (one probe often feeds several checks). */
function checksFed(lines, i) {
  const out = new Map() // check name -> line index
  const next = checkNameNear(lines, i)
  if (next) out.set(next, i)
  for (let k = i; k >= Math.max(0, i - 120); k--) {
    const m = lines[k].match(/^\s*(?:const|let)\s+(\w+)\s*=\s*await\s+[\w.]+\(/)
    if (!m) continue
    // the probe's result and the values derived from it right below
    // (const msgs = req?.body?.messages ...) all read the probe
    const vars = [m[1]]
    for (let d = k + 1; d < Math.min(lines.length, k + 30); d++) {
      const dm = lines[d].match(/^\s*(?:const|let)\s+(\w+)\s*=(.*)$/)
      if (dm && vars.some((v) => new RegExp(`\\b${v}\\b`).test(dm[2]))) vars.push(dm[1])
    }
    const use = new RegExp(`\\b(?:${vars.join('|')})\\b`)
    for (let j = i; j < Math.min(lines.length, i + 120); j++) {
      const c = lines[j].match(/check\(\s*[`'"]([^`'"]{3,160})/)
      if (!c) continue
      // the check's own call (this line and the next few) reads the probe
      if (lines.slice(j, j + 4).some((l) => use.test(l))) out.set(c[1], j)
    }
    break
  }
  return out
}

function flag(fileName, lines, i, weight, reason) {
  for (const [check] of checksFed(lines, i)) {
    const key = `${fileName}::${check}`
    const cur = ranked.get(key) ?? { file: fileName, check, line: i + 1, score: 0, reasons: new Set() }
    if (!cur.reasons.has(reason)) { cur.score += weight; cur.reasons.add(reason) }
    ranked.set(key, cur)
  }
}
// a touched token that half the suite hooks on (#messages, run-card) says
// nothing about one check: tokens used on more than COMMON_LINES test lines
// carry no weight
const COMMON_LINES = 25
const testCorpus = testFiles()
const tokenUse = (v) => testCorpus.reduce((n, { text }) => n + text.split('\n').filter((l) => l.includes(v)).length, 0)
const touchedTokens = [...touched.entries()].filter(([v, info]) => stillThere(v, info.kind) && tokenUse(v) <= COMMON_LINES)
const activeAreas = AREAS.filter((a) => areaHits.has(a.name))
for (const { name, text } of testCorpus) {
  const lines = text.split('\n')
  lines.forEach((ln, i) => {
    if (/^\s*\/\//.test(ln)) return
    for (const c of candidates) {
      if (c.gone && ln.includes(c.value)) flag(name, lines, i, 5, `gone ${c.kind} ${c.value}`)
    }
    for (const [v, info] of touchedTokens) {
      if (!ln.includes(v)) continue
      if (!new RegExp(`(^|[^\\w-])${escRe(v)}([^\\w-]|$)`).test(ln)) continue
      flag(name, lines, i, 1, `touched ${info.kind} ${v}`)
    }
    for (const a of activeAreas) {
      if (a.tests.test(ln)) flag(name, lines, i, 0, `area: ${a.name}`)
    }
  })
}
// an area's weight follows how precise it is: one that points at a few
// checks says more about each of them than one that points at half the suite
const areaCount = new Map()
for (const r of ranked.values()) for (const why of r.reasons) if (why.startsWith('area: ')) areaCount.set(why, (areaCount.get(why) ?? 0) + 1)
const areaWeight = (why) => Math.max(1, Math.min(8, Math.round(120 / (areaCount.get(why) ?? 1))))
for (const r of ranked.values()) for (const why of r.reasons) if (why.startsWith('area: ')) r.score += areaWeight(why)

/* ---------- page-side script syntax ---------- */
function pageScriptErrors() {
  const out = []
  for (const { name, text } of testCorpus) {
    const re = /\b(?:evalJs|eval2|evalIn|ev)\(\s*`/g
    let m
    while ((m = re.exec(text))) {
      let j = m.index + m[0].length
      let depth = 0
      let last = j
      const parts = []
      for (; j < text.length; j++) {
        const c = text[j]
        if (c === '\\') { j++; continue }
        if (!depth && c === '$' && text[j + 1] === '{') { parts.push(text.slice(last, j)); depth = 1; j++; continue }
        if (depth) {
          if (c === '{') depth++
          else if (c === '}') { depth--; if (!depth) { parts.push('(0)'); last = j + 1 } }
          continue
        }
        if (c === '`') break
      }
      parts.push(text.slice(last, j))
      let cooked
      try { cooked = (0, eval)('`' + parts.join('').replace(/`/g, '\\`') + '`') } catch { continue }
      const forms = [(c) => `return (${c}\n)`, (c) => c, (c) => `return (async () => {${c}\n})`]
      let err = null
      for (const f of forms) {
        try { new Function(f(cooked)); err = null; break } catch (e) { err ??= e.message }
      }
      if (err) out.push({ file: name, line: text.slice(0, m.index).split('\n').length, err })
    }
  }
  return out
}
const syntaxErrors = pageScriptErrors()

/* ---------- report ---------- */
const baseShort = git('rev-parse', '--short', base).trim();
console.log(`RUNTIME IMPACT  base ${baseShort}${testsAt ? `, tests at ${testsAt}` : ''}`);
console.log(`  ${removed.size} tokens removed or changed in src/, ${candidates.length} ${listAll ? 'listed' : 'no longer in src/'}, ${hits.size} used by a runtime test or fake`);
const order = ['id', 'class', 'attr', 'aria', 'text'];
const sorted = [...hits.entries()].sort((a, b) => order.indexOf(removed.get(a[0]).kind) - order.indexOf(removed.get(b[0]).kind) || a[0].localeCompare(b[0]));
for (const [value, list] of sorted) {
  const info = removed.get(value);
  const replaced = added.has(value) ? ' (still added elsewhere)' : '';
  console.log(`\n[${info.kind}] ${JSON.stringify(value)}${stillThere(value, info.kind) ? ' (still in src)' : ' GONE from src'}${replaced}  <- ${[...info.files].join(', ')}`);
  const shown = list.slice(0, 8);
  for (const h of shown) console.log(`   ${h.file}:${h.line}${h.check ? `  [${h.check.slice(0, 90)}]` : ''}\n      ${h.text}`);
  if (list.length > shown.length) console.log(`   ... ${list.length - shown.length} more`);
}
if (hits.size === 0) console.log('\nNo runtime test uses a token this change removed.');

if (syntaxErrors.length > 0) {
  console.log('\nPAGE SCRIPTS THAT CANNOT PARSE (every read of these fails at run time):')
  for (const e of syntaxErrors) console.log(`  ${e.file}:${e.line}  ${e.err}`)
}

if (activeAreas.length > 0) {
  console.log('\nBEHAVIOUR AREAS this change touches:')
  for (const a of activeAreas) {
    const why = `area: ${a.name}`
    console.log(`  - ${a.name} (${areaCount.get(why) ?? 0} checks, weight ${areaCount.has(why) ? areaWeight(why) : 0})  <- ${[...areaHits.get(a.name)].slice(0, 4).join(', ')}${areaHits.get(a.name).size > 4 ? ', ...' : ''}`)
  }
}
const rankedList = [...ranked.values()].sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line)
console.log(`\nCHECKS TO READ FIRST (${rankedList.length} flagged, top ${Math.min(topN, rankedList.length)} by signals):`)
for (const r of rankedList.slice(0, topN)) {
  const reasons = [...r.reasons]
  console.log(`  [${r.score}] ${r.file}:${r.line}  ${r.check.slice(0, 110)}\n        ${reasons.slice(0, 4).join('; ')}${reasons.length > 4 ? `; +${reasons.length - 4} more` : ''}`)
}
console.log(`\nRUNTIME_IMPACT_DONE (${hits.size} token${hits.size === 1 ? '' : 's'} to review, ${rankedList.length} check${rankedList.length === 1 ? '' : 's'} flagged, ${syntaxErrors.length} page script${syntaxErrors.length === 1 ? '' : 's'} that cannot parse)`);
