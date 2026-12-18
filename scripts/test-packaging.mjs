// Guard tests for the M6 packaging and prompt-language changes
// (implementation design, milestone 6). Every negative guard has a positive
// control: the same pattern or validator must catch a violation sample,
// otherwise the check would pass forever by matching nothing.
//
// Usage: node scripts/test-packaging.mjs
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { rendererMainSource } from './renderer-source.mjs'

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const root = join(scriptDir, '..');
let failures = 0;
let passed = 0;
let skipped = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (ok) passed++;
  else failures++;
};
const skip = (name, why) => {
  console.log(`SKIP ${name} :: ${why}`);
  skipped++;
};

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

// ---- R01: replies follow the user's language, JSON contract stays English ----
const LANG_RE = /same language as the user/;
const ENGLISH_ONLY_RE = /reply in english/i;
const prompts = readFileSync(join(root, 'src/main/domains/agent-runtime/internal/prompts.ts'), 'utf8');
const renderer = rendererMainSource();
check('prompts: positive control - the violation pattern catches an English-only sample', ENGLISH_ONLY_RE.test('Please Reply in English now'));
// M5A package 01: the same-language sentence moved out of the hard-coded prompt into
// Settings (DEFAULT_SYSTEM_PROMPT, user-editable via systemPrompt); both chat paths
// now wire it in. The guard keeps its intent: the auto-language instruction must
// exist and reach both prompt builders.
const settingsSrc = readFileSync(join(root, 'src/shared/settings.ts'), 'utf8');
check('settings.ts: the auto-language default prompt is present', LANG_RE.test(settingsSrc));
check('language guard positive control: LANG_RE matches the default sentence, not an English-only one', LANG_RE.test("Reply in the same language as the user's message.") && !LANG_RE.test('Please Reply in English now'));
check('prompts.ts: wires the user system prompt (DEFAULT_SYSTEM_PROMPT fallback) into the built prompt', /DEFAULT_SYSTEM_PROMPT/.test(prompts) && /\$\{userPrompt\} The JSON contract below is internal and stays in English\./.test(prompts));
// row 52: the chat prompt text moved to src/shared/chatPrompt.ts; the renderer passes settings.systemPrompt to it
const chatPromptSrc = readFileSync(join(root, 'src/shared/chatPrompt.ts'), 'utf8');
check('renderer main.ts: the single-shot system message is built from settings.systemPrompt', /chatSystemPrompt\(settings\.systemPrompt\)/.test(renderer) && /\$\{userPrompt\}/.test(chatPromptSrc));
const srcTs = listFiles(join(root, 'src')).filter((f) => f.endsWith('.ts'));
const offenders = srcTs.filter((f) => ENGLISH_ONLY_RE.test(readFileSync(f, 'utf8')));
check('src scan: no English-only reply instruction left in src/', offenders.length === 0, offenders.join(', '));

