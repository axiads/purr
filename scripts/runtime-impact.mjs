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
//   --tests-at <ref>  read the test files as they were at <ref> instead of
//                     the working tree (to check the tool against a known run)
//   --all             also list tokens that changed but still exist in src/
//
// What it does: from the diff of src/ it takes the tokens a UI test hooks
// on (element ids, CSS classes, data-* attributes, aria-labels and the
// user-visible string literals of toasts, labels, prompts and markers) that
// the change REMOVED, i.e. no longer found anywhere in src/. Every place a
// runtime test, a fake server or a screenshot script still uses one of them
// is listed with its line and the check it belongs to. A hit is a check to
// read before the run: update it when the change is intended, fix the code
// when it is not. Nothing is run and nothing is changed.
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
const listAll = args.includes('--all');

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
const diff = git('diff', '--unified=0', base, '--', 'src');
const removed = new Map(); // value -> { kind, files:Set }
const added = new Set();
let file = '';
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) { file = line.slice(6); continue; }
  if (line.startsWith('--- ')) continue;
  const isDel = line.startsWith('-');
  const isAdd = line.startsWith('+');
  if (!isDel && !isAdd) continue;
  const body = line.slice(1);
  if (/^\s*(\/\/|\*|\/\*)/.test(body)) continue; // comments
  for (const t of tokensOf(body)) {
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
const srcFiles = walk(join(ROOT, 'src')).map((p) => ({ p, text: readFileSync(p, 'utf8') }));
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
console.log(`\nRUNTIME_IMPACT_DONE (${hits.size} token${hits.size === 1 ? '' : 's'} to review)`);
