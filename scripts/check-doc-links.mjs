#!/usr/bin/env node
// Checks the user documentation: every relative link and image in README.md
// and docs/guide/*.md must point at a file that exists, and every #anchor at
// a heading of the target page (GitHub's heading ids). The guide pages must
// also contain no en or em dash. External links (http, https, mailto) are
// not fetched. Node built-ins only; exit 1 on any finding.
//
// Usage: node scripts/check-doc-links.mjs
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (ok) passed++;
  else failed++;
};

/** Removes fenced code blocks and inline code, so examples are not read as links. */
function stripCode(md) {
  return md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '');
}

/** GitHub's heading id: lower case, punctuation dropped, spaces to hyphens. */
export function slug(text) {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The heading ids of one Markdown file (duplicates get -1, -2, ...). */
export function anchorsOf(md) {
  const ids = new Set();
  const seen = new Map();
  const text = md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '');
  for (const m of text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = slug(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    ids.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const m of text.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) ids.add(m[1]);
  return ids;
}

/** Every link target of one Markdown file: [text](target), ![alt](target), href= and src=. */
export function linksOf(md) {
  const text = stripCode(md);
  const out = [];
  for (const m of text.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) out.push(m[1]);
  for (const m of text.matchAll(/\b(?:href|src)="([^"]+)"/g)) out.push(m[1]);
  return out;
}

const isExternal = (t) => /^(?:[a-z][a-z0-9+.-]*:)/i.test(t);

/** Checks one file; returns the list of problems. */
function checkFile(abs) {
  const md = readFileSync(abs, 'utf8');
  const problems = [];
  for (const target of linksOf(md)) {
    if (isExternal(target)) continue;
    const [pathPart, frag] = target.split('#');
    const dest = pathPart === '' ? abs : resolve(dirname(abs), decodeURIComponent(pathPart));
    if (!dest.startsWith(root + sep) && dest !== root) {
      problems.push(`${target} leaves the repository`);
      continue;
    }
    if (!existsSync(dest)) {
      problems.push(`${target} does not exist`);
      continue;
    }
    if (frag !== undefined && frag !== '') {
      if (!dest.endsWith('.md')) continue;
      if (!anchorsOf(readFileSync(dest, 'utf8')).has(frag)) problems.push(`${target}: no heading #${frag} in ${relative(root, dest)}`);
    }
  }
  return problems;
}

// ---- positive controls: the checker catches what it must ----
check('positive control: slug follows GitHub ids', slug('Windows: "Windows protected your PC"') === 'windows-windows-protected-your-pc' && slug('5. Send your first message') === '5-send-your-first-message' && slug('Thinking (reasoning)') === 'thinking-reasoning');
check('positive control: links and images are found, code is skipped', JSON.stringify(linksOf('[a](x.md) ![b](y.png) <img src="z.png"> `[c](no.md)`\n```\n[d](no2.md)\n```\n')) === JSON.stringify(['x.md', 'y.png', 'z.png']));
check('positive control: duplicate headings get a suffix', anchorsOf('# A\n## A\n').has('a-1'));
check('positive control: a dash is detected', /[–—]/.test('a — b') && /[–—]/.test('1–2'));

// ---- the documents ----
const guideDir = join(root, 'docs', 'guide');
const guide = existsSync(guideDir) ? readdirSync(guideDir).filter((f) => f.endsWith('.md')).map((f) => join(guideDir, f)) : [];
check(`docs/guide has pages (${guide.length})`, guide.length >= 10);
check('docs/guide/index.md exists', existsSync(join(guideDir, 'index.md')));

let links = 0;
for (const abs of [join(root, 'README.md'), ...guide]) {
  const rel = relative(root, abs).split(sep).join('/');
  links += linksOf(readFileSync(abs, 'utf8')).filter((t) => !isExternal(t)).length;
  const problems = checkFile(abs);
  check(`${rel}: every relative link and image resolves`, problems.length === 0, problems.join('; '));
}
check(`relative links checked (${links})`, links > 50);

for (const abs of guide) {
  const rel = relative(root, abs).split(sep).join('/');
  const text = readFileSync(abs, 'utf8');
  const lines = text.split('\n').map((l, i) => (/[–—]/.test(l) ? i + 1 : 0)).filter(Boolean);
  check(`${rel}: no en or em dash`, lines.length === 0, lines.length ? `line(s) ${lines.join(', ')}` : '');
}

// every guide page is reachable from the index
const index = existsSync(join(guideDir, 'index.md')) ? readFileSync(join(guideDir, 'index.md'), 'utf8') : '';
const fromIndex = new Set(linksOf(index).map((t) => t.split('#')[0]));
const orphans = guide.map((a) => a.slice(guideDir.length + 1)).filter((f) => f !== 'index.md' && !fromIndex.has(f));
check('every guide page is linked from index.md', orphans.length === 0, orphans.join(', '));
check('README.md links the guide index', linksOf(readFileSync(join(root, 'README.md'), 'utf8')).includes('docs/guide/index.md'));
check('the guide dir is a folder', guide.length === 0 || statSync(guideDir).isDirectory());

console.log(`RESULT: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'DOC_LINKS_OK' : 'DOC_LINKS_BROKEN');
process.exit(failed === 0 ? 0 : 1);