// ---- R02: the old ollama shim is gone ----
const OLLAMA_RE = /main\/ollama|from ['"]\.\/ollama['"]/;
check('ollama shim: positive control - the reference pattern catches fake imports', OLLAMA_RE.test("import x from '../main/ollama'") && OLLAMA_RE.test("import y from './ollama'"));
check('ollama shim: src/main/ollama.ts is absent', !existsSync(join(root, 'src/main/ollama.ts')));
const scriptMjs = listFiles(join(root, 'scripts')).filter((f) => f.endsWith('.mjs'));
// this guard's own positive control embeds a violation sample; exclude itself
const selfPath = join(root, 'scripts/test-packaging.mjs');
const shimRefs = [...srcTs, ...scriptMjs].filter((f) => f !== selfPath && OLLAMA_RE.test(readFileSync(f, 'utf8')));
check('ollama shim: no references left in src/ and scripts/', shimRefs.length === 0, shimRefs.join(', '));

// ---- R03: icon containers are valid and complete ----
function icoIssues(buf) {
  if (buf.length < 6) return 'too short';
  if (buf.readUInt16LE(2) !== 1) return 'type != 1';
  const count = buf.readUInt16LE(4);
  if (count < 1 || buf.length < 6 + count * 16) return 'count/size mismatch';
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const w = buf[off];
    const h = buf[off + 1];
    if ((w === 0 ? 256 : w) !== (h === 0 ? 256 : h)) return `entry ${i} width != height`;
    const size = buf.readUInt32LE(off + 8);
    const dataOff = buf.readUInt32LE(off + 12);
    if (dataOff + size > buf.length) return `entry ${i} payload out of bounds`;
  }
  return null;
}
const ico = readFileSync(join(root, 'build/icon.ico'));
check('icon.ico: positive control - the validator rejects a garbage buffer', icoIssues(Buffer.from([1, 2, 3, 4, 5])) !== null);
check('icon.ico: valid ICO container', icoIssues(ico) === null, icoIssues(ico) ?? '');
const icoCount = ico.readUInt16LE(4);
const icoSizes = [];
for (let i = 0; i < icoCount; i++) {
  const w = ico[6 + i * 16];
  icoSizes.push(w === 0 ? 256 : w);
}
check('icon.ico: 7 entries covering 16..256 px', icoCount === 7 && JSON.stringify([...icoSizes].sort((a, b) => a - b)) === JSON.stringify([16, 24, 32, 48, 64, 128, 256]), JSON.stringify(icoSizes));

function icnsIssues(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x69636e73) return 'bad magic';
  if (buf.readUInt32BE(4) !== buf.length) return 'size field != file length';
  const types = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off + 4);
    if (len < 8 || off + len > buf.length) return `bad entry at ${off}`;
    types.push(buf.toString('ascii', off, off + 4));
    off += len;
  }
  if (off !== buf.length) return 'trailing bytes';
  return types.length ? null : 'no entries';
}
const icns = readFileSync(join(root, 'build/icon.icns'));
check('icon.icns: positive control - the validator rejects a garbage buffer', icnsIssues(Buffer.from('not an icns file at all!!')) !== null);
const icnsTypes = [];
{
  let off = 8;
  while (off + 8 <= icns.length) {
    const len = icns.readUInt32BE(off + 4);
    if (len < 8 || off + len > icns.length) break;
    icnsTypes.push(icns.toString('ascii', off, off + 4));
    off += len;
  }
}
check('icon.icns: valid container with ic07/ic08/ic09/ic10 entries', icnsIssues(icns) === null && ['ic07', 'ic08', 'ic09', 'ic10'].every((t) => icnsTypes.includes(t)), icnsTypes.join(','));

// ---- R04: packaging scripts and targets ----
function pkgIssues(pkg) {
  const issues = [];
  const targetsOf = (list) => (list ?? []).map((t) => (typeof t === 'string' ? { target: t, arch: null } : t));
  const has = (list, name, arch = null) => targetsOf(list).some((t) => t.target === name && (!arch || (t.arch ?? []).includes(arch)));
  for (const os of ['linux', 'win', 'mac']) {
    const script = pkg.scripts?.[`dist:${os}`] ?? '';
    if (!new RegExp(`electron-builder --${os}\\b`).test(script)) issues.push(`dist:${os} script missing`);
    else if (!/--publish never/.test(script)) issues.push(`dist:${os} may publish (needs --publish never)`);
  }
  for (const t of ['AppImage', 'tar.gz', 'deb']) if (!has(pkg.build?.linux?.target, t)) issues.push(`linux target lacks ${t}`);
  for (const t of ['nsis', 'zip']) if (!has(pkg.build?.win?.target, t, 'x64')) issues.push(`win target lacks ${t} x64`);
  if (!String(pkg.build?.win?.icon ?? '').endsWith('icon.ico')) issues.push('win icon is not icon.ico');
  for (const t of ['dmg', 'zip']) for (const a of ['arm64', 'x64']) if (!has(pkg.build?.mac?.target, t, a)) issues.push(`mac target lacks ${t} ${a}`);
  if (!String(pkg.build?.mac?.icon ?? '').endsWith('icon.icns')) issues.push('mac icon is not icon.icns');
  if (pkg.build?.mac?.hardenedRuntime !== true) issues.push('mac hardenedRuntime is not on');
  if (pkg.build?.mac?.entitlements !== 'build/entitlements.mac.plist') issues.push('mac entitlements file not set');
  if (pkg.build?.mac?.entitlementsInherit !== 'build/entitlements.mac.inherit.plist') issues.push('mac entitlementsInherit file not set');
  // ad-hoc or Developer ID is decided by the release workflow, never pinned here
  if ('identity' in (pkg.build?.mac ?? {})) issues.push('mac identity must not be pinned in package.json');
  if (pkg.dependencies && Object.keys(pkg.dependencies).length) issues.push('package.json has runtime dependencies');
  return issues;
}
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
check('package.json: positive control - issues ARE detected in an empty fake package', pkgIssues({ scripts: {}, build: {} }).length >= 15, String(pkgIssues({ scripts: {}, build: {} }).length));
const pkgFound = pkgIssues(pkg);
check('package.json: dist scripts (--publish never) + Linux/Windows/macOS targets and archs + icons + hardened runtime configured', pkgFound.length === 0, pkgFound.join('; '));

