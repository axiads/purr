#!/usr/bin/env node
// Row 69: a fake `strata` CLI for the setup-ui runtime check. purr runs
// `strata launch --family <f> --model <m> --yes --no-tui` and reads its
// output; this fake prints the lines of the owner's photo (2026-12-16) in the
// shape Strata prints them without a terminal (terminal/strata_cli/launch/
// cmd.py `_printer`: four spaces, then the event text), one line every
// FAKE_STRATA_STEP_MS (default 400), then serves the Strata shape on
// FAKE_STRATA_PORT: GET /health with "service": "strata" (the signal purr
// checks), GET /v1/models and POST /v1/chat/completions (SSE), and stays in
// the foreground until it is killed (the test owns the app's process group).
// `strata launch --stop` prints one line and exits 0.
// Nothing real is installed or downloaded; never run against a real port.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, writeSync } from 'node:fs';

const args = process.argv.slice(2);

// Row 86: `strata models list --installed --output json` - the on-disk
// inventory fake for purr's unit tests (docs/TERMINAL.md: read-only, no
// engine launch; this fake launches nothing and touches no network).
// The mode comes from FAKE_STRATA_MODELS_MODE:
//   file (default): the JSON at FAKE_STRATA_MODELS_FILE (the tests write
//     their own fixture with neutral paths under a temp HOME)
//   not-ok: {"schema_version": 1, "ok": false, ...} with exit 0
//   bad-json: output that is not JSON, with exit 0
//   sleep: waits 30 s (the test injects a short timeout) and prints nothing
//   missing: a built-in fixture whose model's component_status is 'missing'
//   exit1: prints an error and exits 1 (a non-zero exit)
//   huge: valid JSON far past a small maxBuffer cap (the cap test)
// With FAKE_STRATA_CALL_LOG set, every invocation appends one JSON line
// {args: [...]} there, so a test can prove the command ran - or never ran.
if (args[0] === 'models') {
  if (args[1] !== 'list') {
    console.log('fake strata: only `models list` is implemented');
    process.exit(2);
  }
  const callLog = process.env.FAKE_STRATA_CALL_LOG;
  if (callLog) appendFileSync(callLog, `${JSON.stringify({ args: args.slice(1) })}\n`);
  const mode = process.env.FAKE_STRATA_MODELS_MODE || 'file';
  // a synchronous write to fd 1: console.log to a pipe is asynchronous and
  // process.exit() right after it would truncate the answer (the real CLI
  // flushes before it leaves)
  const print = (text) => { writeSync(1, `${text}\n`); process.exit(0); };
  if (mode === 'file') {
    const file = process.env.FAKE_STRATA_MODELS_FILE;
    if (!file) {
      console.log('fake strata: FAKE_STRATA_MODELS_FILE is not set');
      process.exit(2);
    }
    print(readFileSync(file, 'utf8'));
  }
  if (mode === 'not-ok') {
    print(JSON.stringify({ schema_version: 1, ok: false, scope: 'local_run_configs', models: [], model_count: 0 }));
  }
  if (mode === 'bad-json') {
    print('{not json, truncated');
  }
  if (mode === 'exit1') {
    console.error('fake strata: something went wrong');
    process.exit(1);
  }
  if (mode === 'huge') {
    // valid JSON, deliberately far past a small maxBuffer cap: the test
    // proves the cap refuses it instead of buffering the whole answer
    print(JSON.stringify({ schema_version: 1, ok: true, models: [], install_dirs: [], pad: 'x'.repeat(200 * 1024) }));
  }
  if (mode === 'missing') {
    print(JSON.stringify({
      schema_version: 1,
      ok: true,
      scope: 'local_run_configs',
      install_dir: '/strata-fake/install/terminal',
      install_dirs: ['/strata-fake/install/terminal'],
      models: [{
        id: 'fake-missing-pack',
        name: 'Fake Missing Pack',
        source_config: '/strata-fake/install/terminal/strata-fake-missing-pack.json',
        component_status: 'missing',
        issue_codes: ['missing-file'],
        missing: ['tokenizer.json', 'engine-pack.bin'],
        install_dir: '/strata-fake/install/terminal',
      }],
      model_count: 1,
      discovery_limit: 128,
    }));
  }
  if (mode === 'sleep') {
    // the test injects a short timeout and expects no inventory; the child
    // is killed by execFile before this finishes
    await new Promise((resolve) => { setTimeout(resolve, 30_000); });
    process.exit(0);
  }
  console.log(`fake strata: unknown FAKE_STRATA_MODELS_MODE '${mode}'`);
  process.exit(2);
}

if (args[0] !== 'launch') {
  console.log('fake strata: only `launch` and `models list` are implemented');
  process.exit(2);
}
if (args.includes('--stop')) {
  console.log('    Stopped inkling-2-mini.');
  process.exit(0);
}
const port = Number(process.env.FAKE_STRATA_PORT || 0);
if (!port) {
  console.log('[X] fake strata: FAKE_STRATA_PORT is not set');
  process.exit(2);
}
const stepMs = Number(process.env.FAKE_STRATA_STEP_MS || 400);
const MODEL_ID = 'inkling-2-mini-sq-10';
const ELL = '…';
const LINES = [
  `Checking the engine for Inkling-2-Mini${ELL}`,
  `Downloading the engine for Inkling-2-Mini${ELL} 35%`,
  `Downloading the engine for Inkling-2-Mini${ELL} 65%`,
  'Test-starting the engine for Inkling-2-Mini 0.1.83',
  `Getting Inkling-2-Mini SQ-10 ready (a download may be large; it continues where it stopped if interrupted)${ELL}`,
  'Getting your model ready',
  'Checking the engine for this PC',
  'Getting the model files: 0.0 of 11.1 GB',
  'Downloading the model files: 0.2 of 11.1 GB',
  'Downloading the model files: 1.2 of 11.1 GB',
  'Downloading the model files: 5.8 of 11.1 GB',
  'Downloading the model files: 8.9 of 11.1 GB',
  'Downloading the model files: 11.1 of 11.1 GB',
  'Inkling-2-Mini SQ-10 is ready.',
];

function serve() {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', model: MODEL_ID, loaded: true, service: 'strata' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'strata' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = { id: 'chatcmpl-fake-strata', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'PONG-FROM-FAKE-STRATA' }, finish_reason: null }] };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake-strata', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, '127.0.0.1', () => console.log(`    Inkling-2-Mini SQ-10 is answering at http://127.0.0.1:${port}/v1`));
}

let i = 0;
const timer = setInterval(() => {
  if (i < LINES.length) {
    console.log(`    ${LINES[i++]}`);
    return;
  }
  clearInterval(timer);
  serve();
}, stepMs);
