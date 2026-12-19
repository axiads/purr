#!/usr/bin/env node
// README screenshots: real captures of the built app with seeded demo data.
//
// Usage (from the repository root, Linux):
//   npm run build
//   node scripts/readme-screenshots.mjs [--out <dir>] [--app <packaged binary>]
//
// The script builds nothing itself. It starts the app built in out/ (or the
// packaged binary given with --app) in the hidden test mode
// (PURR_TEST_HIDDEN=1) with a temporary HOME and user-data dir it creates
// under the OS temp dir and removes at the end, so no real profile is ever
// read or written. On Linux the window renders on Chromium's headless Ozone
// platform: nothing appears on screen. The only model is a scripted fake
// OpenAI-compatible server inside this process, on an ephemeral 127.0.0.1
// port; the default engine ports (11434, 1234, 8080) are mapped to a closed
// ephemeral port, so nothing outside this run is contacted. The demo data is
// made up: a tiny Astro-like site in the temporary HOME, example.com names.
//
// Every scene is driven through the real UI over the Chrome DevTools
// Protocol (type a prompt, press Send, open files, open the canvas, open
// Settings) and captured with Page.captureScreenshot at 1600x1000. The PNGs
// are recompressed losslessly with node:zlib (no dependency). A scene whose
// expected view does not appear is reported as FAIL and its PNG is not
// written; the exit code is 1 when any scene failed.
//
// Output (default docs/assets/screenshots/): coding-agent.png,
// coding-agent-diff.png, chat.png, chat-light.png, canvas.png, chart.png,
// connections.png.
//
// The README demo GIF (same harness, same demo project):
//   npm run build
//   node scripts/readme-screenshots.mjs --gif [--out <file.gif>] [--app <packaged binary>]
//
// --gif records one story instead of the screenshots: the prompt is typed in
// the acme-landing project, the run card goes through its phases (Reading
// your request..., Writing... with the live tok/s, the plan steps), the agent
// writes public/launch.html, Files changed appears and the page opens in the
// canvas with its live preview. The fake model streams at a believable pace;
// the frames are grabbed with Page.captureScreenshot (about 10 per second,
// scaled to 960 px wide) into a temporary dir, idle stretches are played
// faster, and ffmpeg encodes the GIF with a generated palette (palettegen +
// paletteuse). ffmpeg is a build-machine tool only (like ImageMagick for the
// icons), never a dependency of the app. Default output: docs/assets/demo.gif.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, userInfo } from 'node:os';
import { spawnSync } from 'node:child_process';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import { appEnv, createPrivateHome, createProcessTracker, pickFreePort, removePrivateHome } from './runtime-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const GIF = argv.includes('--gif');
const OUT_DIR = resolve(argValue('--out') ?? join(ROOT, 'docs/assets/screenshots'));
const GIF_OUT = resolve(argValue('--out') ?? join(ROOT, 'docs/assets/demo.gif'));
const APP_BIN = argValue('--app') ? resolve(argValue('--app')) : null;
// the GIF uses a smaller window, scaled to 960 px wide, so the text stays legible
const WIDTH = GIF ? 1280 : 1600;
const HEIGHT = GIF ? 800 : 1000;
const GIF_SCALE = 0.75;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- the scripted demo model ---------------- */

const MODEL_ID = 'qwen2.5-coder-7b-instruct';

const PROMPTS = {
  chat: 'Compare SQLite, PostgreSQL and DuckDB for a small analytics app, then show a minimal Node.js example.',
  code: 'Add a pricing section with three plans to the home page.',
  artifact: 'Make a one-page landing page for a neighbourhood coffee shop.',
  chart: 'Chart the monthly visitors of example.com for the first half of the year.',
  gif: 'Make a launch page for the Acme beta in public/launch.html.',
};

const CHAT_ANSWER = [
  'Short version: **SQLite** for a single user, **PostgreSQL** when several people write at once, **DuckDB** when the work is mostly aggregations over large files.',
  '',
  '| | SQLite | PostgreSQL | DuckDB |',
  '| --- | --- | --- | --- |',
  '| Setup | a single file | a server process | a single file |',
  '| Concurrent writers | one at a time | many | one at a time |',
  '| Best at | app storage | transactions, many users | analytics, columnar scans |',
  '| Reads CSV / Parquet directly | no | with extensions | yes |',
  '',
  'A minimal example with SQLite, using the module built into Node.js 22:',
  '',
  '```js',
  "import { DatabaseSync } from 'node:sqlite';",
  '',
  "const db = new DatabaseSync('analytics.db');",
  "db.exec('CREATE TABLE IF NOT EXISTS visits (day TEXT, page TEXT, views INTEGER)');",
  '',
  "const insert = db.prepare('INSERT INTO visits VALUES (?, ?, ?)');",
  "insert.run('2026-06-01', '/pricing', 412);",
  '',
  "const top = db.prepare('SELECT page, SUM(views) AS total FROM visits GROUP BY page ORDER BY total DESC');",
  'console.table(top.all());',
  '```',
  '',
  'Start with SQLite; move the reporting queries to DuckDB once the data outgrows it.',
].join('\n');