// ---- R05: README content ----
function readmeIssues(text) {
  const issues = [];
  for (const h of ['## Features', '## Quickstart', '## Building for each OS', '## Architecture']) {
    if (!text.includes(h)) issues.push(`missing ${h}`);
  }
  for (const m of ['Ollama', 'llama.cpp', 'LM Studio']) {
    if (!text.includes(m)) issues.push(`missing ${m}`);
  }
  if (!/unsigned/i.test(text)) issues.push('missing unsigned-build notes');
  return issues;
}
// row 61: the detailed developer README moved to docs/DEVELOPMENT.md (the
// repository README.md is now the public overview, checked in R09 below)
const readme = readFileSync(join(root, 'docs/DEVELOPMENT.md'), 'utf8');
check('README: positive control - missing sections ARE detected in a stub readme', readmeIssues('# stub').length >= 5, String(readmeIssues('# stub').length));
const readmeFound = readmeIssues(readme);
check('docs/DEVELOPMENT.md: sections + providers + unsigned notes present', readmeFound.length === 0, readmeFound.join('; '));

// ---- R05b: README M5D content (row 16: features, scripts table, Runtime verification) ----
function readmeM5dIssues(text) {
  const issues = [];
  // Features: thinking controls, per-model configuration, sampling, turn budget
  for (const m of ['Thinking controls', 'Per-model configuration', 'reasoning_effort', 'agent turn tokens', 'sampling fields']) {
    if (!text.includes(m)) issues.push(`missing feature note: ${m}`);
  }
  // Scripts table: the five entries row 16 named as missing
  for (const m of ['test-model-config.mjs', 'test-model-settings.mjs', 'test-runtime-harness.mjs', 'test-sidebar-width.mjs', 'npm run test:runtime']) {
    if (!text.includes(m)) issues.push(`missing scripts-table entry: ${m}`);
  }
  // Runtime verification section: hidden mode, private HOME, own processes only;
  // the pre-row-30 claims (stops every purr, rewrites the real profile) are gone.
  if (!text.includes('PURR_TEST_HIDDEN=1')) issues.push('runtime section lacks PURR_TEST_HIDDEN=1');
  if (!text.includes('stops only the processes it spawned')) issues.push('runtime section lacks the own-processes-only claim');
  if (text.includes('stops every running purr')) issues.push('runtime section still claims it stops every running purr');
  if (text.includes('$HOME/.config/purr/purr-data.json')) issues.push('runtime section still claims it rewrites the real profile');
  return issues;
}
check('README M5D: positive control - a stub readme IS detected', readmeM5dIssues('# stub').length >= 10, String(readmeM5dIssues('# stub').length));
const m5dFound = readmeM5dIssues(readme);
check('docs/DEVELOPMENT.md: M5D features, scripts-table entries and runtime-section facts present', m5dFound.length === 0, m5dFound.join('; '));

