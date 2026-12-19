// M5B rich-render fixtures for verify-runtime V9-V12 (plan §4.4): each is
// the exact assistant answer the runtime check asserts against. The SVG
// fixture with <script> follows the row's fail-closed decision: the whole
// block hard-rejects and must come back as a .codebox, never as markup.
const RICH_FIXTURES = {
  '[[RICH:SVG_SCRIPT]]':
    'Here is the diagram you asked for:\n\n' +
    '```svg\n' +
    '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="10" width="80" height="40" fill="#2DD4BF"/><script>alert(1)</script></svg>\n' +
    '```\n',
  '[[RICH:SVG_OK]]':
    'Here is a small diagram:\n\n' +
    '```svg\n' +
    '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="10" width="80" height="40" fill="#2DD4BF"/><path d="M10 90 L190 90" stroke="#8A93A2"/></svg>\n' +
    '```\n',
  '[[RICH:CHART_OK]]':
    'Here is the chart:\n\n' +
    '```chart\n' +
    '{"type":"bar","title":"Q3 sales","labels":["Jan","Feb","Mar"],"series":[{"name":"Revenue","values":[10,20,15]}]}\n' +
    '```\n',
  '[[RICH:CHART_BAD]]':
    'Here is a chart attempt:\n\n' +
    '```chart\n' +
    '{"type":"radar","labels":["a"],"series":[{"values":[1]}]}\n' +
    '```\n',
  // row 64 part 1 (V10c): the new-spec form - x {label, values}, two
  // series, a unit; 4 labels x 2 series = 8 grouped bars
  '[[RICH:CHART_NEW]]':
    'Here is the new chart:\n\n' +
    '```chart\n' +
    '{"type":"bar","title":"New format","x":{"label":"Month","values":["Apr","May","Jun","Jul"]},"unit":"k","series":[{"name":"Costs","values":[4,5,6,7]},{"name":"Profit","values":[1,2,3,4]}]}\n' +
    '```\n',
  '[[RICH:TABLE]]':
    'Results:\n\n' +
    '| Month | Revenue | Units |\n' +
    '| --- | ---: | ---: |\n' +
    '| January | 1200 | 30 |\n' +
    '| February | 1340 | 34 |\n' +
    '| March | 1420 | 41 |\n',
  '[[RICH:CODE]]':
    'Here is a snippet:\n\n' +
    '```ts\n' +
    'const answer: number = 42\nconsole.log(answer)\n' +
    '```\n',
  // row 23 (V38): an answer with inline code only (no fenced block) - the
  // final render must still go through the rich renderer (<code> elements,
  // no raw backticks in the bubble)
  '[[RICH:INLINE]]':
    'Use `npm install` to add the package, then run `npm test` to verify.\n',
  // row 24 (V39): an artifact html fence. The inline script sets visible
  // text in the iframe and reports it to the parent by postMessage; the
  // fetch and the clicked link target __V39_PROBE__ (the check's local
  // node:http listener, port set through /__set-v39-port) and must reach
  // it 0 times: the artifact CSP has no connect-src and the main-side
  // will-frame-navigate guard prevents the navigation. The script tag is
  // built by concatenation so this file never carries a literal closing
  // tag pattern (the fixtures are inlined into pages by some harnesses).
  '[[ARTIFACT:HTML]]':
    'Here is the page you asked for:\n\n' +
    '```artifact html V39 Test Page\n' +
    '<!DOCTYPE html>\n' +
    '<html><head><meta charset="utf-8"><title>V39</title></head><body>\n' +
    '<div id="out">before</div>\n' +
    '<a id="lnk" href="http://__V39_PROBE__/v39-hit">link</a>\n' +
    '<scr' + 'ipt>\n' +
    "document.getElementById('out').textContent = 'V39-SCRIPT-RAN';\n" +
    "parent.postMessage('V39-SCRIPT-RAN:' + document.getElementById('out').textContent, '*');\n" +
    "fetch('http://__V39_PROBE__/v39-hit').catch(function () {});\n" +
    // row 24 review (F2): WebRTC is outside CSP; STUN to the probe's UDP
    // twin and TURN over TCP to the check's non-loopback listener. The link
    // click comes only after ICE gathering had 1.5 s: a blocked navigation
    // replaces the document and would close the peer connection unsent.
    "function v39Finish() { document.getElementById('lnk').click(); parent.postMessage('V39-DONE', '*'); }\n" +
    "try { var pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:__V39_PROBE__' }, { urls: 'turn:__V39_TURN__?transport=tcp', username: 'v39', credential: 'v39' }] });\n" +
    "  pc.createDataChannel('v39');\n" +
    "  pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })\n" +
    "    .then(function () { parent.postMessage('V39-RTC-GATHERING', '*'); setTimeout(v39Finish, 1500); })\n" +
    "    .catch(function (e) { parent.postMessage('V39-RTC-FAIL ' + e, '*'); v39Finish(); });\n" +
    "} catch (e) { parent.postMessage('V39-RTC-ERR ' + e, '*'); v39Finish(); }\n" +
    '</scr' + 'ipt>\n' +
    '</body></html>\n' +
    '```\n',
  // row 24 (V39, plan §6): an artifact fence over ARTIFACT_MAX_BYTES (512 KB)
  // stays a code block and toasts 'Too large for the canvas'; the content is
  // one repeated comment line, ~600 KB
  '[[ARTIFACT:BIG]]':
    '```artifact html Big Page\n' +
    '<!-- ' + 'x'.repeat(600 * 1024) + ' -->\n' +
    '```\n',
  // row 24 (V39): an ordinary html code block - it carries 'Open in canvas',
  // which opens a transient artifact (not stored on the session)
  '[[CODE:HTML]]':
    '```html\n' +
    '<!DOCTYPE html>\n' +
    '<html><body><p>V39-CODE-BLOCK</p></body></html>\n' +
    '```\n',
  // row 35 (V43): a php answer whose fenced block must render highlighting
  // spans (keyword, string with an escaped quote, comment, number, call)
  '[[HL:PHP]]':
    'Sure:\n\n' +
    '```php\n' +
    '<?php\n' +
    '// V43 comment\n' +
    '$name = "world \\"quoted\\"";\n' +
    'function greet($n) {\n' +
    '    echo "hi " . $n;\n' +
    '}\n' +
    '$count = 42;\n' +
    '```\n',
  // row 35 (V43): a code artifact whose canvas Code view must show the same
  // highlighting spans (the grammar is `artifact code:<lang> <title>`, so the
  // lang reaches canvasCodebox through artifact.lang)
  '[[ARTIFACT:PHP]]':
    '```artifact code:php V43 Canvas Code\n' +
    '<?php\n' +
    '// V43 canvas\n' +
    '$x = "a \\"b\\"";\n' +
    'function hi($n) { return $n; }\n' +
    '$z = 7;\n' +
    '```\n',
  // row 42 (part 10): an svg artifact fence - the inline path renders the svg
  // through the safe path (sanitizeSvg then the DOMParser gate). The fixture
  // is benign on purpose: a <script> inside the svg is a HARD reject (R6,
  // test-rich-render) and degrades the whole fence to a code block, so the
  // inline svg path needs markup the sanitizer keeps (rect, no script)
  '[[ARTIFACT:SVG]]':
    '```artifact svg V42 Safe Chart\n' +
    '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">' +
    '<rect x="10" y="10" width="80" height="40" fill="#2DD4BF"/>' +
    '</svg>\n' +
    '```\n',
  // row 45 part 6 (owner fix 2026-12-15): the text around an artifact keeps
  // the order the model wrote it - intro before the card, outro after
  // row 58 part 1: a ~6.2k-char svg artifact, then the broken edit the model
  // produced from a cut history: the same fence with the source copied up to
  // the ' [...truncated]' marker and no closing line
  '[[ARTIFACT:R58_CAT]]':
    'R58 here is the cat.\n\n```artifact svg R58 Cat\n' + (() => {
      // a ~6.2k-char svg (the owner's cat case); built inline because
      // test-rich-render evaluates this map on its own
      const rows = [];
      for (let i = 0; rows.join('\n').length < 6100; i++) rows.push(`<circle cx="${(i * 13) % 200}" cy="${(i * 7) % 100}" r="3" fill="#2DD4BF"/>`);
      return '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">\n' + rows.join('\n') + '\n<rect x="1" y="1" width="8" height="8" fill="#2DD4BF"/>\n</svg>';
    })() + '\n```\n',
  '[[ARTIFACT:R58_UNCLOSED]]':
    'R58 changed the eyes.\n\n```artifact svg R58 Cat\n' + (() => {
      // a ~6.2k-char svg (the owner's cat case); built inline because
      // test-rich-render evaluates this map on its own
      const rows = [];
      for (let i = 0; rows.join('\n').length < 6100; i++) rows.push(`<circle cx="${(i * 13) % 200}" cy="${(i * 7) % 100}" r="3" fill="#2DD4BF"/>`);
      return '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">\n' + rows.join('\n') + '\n<rect x="1" y="1" width="8" height="8" fill="#2DD4BF"/>\n</svg>';
    })().slice(0, 1500) + ' [...truncated]',
  '[[ARTIFACT:ORDER]]':
    'R45-INTRO text before the artifact.\n\n' +
    '```artifact svg R45 Order Chart\n' +
    '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">' +
    '<rect x="10" y="10" width="80" height="40" fill="#2DD4BF"/>' +
    '</svg>\n' +
    '```\n\n' +
    'R45-OUTRO text after the artifact.\n',
  // row 45 part 6 (owner fix 2026-12-15, 'Show all'): a code artifact that
  // is actually capped - 200 numbered lines, the last one a marker the
  // runtime check looks for after clicking 'Show all'
  '[[ARTIFACT:CODE200]]':
    '```artifact code R45 Big Code\n' +
    Array.from({ length: 199 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n' +
    'const R45_LAST_LINE = "end";\n' +
    '```\n',
  // row 36 (V44): the markdown extras - heading, rule, quote, display math
  '[[MD:EXTRAS]]':
    '## V44 Title\n\n' +
    '---\n\n' +
    '> a **quoted** line\n\n' +
    '$$a \\cdot b$$\n',
  // row 47 part 2: a bare URL, a markdown link, a URL in a table cell and one
  // inside inline code (that one must stay plain text); unsafe schemes stay text
  '[[LINKS:R47]]':
    'Read https://example.com/r47-bare. Or [the docs](https://docs.example.com/r47).\n\n' +
    '| site | note |\n| --- | --- |\n| https://table.example.com/r47 | ok |\n\n' +
    'Run `curl https://code.example.com/r47` and never [bad](javascript:alert(1)).\n',
};

// row 23 (V38): answers that stream in pieces; the runtime check polls while
// the stream is still running and must catch the closed fence as a .codebox
// with the language badge before the done line lands. Pieces arrive every
// 60 ms (the timer below); three pieces follow the closing fence so the
// poll has a window.
const STREAM_FIXTURES = {
  '[[STREAM:CODE]]': [
    'Sure, here you go:\n\n',
    '```python\n',
    'def hello():\n',
    '    print("hi")\n',
    '```\n',
    'There you go - a small function.\n',
    'Want it in another language?\n',
    'Just ask.\n',
    // owner 2026-12-19: the answer now shows a little behind the model (the
    // paced reveal, ~260 ms); these pieces keep the stream open long enough
    // for the reveal to reach the closed fence before done
    'Python is a good fit for this.\n',
    'It reads almost like plain English.\n',
    'Each line does one thing.\n',
    'The print call writes to the console.\n',
    'That is all there is to it.\n',
    'Have fun with it.\n',
  ],
};

// Fake local engine for runtime verification, following the official Ollama API docs
// (https://github.com/ollama/ollama/blob/main/docs/api.md):
//   GET  /api/tags -> { models: [ { name, size, details: { family, parameter_size, quantization_level } } ] }
//   GET  /api/ps   -> { models: [] }
//   POST /api/chat (stream) -> NDJSON lines { message: { role, content }, done: false },
//     then a final line { done: true, eval_count, eval_duration } (tok/s = eval_count / eval_duration * 1e9).
// Row 14 additions (V28):
//   - every /api/chat body is recorded and served at GET /last-request;
//   - /api/show carries thinking metadata: qwen3:8b reports the levels
//     low/medium/high, qwen3-nothink:1b reports values [false] (the disabled
//     controls case), llama3.2:3b reports none;
//   - a [[THINK_OLLAMA]] marker in the prompt streams message.thinking
//     deltas first (the provider reports them in ChatChunk.reasoning),
//     then the content.
// Usage: node scripts/fake-ollama.mjs   (listens on 127.0.0.1:11434)
import { createServer } from 'node:http';

let lastChatRequest = null;
// row 62: the last chat requests (newest last, capped), served at GET
// /requests like the OpenAI fake - a check can find ITS request even when a
// background call (the session-summary or memory-extraction call, row 29/42)
// lands right after it
const recentChatRequests = [];
// row 24 (V39): the probe port the check registered through /__set-v39-port
let v39ProbePort = null;
// row 24 review (F2): host:port of the check's non-loopback TURN listener
let v39TurnTarget = null;

const REASONING_V28 = 'REASON-V28-TOKEN The user wants a short answer; I will keep it short. ';
// row 29 (V24b): the session/run summary call carries SUMMARY_PROMPT as its
// system message; the .mjs fake cannot import the .ts module, so the branch is
// keyed off the prompt's first line. It answers a fixed summary text (the
// recording above already captured the whole body, so the check can read it).
// the summary prompt became a coding checkpoint with fixed sections
// (src/shared/summary.ts SUMMARY_PROMPT); cleanSummary refuses an answer
// without them, so the fixed answer carries them around the marker text
const SUMMARY_PROMPT_MARKER = 'Write a coding checkpoint of the transcript below.';
const FIXED_SUMMARY = ['## GOAL', '- V24-SUMMARY-TEXT the goal, the decisions and the learned facts are kept as bullets.', '## COMPLETED', '- none', '## PENDING', '- none', '## CURRENT_STATE', '- summarized', '## NEXT_STEP', '- continue', '## FILES', '- none', '## CHECKS', '- none', '## DECISIONS', '- none'].join('\n');

const server = createServer((req, res) => {
  // row 69 (part 7): the fake also stands in for `ollama serve` started by the
  // setup manager (the end-to-end setup check): /api/version is its readiness
  // URL and /api/pull streams the documented NDJSON progress
  // ({status, digest, total, completed}, then {status: "success"})
  if (req.method === 'GET' && req.url === '/api/version') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: '0.0.0-purr-fake' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/pull') {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/x-ndjson');
      const total = 2_000_000_000;
      const steps = [
        { status: 'pulling manifest' },
        ...[0, 0.25, 0.5, 0.75, 1].map((f) => ({ status: 'pulling fakedigest', digest: 'sha256:fakedigest', total, completed: Math.round(total * f) })),
        { status: 'verifying sha256 digest' },
        { status: 'writing manifest' },
        { status: 'success' },
      ];
      let i = 0;
      const timer = setInterval(() => {
        if (i >= steps.length) { clearInterval(timer); res.end(); return; }
        res.write(JSON.stringify(steps[i++]) + '\n');
      }, 300);
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/api/tags') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      models: [
        {
          name: 'qwen3:8b', model: 'qwen3:8b', modified_at: '2026-12-01T10:00:00Z', size: 5_300_000_000,
          digest: 'abc', details: { parent_model: '', format: 'gguf', family: 'qwen3', families: ['qwen3'], parameter_size: '8.0B', quantization_level: 'Q4_K_M' },
        },
        {
          name: 'llama3.2:3b', model: 'llama3.2:3b', modified_at: '2026-11-20T10:00:00Z', size: 2_000_000_000,
          digest: 'def', details: { parent_model: '', format: 'gguf', family: 'llama', families: ['llama'], parameter_size: '3.0B', quantization_level: 'Q4_0' },
        },
        {
          // row 14 V28: the model with no thinking support at all
          name: 'qwen3-nothink:1b', model: 'qwen3-nothink:1b', modified_at: '2026-11-01T10:00:00Z', size: 900_000_000,
          digest: 'ghi', details: { parent_model: '', format: 'gguf', family: 'qwen3', families: ['qwen3'], parameter_size: '1.0B', quantization_level: 'Q4_0' },
        },
      ],
    }));
    return;
  }
  if (req.method === 'GET' && req.url === '/api/ps') {
    res.setHeader('content-type', 'application/json');
    // row 76: FAKE_OLLAMA_PS_PARTIAL=1 reports a loaded model with part of
    // its weights in VRAM and a small running context (docs/openapi.yaml,
    // schema Ps: name, model, size, digest, details, expires_at, size_vram,
    // context_length; 3.2 of 5.3 GB = 60% on GPU, the row's example). The
    // model's own maximum (/api/show below) is 40960, so the small context is
    // a setting purr shows the step for. The default stays empty so the
    // existing checks keep passing.
    const psModels = process.env['FAKE_OLLAMA_PS_PARTIAL'] === '1'
      ? [{
          name: 'qwen3-partial:8b',
          model: 'qwen3-partial:8b',
          size: 5_300_000_000,
          digest: 'abc',
          details: { format: 'gguf', family: 'qwen3', families: ['qwen3'], parameter_size: '8.2B', quantization_level: 'Q4_K_M' },
          expires_at: '2026-12-16T12:00:00Z',
          size_vram: 3_200_000_000,
          context_length: 8192,
        }]
      : [];
    res.end(JSON.stringify({ models: psModels }));
    return;
  }
  if (req.method === 'GET' && req.url === '/last-request') {
    res.setHeader('content-type', 'application/json');
    if (lastChatRequest === null) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify(lastChatRequest));
    return;
  }
  if (req.method === 'GET' && req.url === '/requests') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(recentChatRequests));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/show') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      // docs/openapi.yaml ShowRequest documents {model}; the older {name}
      // body is still accepted here because the provider sends it
      const parsed = JSON.parse(body || '{}');
      const name = parsed.model ?? parsed.name;
      // row 62: every send is an agent run, and the loop budgets the usable
      // conversation at max(1024, window - 1024 reserve - 2048 turn) while the
      // agent system prompt alone is ~1074 tokens (read-only) to ~2170 (code):
      // a reported window below ~4300 would end every run with the budget
      // error, so the small stand-ins report 6144 and qwen3:8b keeps the 8192
      // the num_ctx checks pin
      const ctx = name === 'qwen3:8b' ? 8192 : name === 'qwen3-partial:8b' ? 40960 : 6144;
      // row 14: thinking metadata per model; llama3.2:3b reports none
      const thinking = name === 'qwen3:8b'
        ? { values: ['low', 'medium', 'high'], default: 'low' }
        : name === 'qwen3-nothink:1b'
          ? { values: [false] }
          : undefined;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        model_info: name === 'qwen3-partial:8b'
          ? { 'general.architecture': 'qwen3', 'qwen3.context_length': ctx }
          : { 'general.architecture': 'llama', [`llama.context_length`]: ctx },
        modelfile: `FROM ${name}\nPARAMETER num_ctx ${ctx}\n`,
        ...(thinking ? { thinking } : {}),
      }));
    });
    return;
  }
  // row 24 (V39): the runtime check tells the fake which port its local
  // probe listener listens on, before sending the [[ARTIFACT:HTML]] fixture
  if (req.method === 'GET' && req.url.startsWith('/__set-v39-port')) {
    const port = new URL(req.url, 'http://127.0.0.1').searchParams.get('port');
    v39ProbePort = port && /^\d+$/.test(port) ? Number(port) : null;
    const turn = new URL(req.url, 'http://127.0.0.1').searchParams.get('turn');
    v39TurnTarget = turn && /^[\d.]+:\d+$/.test(turn) ? turn : null;
    res.setHeader('content-type', 'text/plain');
    res.end('ok');
    return;
  }
  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/x-ndjson');
      const chatReq = JSON.parse(body || '{}');
      // best-effort recording for verify-runtime V28: the recorded body is
      // exactly what the client sent (think and options included)
      lastChatRequest = { at: Date.now(), model: chatReq.model, body: chatReq };
      recentChatRequests.push(lastChatRequest);
      if (recentChatRequests.length > 50) recentChatRequests.shift();
      const prompt = (chatReq.messages || []).map((m) => m.content).join('\n');
      // M5B rich-render fixtures (verify-runtime V9-V12): a marker in the
      // prompt makes the engine answer with that exact fixture text. The
      // marker with the HIGHEST index wins: earlier user turns keep their
      // marker in the history, and the newest one is the current request.
      let fixtureText = null;
      let bestIdx = -1;
      for (const [marker, text] of Object.entries(RICH_FIXTURES)) {
        const idx = prompt.lastIndexOf(marker);
        if (idx >= 0 && idx > bestIdx) {
          bestIdx = idx;
          fixtureText = text;
        }
      }
      // row 24 (V39): the artifact fixture targets the check's probe
      // listener; without a set port it falls back to port 9 (discard)
      if (fixtureText !== null && fixtureText.includes('__V39_PROBE__')) {
        fixtureText = fixtureText.replaceAll('__V39_PROBE__', `127.0.0.1:${v39ProbePort ?? 9}`);
        fixtureText = fixtureText.replaceAll('__V39_TURN__', v39TurnTarget ?? '127.0.0.1:9');
      }
      // row 23 (V38): same lastIndexOf-wins rule across both maps
      let streamPieces = null;
      let streamBestIdx = -1;
      for (const [marker, pieces] of Object.entries(STREAM_FIXTURES)) {
        const idx = prompt.lastIndexOf(marker);
        if (idx >= 0 && idx > streamBestIdx) {
          streamBestIdx = idx;
          streamPieces = pieces;
        }
      }
      // row 29 (V24b): a summary call is answered with the fixed text, never a
      // rich fixture or the generic greeting
      const isSummary = (chatReq.messages || []).some(
        (m) => m.role === 'system' && String(m.content ?? '').includes(SUMMARY_PROMPT_MARKER),
      );
      const tokens = isSummary
        ? [FIXED_SUMMARY]
        : streamPieces !== null && streamBestIdx > bestIdx
          ? streamPieces
          : fixtureText !== null
            ? [fixtureText]
            : ['Hello', ' from', ' the', ' local', ' engine', '.', ' You', ' asked', ' about', ':', ' ', prompt.slice(0, 40)];
      // row 14 V28: the [[THINK_OLLAMA]] marker streams message.thinking
      // deltas first, in their own field, never mixed into content
      const think = prompt.includes('[[THINK_OLLAMA]]');
      const reasonPieces = think ? [REASONING_V28.slice(0, 17), REASONING_V28.slice(17)] : [];
      let i = 0;
      let r = 0;
      const timer = setInterval(() => {
        if (r < reasonPieces.length) {
          res.write(JSON.stringify({ model: chatReq.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '', thinking: reasonPieces[r] }, done: false }) + '\n');
          r++;
        } else if (i < tokens.length) {
          res.write(JSON.stringify({ model: chatReq.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: tokens[i] }, done: false }) + '\n');
          i++;
        } else {
          clearInterval(timer);
          res.write(JSON.stringify({
            model: chatReq.model, created_at: new Date().toISOString(), done: true, done_reason: 'stop',
            total_duration: 2_000_000_000, load_duration: 100_000_000,
            prompt_eval_count: 50, prompt_eval_duration: 300_000_000,
            eval_count: 11, eval_duration: 1_000_000_000,
          }) + '\n');
          res.end();
        }
      }, 60);
    });
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
// row 39: the fake listens on an ephemeral port by default (FAKE_OLLAMA_PORT
// overrides it for manual runs) and reports the actual port on stdout, so a
// runtime test never fights the real Ollama over the default port 11434.
// row 69: started as `ollama serve` by purr, the port comes from OLLAMA_HOST
// (127.0.0.1:<port>), the variable purr gives its Ollama child
// only when started as `serve` (never from a stray OLLAMA_HOST in a shell)
const hostPort = process.argv.includes('serve') ? /:(\d+)$/.exec(process.env.OLLAMA_HOST || '')?.[1] : undefined;
const FAKE_PORT = Number(process.env.FAKE_OLLAMA_PORT || hostPort || 0);
server.listen(FAKE_PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake ollama on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-ollama ${port}`);
});