const ARTIFACT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Corner Beans</title>
<style>
  :root { --ink: #2b211b; --cream: #f6efe6; --accent: #c0663b; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Georgia, 'Times New Roman', serif; color: var(--ink); background: var(--cream); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 22px 48px; }
  header b { font-size: 22px; letter-spacing: .5px; }
  nav a { margin-left: 22px; color: var(--ink); text-decoration: none; font-family: system-ui, sans-serif; font-size: 14px; }
  .hero { padding: 64px 48px 56px; background: linear-gradient(135deg, #3a2a20, #6b4430); color: var(--cream); }
  .hero h1 { font-size: 46px; margin: 0 0 12px; max-width: 560px; line-height: 1.1; }
  .hero p { font-family: system-ui, sans-serif; font-size: 17px; max-width: 480px; opacity: .9; }
  .btn { display: inline-block; margin-top: 18px; padding: 12px 22px; border-radius: 999px; background: var(--accent); color: #fff; font-family: system-ui, sans-serif; text-decoration: none; }
  .menu { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; padding: 40px 48px; }
  .card { background: #fff; border-radius: 14px; padding: 20px; box-shadow: 0 6px 18px rgba(43,33,27,.08); }
  .card h3 { margin: 0 0 6px; }
  .card p { margin: 0; font-family: system-ui, sans-serif; font-size: 14px; color: #6d5d52; }
  .price { float: right; color: var(--accent); font-family: system-ui, sans-serif; }
  footer { padding: 18px 48px 32px; font-family: system-ui, sans-serif; font-size: 13px; color: #6d5d52; }
</style>
</head>
<body>
  <header><b>Corner Beans</b><nav><a href="#">Menu</a><a href="#">Visit</a><a href="#">About</a></nav></header>
  <section class="hero">
    <h1>Small batch coffee, roasted around the corner.</h1>
    <p>Fresh pastries every morning, a quiet table in the afternoon, and beans to take home.</p>
    <a class="btn" href="#">See the menu</a>
  </section>
  <section class="menu">
    <div class="card"><h3>Flat white <span class="price">3.40</span></h3><p>Double ristretto, silky milk.</p></div>
    <div class="card"><h3>Pour over <span class="price">4.10</span></h3><p>Single origin, brewed to order.</p></div>
    <div class="card"><h3>Cardamom bun <span class="price">2.90</span></h3><p>Baked in house before 8 am.</p></div>
  </section>
  <footer>Open daily 7:00 to 18:00 &middot; hello@example.com</footer>
</body>
</html>`;

const ARTIFACT_ANSWER = [
  'Here is a single-file landing page with a hero, a short menu and opening hours. It uses no external assets, so it works offline.',
  '',
  '```artifact html Corner Beans landing page',
  ARTIFACT_HTML,
  '```',
  '',
  'Change the colours in `:root` to match your brand.',
].join('\n');

const CHART_ANSWER = [
  'Monthly visitors of example.com, January to June:',
  '',
  '```chart',
  JSON.stringify({
    type: 'bar',
    title: 'Monthly visitors, example.com',
    labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
    series: [
      { name: 'Visitors', values: [8200, 9100, 11800, 12400, 14900, 17300] },
      { name: 'Returning', values: [2100, 2600, 3400, 3900, 4700, 5600] },
    ],
  }),
  '```',
  '',
  'Traffic doubled over the half year; the biggest jump came in March, after the pricing page went live.',
].join('\n');

const PRICING_ASTRO = `---
const plans = [
  { name: 'Starter', price: 0, features: ['1 project', 'Community support'] },
  { name: 'Team', price: 19, features: ['10 projects', 'Shared workspaces', 'Email support'] },
  { name: 'Business', price: 49, features: ['Unlimited projects', 'SSO', 'Priority support'] },
];
---
<section class="pricing" id="pricing">
  <h2>Simple pricing</h2>
  <div class="plans">
    {plans.map((plan) => (
      <article class="plan">
        <h3>{plan.name}</h3>
        <p class="price">{plan.price === 0 ? 'Free' : \`$\${plan.price}/month\`}</p>
        <ul>{plan.features.map((f) => <li>{f}</li>)}</ul>
      </article>
    ))}
  </div>
</section>

<style>
  .pricing { padding: 4rem 1.5rem; text-align: center; }
  .plans { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.5rem; }
  .plan { border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.5rem; }
  .price { font-size: 1.75rem; font-weight: 700; }
</style>
`;

const CODE_ANSWER = [
  'Added a pricing section with three plans to the home page.',
  '',
  '- New component `src/components/Pricing.astro` with the Starter, Team and Business plans.',
  '- `src/pages/index.astro` imports it and renders it after the features.',
  '- Checked: `npm test` passes; the page renders `<Pricing />` and the component lists all three plans.',
].join('\n');

/** The demo project the coding-agent scene works on (made-up content). */
const DEMO_FILES = {
  'package.json': JSON.stringify({ name: 'acme-landing', version: '0.1.0', private: true, type: 'module', scripts: { dev: 'astro dev', build: 'astro build', test: 'node --test' } }, null, 2) + '\n',
  // a real, offline check the scene runs last (node --test, no dependency):
  // the agent's verification rule counts it, so the answer carries no warning
  'tests/pricing.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n\ntest('the home page renders the pricing section', () => {\n  const page = readFileSync('src/pages/index.astro', 'utf8');\n  assert.match(page, /<Pricing \\/>/);\n  const plans = readFileSync('src/components/Pricing.astro', 'utf8').match(/name: '/g) ?? [];\n  assert.equal(plans.length, 3);\n});\n",
  'astro.config.mjs': "import { defineConfig } from 'astro/config';\n\nexport default defineConfig({\n  site: 'https://www.example.com',\n});\n",
  'README.md': '# acme-landing\n\nThe marketing site of Acme, built with Astro.\n\n```sh\nnpm run dev\n```\n',
  'src/layouts/Layout.astro': '---\nconst { title } = Astro.props;\n---\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <title>{title}</title>\n  </head>\n  <body>\n    <slot />\n  </body>\n</html>\n',
  'src/components/Hero.astro': '<section class="hero">\n  <h1>Ship your landing page today</h1>\n  <p>Acme turns a Markdown file into a fast, accessible website.</p>\n  <a class="cta" href="#pricing">See pricing</a>\n</section>\n',
  'src/components/Features.astro': "---\nconst features = ['Fast by default', 'Accessible components', 'Deploy anywhere'];\n---\n<section class=\"features\">\n  <ul>{features.map((f) => <li>{f}</li>)}</ul>\n</section>\n",
  'src/pages/index.astro': "---\nimport Layout from '../layouts/Layout.astro';\nimport Hero from '../components/Hero.astro';\nimport Features from '../components/Features.astro';\n---\n<Layout title=\"Acme\">\n  <main>\n    <Hero />\n    <Features />\n  </main>\n</Layout>\n",
  'public/favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#14b8a6"/></svg>\n',
};

/** The coding-agent scene: one scripted reply per assistant turn. */
function codeTurn(turn) {
  const call = (tool, args) => JSON.stringify({ tool, args });
  switch (turn) {
    case 0: return call('list_files', { depth: 2 });
    case 1: return call('read_document', { path: 'src/pages/index.astro' });
    case 2: return call('write_file', { path: 'src/components/Pricing.astro', content: PRICING_ASTRO });
    case 3: return call('edit_file', {
      path: 'src/pages/index.astro',
      oldText: "import Features from '../components/Features.astro';",
      newText: "import Features from '../components/Features.astro';\nimport Pricing from '../components/Pricing.astro';",
    });
    case 4: return call('edit_file', { path: 'src/pages/index.astro', oldText: '    <Features />', newText: '    <Features />\n    <Pricing />' });
    case 5: return call('read_document', { path: 'src/pages/index.astro' });
    case 6: return call('run_shell', { command: 'npm test' });
    default: return JSON.stringify({ answer: CODE_ANSWER });
  }
}

const LAUNCH_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Acme beta</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; color: #e6fffb; background: #0b1f24; }
  header { display: flex; justify-content: space-between; padding: 20px 40px; }
  header b { font-size: 20px; }
  .hero { padding: 56px 40px; background: linear-gradient(135deg, #0f766e, #134e4a); }
  .hero h1 { font-size: 42px; margin: 0 0 12px; max-width: 520px; line-height: 1.1; }
  .hero p { font-size: 17px; max-width: 460px; opacity: .85; }
  .btn { display: inline-block; margin-top: 14px; padding: 12px 22px; border-radius: 999px; background: #fbbf24; color: #1f2937; text-decoration: none; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding: 32px 40px; }
  .card { background: #12333a; border-radius: 12px; padding: 18px; }
  .card h3 { margin: 0 0 6px; }
  .card p { margin: 0; font-size: 14px; opacity: .8; }
</style>
</head>
<body>
  <header><b>Acme</b><span>Beta, spring 2027</span></header>
  <section class="hero">
    <h1>Your landing page, live before lunch.</h1>
    <p>Write Markdown, get a fast and accessible site. Join the beta and ship this week.</p>
    <a class="btn" href="#">Join the beta</a>
  </section>
  <section class="grid">
    <div class="card"><h3>Fast</h3><p>Static HTML, no tracking.</p></div>
    <div class="card"><h3>Accessible</h3><p>Checked components.</p></div>
    <div class="card"><h3>Anywhere</h3><p>Deploy to any host.</p></div>
  </section>
</body>
</html>
`;

const GIF_ANSWER = [
  'Added `public/launch.html`: a hero with the call to action and three feature cards, no external assets.',
  '',
  '```artifact html Acme beta launch page',
  LAUNCH_HTML.trimEnd(),
  '```',
].join('\n');

const gifSteps = (states) => JSON.stringify({ tool: 'update_plan', args: { steps: [
  { id: 'p1', label: 'Look at the project', status: states[0] },
  { id: 'p2', label: 'Write the page', status: states[1] },
  { id: 'p3', label: 'Check the result', status: states[2] },
] } });

/** The GIF story: one scripted reply per assistant turn. */
function gifTurn(turn) {
  const call = (tool, args) => JSON.stringify({ tool, args });
  switch (turn) {
    case 0: return gifSteps(['running', 'pending', 'pending']);
    case 1: return call('list_files', { depth: 2 });
    case 2: return gifSteps(['done', 'running', 'pending']);
    case 3: return call('write_file', { path: 'public/launch.html', content: LAUNCH_HTML });
    case 4: return gifSteps(['done', 'done', 'running']);
    case 5: return call('read_file', { path: 'public/launch.html' });
    default: return JSON.stringify({ answer: GIF_ANSWER });
  }
}

/** How a reply streams: first-token delay, characters per chunk, ms between chunks. */
function paceFor(body) {
  const fast = { delay: 350, size: 12, every: 60 };
  if (!GIF) return fast;
  const { text, turns } = currentPrompt(Array.isArray(body.messages) ? body.messages : []);
  if (!text.includes(PROMPTS.gif)) return { delay: 100, size: 400, every: 20 };
  if (turns === 0) return { delay: 2200, size: 4, every: 30 }; // 'Reading your request...'
  if (turns === 3) return { delay: 500, size: 5, every: 30 }; // the file, about 40 tok/s
  if (turns >= 6) return { delay: 400, size: 24, every: 30 }; // the answer
  return { delay: 300, size: 6, every: 30 };
}

const textOf = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p?.text ?? '').join('') : '');

/** The current prompt (the last real user message) and the assistant turns after it. */
function currentPrompt(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = textOf(msgs[i]);
    if (msgs[i].role === 'user' && !c.startsWith('OBSERVATION') && !c.startsWith('VERIFY FIRST') && !c.startsWith('User note while')) {
      return { text: c, turns: msgs.slice(i + 1).filter((x) => x.role === 'assistant').length };
    }
  }
  return { text: '', turns: 0 };
}

function decide(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const sys = msgs.filter((m) => m.role === 'system').map(textOf).join('\n');
  // background requests of the app: memory extraction and run summaries
  if (sys.includes('Reply with a JSON array and nothing else')) return '[]';
  if (sys.includes('Summarize the material below')) return 'The user asked for demo content.';
  // inside the agent loop a final answer travels as {"answer": ...}; a
  // plain chat request gets the Markdown itself
  const agent = Array.isArray(body.tools) || /final answer/i.test(sys);
  const wrap = (md) => (agent ? JSON.stringify({ answer: md }) : md);
  const { text, turns } = currentPrompt(msgs);
  if (text.includes(PROMPTS.gif)) return gifTurn(turns);
  if (text.includes(PROMPTS.code)) return codeTurn(turns);
  if (text.includes(PROMPTS.chat)) return wrap(CHAT_ANSWER);
  if (text.includes(PROMPTS.artifact)) return wrap(ARTIFACT_ANSWER);
  if (text.includes(PROMPTS.chart)) return wrap(CHART_ANSWER);
  return wrap('Sure.');
}

/** The fake OpenAI-compatible server: GET /v1/models, streamed POST /v1/chat/completions. */
function startFakeModel() {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'local' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* answered as an empty request */ }
        res.setHeader('content-type', 'text/event-stream');
        const pace = paceFor(parsed);
        const parts = decide(parsed).match(new RegExp(`[\\s\\S]{1,${pace.size}}`, 'g')) ?? [''];
        const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-demo', object: 'chat.completion.chunk', model: parsed.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        let i = 0;
        let timer = null;
        // a short first-token delay, then about 50 tokens per second (the
        // GIF story paces each turn: paceFor)
        const start = setTimeout(() => {
          timer = setInterval(() => {
            if (i < parts.length) {
              chunk({ content: parts[i++] });
              return;
            }
            clearInterval(timer);
            chunk({}, 'stop');
            res.write('data: [DONE]\n\n');
            res.end();
          }, pace.every);
        }, pace.delay);
        res.on('close', () => { clearTimeout(start); if (timer) clearInterval(timer); });
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

/* ---------------- PNG recompression (node:zlib only) ---------------- */

/** Re-deflates the image data at level 9 in one IDAT and drops the ancillary chunks; lossless. */
function recompressPng(buf) {
  const SIG = buf.subarray(0, 8);
  const chunks = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    chunks.push({ type: buf.toString('latin1', off + 4, off + 8), data: buf.subarray(off + 8, off + 8 + len) });
    off += 12 + len;
  }
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  if (!ihdr || idat.length === 0) return buf;
  const raw = inflateSync(idat);
  const out = deflateSync(raw, { level: 9, memLevel: 9 });
  const mk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const png = Buffer.concat([SIG, mk('IHDR', ihdr.data), mk('IDAT', out), mk('IEND', Buffer.alloc(0))]);
  return png.length < buf.length ? png : buf;
}

/* ---------------- run ---------------- */

const electronCmd = APP_BIN ?? createRequire(import.meta.url)('electron');
if (!APP_BIN && !existsSync(join(ROOT, 'out/main/index.js'))) {
  console.log('FAIL out/main/index.js is missing: run `npm run build` first (or pass --app <packaged binary>)');
  process.exit(1);
}

const home = createPrivateHome('purr-demo-');
const tracker = createProcessTracker();
let fake = null;
process.on('exit', () => {
  tracker.stopAllSync();
  removePrivateHome(home);
});

// the demo project, inside the temporary HOME
const projectDir = join(home, 'projects', 'acme-landing');
for (const [rel, content] of Object.entries(DEMO_FILES)) {
  mkdirSync(dirname(join(projectDir, rel)), { recursive: true });
  writeFileSync(join(projectDir, rel), content);
}

fake = await startFakeModel();
const closedPort = await pickFreePort(); // nothing listens there
const cdpPort = await pickFreePort();
const env = appEnv(home); // PURR_TEST_HIDDEN=1, HOME and XDG_CONFIG_HOME in the temporary home
env.PURR_TEST_PROBE_PORTS = `11434=${closedPort},1234=${fake.port},8080=${closedPort}`;
const closedBase = `http://127.0.0.1:${closedPort}`;
env.PURR_TEST_WIKI_BASE = closedBase;
env.PURR_TEST_GITHUB_SEARCH_BASE = closedBase;
env.PURR_TEST_STACKEXCHANGE_BASE = closedBase;
const appArgs = [
  ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${join(home, 'user-data')}`,
];
tracker.spawnTracked(electronCmd, APP_BIN ? appArgs : [...appArgs, ROOT], { tag: 'app', env, cwd: ROOT });

let failures = 0;
const results = [];
async function finish(code) {
  await tracker.stopTracked();
  fake?.server.close();
  await sleep(300);
  removePrivateHome(home);
  process.exit(code);
}

let page = null;
for (let i = 0; i < 80 && !page; i++) {
  await sleep(500);
  try {
    const list = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
    page = list.find((t) => t.type === 'page') ?? null;
  } catch { /* still starting */ }
}
if (!page) {
  console.log('FAIL the app did not start');
  await finish(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP connect failed')); });
let msgId = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (!msg.id || !pending.has(msg.id)) return;
  const p = pending.get(msg.id);
  pending.delete(msg.id);
  if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
  else p.resolve(msg.result);
};
const send = (method, params = {}, timeoutMs = 60000) => new Promise((resolve, reject) => {
  const id = ++msgId;
  pending.set(id, { resolve, reject });
  setTimeout(() => { if (pending.delete(id)) reject(new Error(`CDP timeout: ${method} ${String(params.expression ?? '').slice(0, 80).replace(/\s+/g, ' ')}`)); }, timeoutMs);
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression, timeoutMs = 60000) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
  return r.result?.value;
};
/** Polls a page expression until it is truthy; resolves its value or null. */
const waitFor = (expression, timeoutMs = 30000) => evalJs(`(async () => {
  const t0 = performance.now();
  while (performance.now() - t0 < ${timeoutMs}) {
    try { const v = (${expression}); if (v) return v; } catch { /* not there yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
})()`, timeoutMs + 10000);

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });

// page helpers (a reload drops them: install() runs again after each one)
const HELPERS = `
globalThis.__demo = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  async type(text) {
    const box = document.querySelector('#composerInput');
    box.focus();
    box.value = text;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btnSend').click();
  },
  async newGeneralSession() {
    const general = [...document.querySelectorAll('#sessionList .s-group-head')].find((h) => !h.dataset.projectId);
    general?.click();
    await __demo.sleep(300);
    document.querySelector('#btnNewSession').click();
    await __demo.sleep(500);
  },
};
true`;
const install = () => evalJs(HELPERS);

async function bootReady() {
  await install();
  return waitFor(`((document.querySelector('#modelPill')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).includes(${JSON.stringify(MODEL_ID)}) && document.querySelector('#composerInput')`, 40000);
}

/** Clean frame before a capture: no focus ring, no toast, no hover. */
async function settle() {
  await waitFor(`document.querySelectorAll('#toasts > *').length === 0`, 8000);
  await evalJs(`(() => { document.activeElement?.blur?.(); document.querySelectorAll('#toasts > *').forEach((t) => t.remove()); return true; })()`);
  await sleep(600);
}

const realUser = userInfo().username;
const realHome = process.env.HOME ?? '';
/** Captures one PNG after checking the page shows no personal data. */
async function capture(name, ok, detail = '') {
  if (!ok) {
    failures++;
    const seen = await evalJs(`(document.querySelector('#messages')?.innerText ?? '').replace(/\\s+/g, ' ').slice(-300)`, 5000).catch(() => '');
    console.log(`FAIL ${name}: the expected view did not appear ${detail} :: the chat shows: ${seen}`);
    return;
  }
  await settle();
  const text = await evalJs(`document.body.innerText + ' ' + [...document.querySelectorAll('[title]')].map((e) => e.title).join(' ')`);
  const leaks = [];
  if (realHome && realHome !== '/' && text.includes(realHome)) leaks.push('the real HOME path');
  if (realUser && realUser.length > 2 && new RegExp(`\\b${realUser}\\b`, 'i').test(text)) leaks.push('the user name');
  if (leaks.length) {
    failures++;
    console.log(`FAIL ${name}: the page shows ${leaks.join(' and ')}`);
    return;
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const png = recompressPng(Buffer.from(shot.data, 'base64'));
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, name), png);
  results.push({ name, bytes: png.length });
  console.log(`PASS ${name} (${Math.round(png.length / 1024)} KB)`);
}

async function setSettings(patch) {
  return evalJs(`(async () => { const s = await window.purr.settings.get(); await window.purr.settings.set({ ...s, ...${JSON.stringify(patch)} }); return true; })()`);
}

/** Reloads the page (a settings change such as the panel width applies at boot) and waits for the app. */
async function reload() {
  await send('Page.reload', {});
  await sleep(500);
  for (let i = 0; i < 60; i++) {
    try {
      if (await evalJs(`document.readyState === 'complete' && !!document.querySelector('#composerInput')`, 3000)) break;
    } catch { /* the old document is going away */ }
    await sleep(500);
  }
  return bootReady();
}

/** Shows or hides the right panel (Explorer, artifacts, canvas) through its header toggle. */
async function setRightPanel(shown) {
  const visible = await evalJs(`!document.querySelector('#app').classList.contains('right-off')`);
  if (visible !== shown) {
    await evalJs(`document.querySelector('#btnRightToggle').click(); true`);
    await sleep(500);
  }
}

/* ---------------- the README GIF (--gif) ---------------- */

/**
 * Records the GIF story. A background loop grabs scaled PNG frames; each
 * frame keeps its real duration divided by the playback speed in force when
 * it was taken (idle waits play faster). ffmpeg then encodes the frames
 * with a palette generated from them.
 */
async function recordGif() {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
    console.log('FAIL ffmpeg is not installed (a build-machine tool, needed only for --gif)');
    failures++;
    return;
  }
  const framesDir = mkdtempSync(join(tmpdir(), 'purr-gif-frames-'));
  try {
    if (!(await bootReady())) {
      console.log('FAIL the app did not come online with the demo model');
      failures++;
      return;
    }
    await setSettings({ permMode: 'auto-accept', rightPanelWidth: 560 });
    await reload();
    const projectOk = await evalJs(`(async () => {
      await window.purr.fs.testQueuePickFolder(${JSON.stringify(projectDir)});
      document.querySelector('#btnNewProject').click();
      for (let i = 0; i < 50; i++) {
        const add = document.querySelector('#sessionList .s-group-head[data-project-id] .s-group-add');
        if (add) { add.click(); await __demo.sleep(600); return true; }
        await __demo.sleep(100);
      }
      return false;
    })()`);
    await setRightPanel(true);
    // the public folder open in the Explorer, so the new file shows up there
    const publicRow = `document.querySelector('#explorerTree .etree-row[data-rel="public"]')`;
    if (await waitFor(publicRow, 10000)) await evalJs(`(async () => { ${publicRow}.click(); await __demo.sleep(500); return true; })()`);
    const dark = await evalJs(`document.documentElement.dataset.theme !== 'light'`);
    if (!projectOk || !dark) {
      console.log(`FAIL the project ${projectOk ? 'opened' : 'did not open'}, theme ${dark ? 'dark' : 'light'}`);
      failures++;
      return;
    }
    await settle();
    // toasts ('Task finished') would cover the chat in the GIF
    await evalJs(`(() => { const st = document.createElement('style'); st.textContent = '#toasts { display: none !important; }'; document.head.appendChild(st); return true; })()`);

    // the recorder. A hidden window paints about twice a second (its
    // requestAnimationFrame is throttled) and Page.captureScreenshot waits
    // for that paint; a running screencast makes the compositor paint at
    // full rate. Every screencast frame replaces the latest one, and a
    // sampler writes the latest frame every 100 ms (10 fps).
    const frames = [];
    let speed = 1;
    let latest = null;
    const onFrame = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method !== 'Page.screencastFrame') return;
      latest = m.params.data;
      ws.send(JSON.stringify({ id: ++msgId, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId } }));
    };
    ws.addEventListener('message', onFrame);
    await send('Page.startScreencast', { format: 'png', maxWidth: Math.round(WIDTH * GIF_SCALE), maxHeight: Math.round(HEIGHT * GIF_SCALE), everyNthFrame: 1 });
    // a first frame even when nothing moves
    await evalJs(`(() => { document.body.style.outline = '0 solid transparent'; return true; })()`);
    for (let i = 0; i < 50 && !latest; i++) await sleep(100);
    let recording = true;
    // the playback speed follows the run card while the run works (owner
    // 2026-12-17: the phase line is gone; the bar's percent marks the
    // prompt read, the header's open call the tools, else the streamed
    // file): reading in real time, the file a little faster, tools and the
    // gaps between steps faster still
    let autoSpeed = false;
    const pacer = (async () => {
      while (recording) {
        if (autoSpeed) {
          const st = await evalJs(`(() => { const c = [...document.querySelectorAll('#messages .run-card')].pop(); if (!c) return ''; const fill = c.querySelector('.run-bar>div'); const now = c.querySelector('.run-now'); return fill && fill.style.width ? 'reading' : now && now.textContent ? 'tool' : 'writing'; })()`, 5000).catch(() => '');
          speed = st === 'reading' ? 1 : st === 'tool' ? 3 : 2.2;
        }
        await sleep(100);
      }
    })();
    const recorder = (async () => {
      let tick = Date.now();
      while (recording) {
        if (latest) {
          const file = join(framesDir, `f${String(frames.length).padStart(4, '0')}.png`);
          writeFileSync(file, Buffer.from(latest, 'base64'));
          frames.push({ file, t: Date.now(), speed });
        }
        tick += 100;
        const wait = tick - Date.now();
        if (wait > 0) await sleep(wait);
      }
      await send('Page.stopScreencast');
      ws.removeEventListener('message', onFrame);
    })();

    await sleep(700);
    // the prompt, typed one character at a time
    await evalJs(`(async () => {
      const box = document.querySelector('#composerInput');
      box.focus();
      const text = ${JSON.stringify(PROMPTS.gif)};
      for (let i = 1; i <= text.length; i++) {
        box.value = text.slice(0, i);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        await __demo.sleep(28);
      }
      await __demo.sleep(350);
      document.querySelector('#btnSend').click();
      box.blur();
      return true;
    })()`);
    autoSpeed = true;
    const lastCard = `[...document.querySelectorAll('#messages .run-card')].pop()`;
    // owner 2026-12-19: the header's tok/s is gone (the figures moved to the
    // ended card's footer row); while the run writes, the live sign is the
    // answer element carrying text
    const writing = await waitFor(`(() => { const w = ${lastCard}?.querySelector('.agent-answer'); return w && w.textContent.length > 0; })()`, 30000);
    if (!writing) console.log('NOTE the streaming answer was not seen while the file was written');
    const done = await waitFor(`(() => { const c = ${lastCard}; return c && c.dataset.status !== 'running' && c.innerText.includes('Files changed') && [...c.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open in canvas'); })()`, 60000);
    if (!done) {
      recording = false;
      await recorder;
      await pacer;
      await capture('demo.gif', false, '(the run did not finish with Files changed and Open in canvas)');
      return;
    }
    autoSpeed = false;
    speed = 1;
    await sleep(1600);
    await evalJs(`(async () => { [...${lastCard}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Open in canvas').click(); return true; })()`);
    const canvasOk = await waitFor(`(() => { const b = document.querySelector('#canvasCloseBtn'); return b && b.getBoundingClientRect().width > 0 && document.querySelector('iframe'); })()`, 10000);
    await evalJs(`(() => { document.activeElement?.blur?.(); return true; })()`);
    await sleep(3200);
    recording = false;
    await recorder;
    await pacer;
    if (!canvasOk) {
      await capture('demo.gif', false, '(the canvas did not open)');
      return;
    }
    // the same personal-data check as the screenshots, on the final view
    const text = await evalJs(`document.body.innerText + ' ' + [...document.querySelectorAll('[title]')].map((e) => e.title).join(' ')`);
    if ((realHome && realHome !== '/' && text.includes(realHome)) || (realUser && realUser.length > 2 && new RegExp(`\\b${realUser}\\b`, 'i').test(text))) {
      console.log('FAIL demo.gif: the page shows the real HOME path or the user name');
      failures++;
      return;
    }

    // the concat list: each frame lasts until the next one, divided by its speed
    const lines = ['ffconcat version 1.0'];
    for (let i = 0; i < frames.length; i++) {
      const next = frames[i + 1]?.t ?? frames[i].t + 100;
      lines.push(`file '${frames[i].file}'`, `duration ${((next - frames[i].t) / 1000 / frames[i].speed).toFixed(3)}`);
    }
    lines.push(`file '${frames[frames.length - 1].file}'`);
    const list = join(framesDir, 'frames.txt');
    writeFileSync(list, lines.join('\n') + '\n');
    mkdirSync(dirname(GIF_OUT), { recursive: true });
    const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
      '-vf', 'fps=10,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
      '-loop', '0', GIF_OUT], { encoding: 'utf8' });
    if (ff.status !== 0) {
      console.log(`FAIL ffmpeg: ${ff.stderr}`);
      failures++;
      return;
    }
    const seconds = frames.reduce((s, f, i) => s + ((frames[i + 1]?.t ?? f.t + 100) - f.t) / 1000 / f.speed, 0);
    results.push({ name: 'demo.gif', bytes: statSync(GIF_OUT).size });
    console.log(`PASS demo.gif (${frames.length} frames, ${seconds.toFixed(1)} s, ${(statSync(GIF_OUT).size / 1048576).toFixed(2)} MB)`);
    if (process.env.PURR_GIF_KEEP_FRAMES) console.log(`frames kept in ${framesDir}`);
  } finally {
    if (!process.env.PURR_GIF_KEEP_FRAMES) rmSync(framesDir, { recursive: true, force: true });
  }
}