// ---- R05c: README M5C content (row 12: features, scripts table, runtime section, privacy) ----
function readmeM5cIssues(text) {
  const issues = [];
  // Features: one bullet per merged M5C feature, named by the row
  for (const m of ['Conversation history', 'Deterministic context compaction', 'Session summary and run notes', 'Dynamic plan and self-verification', 'Undo changes', 'Web search']) {
    if (!text.includes(m)) issues.push(`missing feature bullet: ${m}`);
  }
  // The M5C details the row names: summary controls, plan tool, search tool and setting
  for (const m of ['Compact', 'Clear summary', 'update_plan', 'web_search', 'searchEndpoint', 'DuckDuckGo Lite']) {
    if (!text.includes(m)) issues.push(`missing M5C detail: ${m}`);
  }
  // The tool set grew from twelve to fourteen with rows 09 and 11
  if (!text.includes('tool set of fourteen')) issues.push('features do not say a tool set of fourteen');
  // Scripts table: the entry the row named as missing
  if (!text.includes('test-continuity.mjs')) issues.push('scripts table lacks test-continuity.mjs');
  // Runtime section: the M5C V-checks and the search fake
  if (!text.includes('V17-V23')) issues.push('scripts table lacks the M5C V17-V23 runtime checks');
  if (!text.includes('fake-search-server.mjs')) issues.push('runtime section lacks fake-search-server.mjs');
  // Privacy: the two network exceptions as the owner\'s standing rule states them, and the
  // pre-row-11 absolute claim ("Nothing leaves the machine: no analytics") is gone.
  if (!/fetch_url` reaches exactly the URL the model asked for/.test(text)) issues.push('privacy section lacks the fetch_url exception');
  if (!/web_search` reaches DuckDuckGo Lite/.test(text)) issues.push('privacy section lacks the web_search exception');
  if (text.includes('Nothing leaves the machine: no analytics')) issues.push('privacy section still makes the pre-row-11 absolute claim');
  return issues;
}
check('README M5C: positive control - a stub readme IS detected', readmeM5cIssues('# stub').length >= 15, String(readmeM5cIssues('# stub').length));
const m5cFound = readmeM5cIssues(readme);
check('docs/DEVELOPMENT.md: M5C features, scripts-table entry, runtime and privacy facts present', m5cFound.length === 0, m5cFound.join('; '));

// ---- R05d: README M5E content (row 22: setup wizard, engines and models) ----
function readmeM5eIssues(text) {
  const issues = [];
  // Features: the two M5E bullets
  for (const m of ['First-run setup wizard', 'Engines & models manager']) {
    if (!text.includes(m)) issues.push(`missing feature bullet: ${m}`);
  }
  // The wizard/manager facts the row names
  for (const m of ['SHA-256', 'Strata', 'Basalt', 'vLLM', 'Keep engines running after purr quits', 'Hugging Face']) {
    if (!text.includes(m)) issues.push(`missing M5E detail: ${m}`);
  }
  // Scripts table: the two setup entries
  for (const m of ['test-setup.mjs', 'test-setup-ui.mjs']) {
    if (!text.includes(m)) issues.push(`missing scripts-table entry: ${m}`);
  }
  // Runtime: the M5E V-checks and the setup fake server
  if (!text.includes('V31-V35')) issues.push('README lacks the M5E V31-V35 runtime checks');
  if (!text.includes('fake-setup-server.mjs')) issues.push('runtime section lacks fake-setup-server.mjs');
  // Architecture: the setup module
  if (!text.includes('src/main/domains/setup/internal/')) issues.push('architecture block lacks src/main/domains/setup/internal/');
  // Privacy: the user-started downloads from the allowlisted sources
  if (!text.includes('allowlisted sources')) issues.push('privacy section lacks the setup-download exception');
  // Review 1 (row 22): the downloads the engines' own tools make are outside purr's allowlist and
  // hash check (plan §6: the Ollama registry; installers.ts: vLLM through uv, the Strata installer),
  // so the privacy section must name them instead of claiming every file comes from the allowlist.
  const privacy = (text.split(/^## Privacy\s*$/m)[1] ?? '').split(/^## /m)[0];
  for (const m of ['Ollama registry', 'PyPI', 'Strata installer']) {
    if (!privacy.includes(m)) issues.push(`privacy section does not name the engine-side download: ${m}`);
  }
  return issues;
}
check('README M5E: positive control - a stub readme IS detected', readmeM5eIssues('# stub').length >= 10, String(readmeM5eIssues('# stub').length));
const m5eFound = readmeM5eIssues(readme);
check('docs/DEVELOPMENT.md: M5E features, scripts-table entries, runtime and privacy facts present', m5eFound.length === 0, m5eFound.join('; '));

// ---- R06: .gitignore coverage ----
function gitignoreIssues(text) {
  const lines = text.split('\n').map((l) => l.trim());
  const issues = [];
  for (const entry of ['node_modules/', 'out/', 'release/', 'tests/fixtures/']) {
    if (!lines.includes(entry)) issues.push(`missing ${entry}`);
  }
  return issues;
}
const gi = readFileSync(join(root, '.gitignore'), 'utf8');
check('.gitignore: positive control - missing entries ARE detected in a stub', gitignoreIssues('*.log').length === 4, String(gitignoreIssues('*.log').length));
const giFound = gitignoreIssues(gi);
check('.gitignore: covers node_modules/, out/, release/, tests/fixtures/', giFound.length === 0, giFound.join('; '));

// ---- R09 (row 61): the public release files ----
// The public README, the MIT licence, the package metadata, the macOS
// entitlements and the release workflow. Every validator gets a stub that it
// must reject (positive control).
function publicReadmeIssues(text) {
  const issues = [];
  for (const h of ['## Features', '## Install', '### Linux', '### Windows', '### macOS', '## Build from source', '## Zero runtime dependencies', '## Privacy', '## Trademarks', '## License']) {
    if (!text.includes(h)) issues.push(`missing ${h}`);
  }
  for (const m of ['AppImage', 'tar.gz', '.deb', 'setup.exe', 'win-x64.zip', 'mac-arm64.dmg', 'mac-x64.dmg', 'SmartScreen', 'Run anyway', 'Gatekeeper', 'xattr -dr com.apple.quarantine']) {
    if (!text.includes(m)) issues.push(`install notes lack ${m}`);
  }
  if (!text.includes('https://github.com/axiads/purr/releases')) issues.push('no link to the Releases page');
  if (!text.includes('https://purr.axiads.com/')) issues.push('no link to the website');
  if (!/Built by \[Axiads\]\(https:\/\/axiads\.com\)/.test(text)) issues.push("no 'Built by Axiads' line linking https://axiads.com");
  if (!/trademarks of\s+their owners; purr is not affiliated/.test(text)) issues.push('no trademarks line');
  if (!/unless you connect a cloud API/.test(text)) issues.push('privacy section lacks the local-unless-cloud statement');
  if (/[\u2013\u2014]/.test(text)) issues.push('en or em dash in the README');
  return issues;
}
const publicReadme = readFileSync(join(root, 'README.md'), 'utf8');
check('public README: positive control - a stub readme IS detected', publicReadmeIssues('# stub \u2014').length >= 20, String(publicReadmeIssues('# stub \u2014').length));
const publicFound = publicReadmeIssues(publicReadme);
check('README.md: public sections, per-platform install with SmartScreen/Gatekeeper notes, links, trademarks, Built by Axiads', publicFound.length === 0, publicFound.join('; '));

function licenseIssues(text, holder) {
  const issues = [];
  if (!/^MIT License\n/.test(text)) issues.push('not the MIT licence');
  if (!text.includes(`Copyright (c) 2026 ${holder}`)) issues.push('copyright line does not name the package.json author');
  if (!text.includes('THE SOFTWARE IS PROVIDED "AS IS"')) issues.push('licence text incomplete');
  return issues;
}
const licenseText = existsSync(join(root, 'LICENSE')) ? readFileSync(join(root, 'LICENSE'), 'utf8') : '';
check('LICENSE: positive control - a stub licence IS detected', licenseIssues('Apache', 'x').length === 3);
const licFound = licenseIssues(licenseText, pkg.author);
check('LICENSE: MIT, held by the package.json author', licFound.length === 0 && pkg.license === 'MIT' && typeof pkg.author === 'string' && pkg.author.length > 0, licFound.join('; '));

function metaIssues(p) {
  const issues = [];
  if (!/Linux/.test(p.description ?? '') || !/Windows/.test(p.description ?? '') || !/macOS/.test(p.description ?? '')) issues.push('description is not cross-platform');
  if (p.homepage !== 'https://purr.axiads.com/') issues.push('homepage is not the website');
  if (p.repository?.url !== 'git+https://github.com/axiads/purr.git') issues.push('repository url');
  if (p.bugs?.url !== 'https://github.com/axiads/purr/issues') issues.push('bugs url');
  if (p.build?.linux?.maintainer !== p.author) issues.push('linux maintainer differs from the author');
  return issues;
}
check('package.json metadata: positive control - an empty package IS detected', metaIssues({ author: 'x', build: {} }).length === 5);
const metaFound = metaIssues(pkg);
check('package.json: cross-platform description, website, repository, bugs, maintainer', metaFound.length === 0, metaFound.join('; '));

function entitlementIssues(text) {
  const issues = [];
  if (!/^<\?xml[\s\S]*<plist version="1\.0">[\s\S]*<\/plist>\s*$/.test(text)) issues.push('not a plist');
  for (const k of ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.allow-unsigned-executable-memory', 'com.apple.security.cs.disable-library-validation']) {
    if (!new RegExp(`<key>${k.replace(/\./g, '\\.')}</key>\\s*<true/>`).test(text)) issues.push(`lacks ${k}`);
  }
  return issues;
}
check('entitlements: positive control - a stub plist IS detected', entitlementIssues('<plist/>').length === 4);
for (const f of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
  const found = existsSync(join(root, f)) ? entitlementIssues(readFileSync(join(root, f), 'utf8')) : ['missing'];
  check(`${f}: Electron hardened-runtime entitlements (JIT, unsigned executable memory, library validation off for ad-hoc)`, found.length === 0, found.join('; '));
}

function workflowIssues(text) {
  const issues = [];
  if (!/tags:\s*\n\s*- 'v\*\.\*\.\*'/.test(text)) issues.push('no v*.*.* tag trigger');
  if (!/workflow_dispatch:/.test(text)) issues.push('no manual trigger');
  if (!/os: \[ubuntu-latest, windows-latest, macos-15-intel\]/.test(text)) issues.push('matrix is not ubuntu/windows/macos-15-intel');
  if (!/if: \$\{\{ !cancelled\(\) && needs\.test\.result == 'success' && startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}/.test(text)) issues.push('the draft release must run even when one platform failed, and never after a failed gate');
  if (!/needs: \[build, test\]/.test(text)) issues.push('the draft release must wait for the build and test jobs');
  // Electron 45 has no postinstall: the binary the unit gates launch comes from an explicit install step
  for (const step of ['npm ci', 'node node_modules/electron/install.js', 'npm run typecheck', 'npm run build', 'node scripts/run-unit-gates.mjs', 'electron-builder --linux --publish never', 'electron-builder --win --publish never', 'electron-builder --mac --publish never']) {
    if (!text.includes(step)) issues.push(`missing step: ${step}`);
  }
  if (/test:runtime|verify-runtime/.test(text)) issues.push('runs the long runtime suite');
  // row 78: the cross-platform gate runs (and blocks) on Windows and macOS too
  if (!/- name: Cross-platform gate \(Windows, macOS\)\n\s+if: runner\.os != 'Linux'\n\s+run: node scripts\/test-cross-platform\.mjs/.test(text)) issues.push('the cross-platform gate does not run on Windows and macOS');
  if (!/--draft/.test(text)) issues.push('the release is not a draft');
  // every action is pinned to a major version
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  if (uses.length === 0) issues.push('no actions used');
  for (const u of uses) if (!/^[\w.-]+\/[\w.-]+@v\d+$/.test(u)) issues.push(`action not pinned to a major: ${u}`);
  // secrets only through secrets.*, never echoed
  for (const name of ['MAC_CSC_LINK', 'MAC_CSC_KEY_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD']) {
    if (!text.includes(`\${{ secrets.${name} }}`)) issues.push(`secret ${name} not read from secrets.*`);
  }
  if (/echo[^\n]*\$\{?(CSC_|WIN_CSC_|APPLE_|MAC_)/.test(text)) issues.push('a secret value is echoed');
  if (/set -x/.test(text)) issues.push('set -x would print secrets');
  // the two trailer phrases are assembled, so this file does not carry them itself
  const trailer = new RegExp([['Co', 'Authored', 'By'].join('-'), ['Generated', 'with', 'Claude'].join(' ')].join('|'), 'i');
  if (trailer.test(text)) issues.push('attribution trailer');
  if (/[\u2013\u2014]/.test(text)) issues.push('en or em dash');
  return issues;
}
const wfPath = join(root, '.github/workflows/release.yml');
const wf = existsSync(wfPath) ? readFileSync(wfPath, 'utf8') : '';
check('release workflow: positive control - a stub workflow IS detected', workflowIssues('uses: actions/checkout@main\necho $CSC_LINK\n').length >= 20, String(workflowIssues('uses: actions/checkout@main\necho $CSC_LINK\n').length));
const wfFound = workflowIssues(wf);
check('.github/workflows/release.yml: tag + manual triggers, 3-OS matrix, gates, packaging, draft release, pinned actions, secrets only via secrets.*', wfFound.length === 0, wfFound.join('; '));
check('run-unit-gates.mjs: exists and does not run the runtime suite', existsSync(join(root, 'scripts/run-unit-gates.mjs')) && !/verify-runtime|test:runtime'/.test(readFileSync(join(root, 'scripts/run-unit-gates.mjs'), 'utf8').split('export const UNIT_GATES')[1] ?? 'verify-runtime'));

// ---- R08: build artifacts (release/ is gitignored; skipped on a fresh clone) ----
// row 30 trigger predicate: true only for the dir-target output of
// `npm run test:runtime`; positive control below proves it does NOT swallow a
// fuller dist build directory.
function dirTargetOnlyNames(names) {
  return names.every((n) => n === 'linux-unpacked' || n === 'builder-debug.yml');
}
check('release predicate: positive control - a dir-only list IS the dir-target output',
  dirTargetOnlyNames(['linux-unpacked', 'builder-debug.yml']) === true && dirTargetOnlyNames(['linux-unpacked']) === true);
check('release predicate: positive control - a fuller dist build list is NOT dir-only',
  dirTargetOnlyNames(['linux-unpacked', 'purr-0.4.0.AppImage']) === false && dirTargetOnlyNames(['purr_0.4.0_amd64.deb']) === false);
const relDir = join(root, 'release');
if (!existsSync(relDir)) {
  skip('release artifacts', 'release/ absent (build outputs are gitignored)');
} else {
  const names = readdirSync(relDir);
  // row 30: `npm run test:runtime` is a gate of every package and builds only
  // the dir target, so release/ then legitimately holds linux-unpacked (+
  // electron-builder's builder-debug.yml) and no dist artifacts. That is not a
  // full dist build; the artifact checks below apply only when more than the
  // dir output is present (their assertions are unchanged).
  const dirTargetOnly = dirTargetOnlyNames(names);
  if (dirTargetOnly) {
    skip('release artifacts', 'release/ holds only the dir-target output of npm run test:runtime (row 30)');
  } else {
    check('release/: AppImage artifact present', names.some((f) => /^purr-.*\.AppImage$/.test(f)));
    check('release/: deb artifact present', names.some((f) => /^purr_.*\.deb$/.test(f)));
    check('release/: mac zip artifact present', names.some((f) => /^purr-.*-mac(-(arm64|x64))?\.zip$/.test(f)));
  }
}

console.log(`RESULT: ${passed} passed, ${failures} failed, ${skipped} skipped`);
console.log(failures === 0 ? 'ALL_PACKAGING_TESTS_PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);