if (GIF) {
  try {
    await recordGif();
  } catch (e) {
    failures++;
    console.log(`FAIL ${e instanceof Error ? e.message : String(e)}`);
  }
  console.log(`RESULT: ${results.length} written to ${GIF_OUT}, ${failures} failed`);
  await finish(failures === 0 ? 0 : 1);
}

try {
  if (!(await bootReady())) {
    console.log('FAIL the app did not come online with the demo model');
    await finish(1);
  }
  // global demo settings: edits run without a confirmation, default panel width
  await setSettings({ permMode: 'auto-accept', rightPanelWidth: null });
  await reload();

  // ---- (b) the coding agent in a project: Explorer, editor, Files changed ----
  console.log('.. the coding agent in a project');
  const projectOk = await evalJs(`(async () => {
    await window.purr.fs.testQueuePickFolder(${JSON.stringify(projectDir)});
    document.querySelector('#btnNewProject').click();
    for (let i = 0; i < 50; i++) {
      const add = document.querySelector('#sessionList .s-group-head[data-project-id] .s-group-add');
      if (add) { add.click(); await __demo.sleep(600); return true; }
      await __demo.sleep(100);
    }
    return false;
  })()`);
  await setRightPanel(true);
  if (projectOk) await evalJs(`__demo.type(${JSON.stringify(PROMPTS.code)}).then(() => true)`);
  // the scene's last step runs npm test: a command asks even in Auto-accept
  // edits, so the demo user approves it (the card then shows the passed check)
  if (projectOk) await evalJs(`(async () => {
    for (let i = 0; i < 600; i++) {
      const btn = [...document.querySelectorAll('#messages .run-card button')].find((b) => b.textContent.trim() === 'Approve');
      if (btn) { btn.click(); return true; }
      await __demo.sleep(100);
    }
    return false;
  })()`);
  const codeDone = projectOk && await waitFor(`(() => {
    const card = [...document.querySelectorAll('#messages .run-card')].pop();
    return card && card.dataset.status !== 'running' && card.innerText.includes('Files changed') && card.querySelector('button[aria-label="Open src/components/Pricing.astro"]');
  })()`, 90000);
  if (codeDone) {
    await evalJs(`(async () => {
      document.querySelector('#messages button[aria-label="Open src/components/Pricing.astro"]').click();
      await __demo.sleep(800);
      for (const rel of ['src/components', 'src/pages']) {
        const row = document.querySelector('#explorerTree .etree-row[data-rel="' + rel + '"]');
        row?.click();
        await __demo.sleep(500);
      }
      return true;
    })()`);
  }
  const editorOk = codeDone && await waitFor(`document.querySelector('#editorTabs .etab[data-rel="src/components/Pricing.astro"]') && document.querySelector('#explorerTree .etree-row[data-rel="src/components/Pricing.astro"]')`, 10000);
  await capture('coding-agent.png', !!editorOk);

  // the diff of the changed page, opened from the Files changed block
  if (codeDone) await evalJs(`(async () => { document.querySelector('#messages .act.etab[title^="src/pages/index.astro"]')?.click(); await __demo.sleep(1000); return true; })()`);
  const diffOk = codeDone && await waitFor(`[...document.querySelectorAll('#editorTabs .etab')].some((t) => t.classList.contains('active') && t.textContent.includes('index.astro')) && document.body.innerText.includes('+import Pricing')`, 10000);
  await capture('coding-agent-diff.png', !!diffOk);

  // ---- (d) a native chart answer ----
  console.log('.. a native chart answer');
  await evalJs(`__demo.newGeneralSession().then(() => true)`);
  await setRightPanel(false);
  await evalJs(`__demo.type(${JSON.stringify(PROMPTS.chart)}).then(() => true)`);
  const chartOk = await waitFor(`(() => { const last = [...document.querySelectorAll('#messages .msg.agent, #messages .run-card')].pop(); return last && last.querySelector('svg text') && last.innerText.includes('pricing page went live') && ![...document.querySelectorAll('#messages .run-card')].some((c) => c.dataset.status === 'running'); })()`, 60000);
  await capture('chart.png', !!chartOk);

  // ---- (c) an artifact in the canvas, with a wide right panel ----
  console.log('.. an artifact in the canvas');
  await setSettings({ rightPanelWidth: 820 });
  await reload();
  await evalJs(`__demo.newGeneralSession().then(() => true)`);
  await setRightPanel(true);
  await evalJs(`__demo.type(${JSON.stringify(PROMPTS.artifact)}).then(() => true)`);
  const artifactReady = await waitFor(`[...document.querySelectorAll('#messages button')].find((b) => b.textContent.trim() === 'Open in canvas') && document.body.innerText.includes('match your brand')`, 90000);
  if (artifactReady) await evalJs(`(async () => { [...document.querySelectorAll('#messages button')].find((b) => b.textContent.trim() === 'Open in canvas').click(); await __demo.sleep(1500); return true; })()`);
  const canvasOk = artifactReady && await waitFor(`(() => { const b = document.querySelector('#canvasCloseBtn'); return b && b.getBoundingClientRect().width > 0 && document.querySelector('iframe'); })()`, 10000);
  await capture('canvas.png', !!canvasOk);

  // ---- (a) chat with a rich answer, dark then light ----
  console.log('.. chat with a rich answer');
  await setSettings({ rightPanelWidth: null });
  await reload();
  await evalJs(`__demo.newGeneralSession().then(() => true)`);
  await setRightPanel(false);
  await evalJs(`__demo.type(${JSON.stringify(PROMPTS.chat)}).then(() => true)`);
  const chatOk = await waitFor(`(() => { const last = [...document.querySelectorAll('#messages .msg.agent, #messages .run-card')].pop(); return last && last.querySelector('table') && last.innerText.includes('DatabaseSync') && last.innerText.includes('outgrows it') && ![...document.querySelectorAll('#messages .run-card')].some((c) => c.dataset.status === 'running'); })()`, 60000);
  await capture('chat.png', !!chatOk);
  if (chatOk) {
    await evalJs(`document.querySelector('#btnTheme').click(); true`);
    const light = await waitFor(`document.documentElement.dataset.theme === 'light'`, 5000);
    await capture('chat-light.png', !!light);
    await evalJs(`document.documentElement.dataset.theme === 'light' && document.querySelector('#btnTheme').click(); true`);
    await waitFor(`document.documentElement.dataset.theme !== 'light'`, 5000);
  } else {
    await capture('chat-light.png', false, '(the dark chat failed first)');
  }

  // ---- (e) row 83: Settings > AI > Add a provider (the five tiles, Other
  // server open on its kinds) ----
  console.log('.. Settings > AI > Add a provider');
  await evalJs(`(async () => { document.querySelector('#btnSettings').click(); await __demo.sleep(1200); document.querySelector('#aiAddProvider').click(); await __demo.sleep(600); document.querySelector('[data-tile="server"]').click(); await __demo.sleep(600); return true; })()`);
  const connOk = await waitFor(`(() => { const t = document.body.innerText; return t.includes('Add a provider') && t.includes('Ollama') && t.includes('OpenRouter'); })()`, 10000);
  await capture('connections.png', !!connOk);
} catch (e) {
  failures++;
  console.log(`FAIL ${e instanceof Error ? e.message : String(e)}`);
}

console.log(`RESULT: ${results.length} written to ${OUT_DIR}, ${failures} failed`);
await finish(failures === 0 ? 0 : 1);
