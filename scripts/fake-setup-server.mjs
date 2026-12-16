// Fake GitHub-release + Hugging Face server for the row 21 runtime tests
// (V32-V35 in verify-runtime.mjs). It is the only source the app may reach:
// the instances run with PURR_SETUP_TEST_ORIGIN at this server's origin, so
// every allowlisted source host (api.github.com, github.com, huggingface.co)
// is replaced by it and nothing else is fetchable (sourceOrigin.ts).
//
// Env:
//   FAKE_SETUP_PORT        port to listen on (verify-runtime picks it free;
//                          row 39: the default is 0, an ephemeral port, and
//                          the actual port is reported on stdout)
//   FAKE_SETUP_BAD_DIGEST=1   publish a wrong digest for the llama.cpp assets
//                             (V34: the download fails its checksum, nothing extracts)
//   FAKE_SETUP_SLOW=1         stream the HF file in small delayed chunks, with
//                             Range support (V33: cancel mid-download, resume)
//
// The llama.cpp release lists the FULL b12977 asset family (CUDA 12.8/13.5 +
// cudart, ROCm, Vulkan, CPU) so pickLlamacpp matches whatever hardware the
// test machine has (README item (e)); every asset carries the sha256 of its
// real bytes, except in bad-digest mode. The bin archive contains a Node
// script that serves the OpenAI shape purr's provider speaks (/health,
// /v1/models, /v1/chat/completions SSE) - the fake engine answers
// PONG-FROM-FAKE-LLAMA-SERVER, which V32 asserts on the chat answer.
//
// Usage: node scripts/fake-setup-server.mjs   (FAKE_SETUP_PORT=<port>)
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// row 39: port 0 (ephemeral) by default; the actual port is reported on stdout
const PORT = Number(process.env['FAKE_SETUP_PORT'] || 0);
const BAD_DIGEST = process.env['FAKE_SETUP_BAD_DIGEST'] === '1';
const SLOW = process.env['FAKE_SETUP_SLOW'] === '1';

const NIGHTLY_TAG = 'b12977';
const LATEST_TAG = 'v0.0.0-fake';
const HF_REPO = 'purr-test/tiny';
// two files with the same deterministic bytes: V32 downloads tiny.gguf, V33
// cancels and resumes slow.gguf (a separate file keeps the two checks apart)
const HF_FILE = 'tiny.gguf';
const HF_FILE_SLOW = 'slow.gguf';
const HF_CHUNKS = SLOW ? 8 * 1024 : 512 * 1024;

/* ---------- the fake llama-server script inside the bin archive ---------- */

const FAKE_SERVER_SCRIPT = `#!/usr/bin/env node
// Fake llama-server for the purr row 21 runtime tests: /health (503 twice,
// then ok), /v1/models (the --alias id) and /v1/chat/completions (SSE, the
// OpenAI shape purr's provider speaks). Bearer check on the api key.
import { createServer } from 'node:http';
const args = process.argv.slice(2);
const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null };
const port = Number(get('--port'));
const apiKey = get('--api-key');
const alias = get('--alias') || get('-m') || 'fake-model';
let healthHits = 0;
const server = createServer((req, res) => {
  if (req.url === '/health') {
    healthHits += 1;
    if (healthHits <= 2) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Loading model' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: alias, object: 'model', owned_by: 'purr-fake' }] }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    const auth = req.headers.authorization || '';
    if (apiKey && auth !== 'Bearer ' + apiKey) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'PONG-FROM-FAKE-LLAMA-SERVER' }, finish_reason: null }],
      };
      res.write('data: ' + JSON.stringify(chunk) + '\\n\\n');
      res.write('data: [DONE]\\n\\n');
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1', () => console.log('fake llama-server listening on ' + port + ' model ' + alias));
`;

/* ---------- minimal ustar writer (same shape as the test-setup fixtures) ---------- */

function writeOctal(buf, offset, len, value) {
  const s = value.toString(8).padStart(len - 1, '0');
  buf.write(s, offset, len - 1, 'latin1');
  buf[offset + len - 1] = 0;
}

function tarHeader({ name, size = 0, typeFlag = '0', mode = 0o644 }) {
  const b = Buffer.alloc(512);
  b.write(String(name).slice(0, 100), 0, 100, 'utf8');
  writeOctal(b, 100, 8, mode);
  writeOctal(b, 108, 8, 0);
  writeOctal(b, 116, 8, 0);
  writeOctal(b, 124, 12, size);
  writeOctal(b, 136, 12, 1700000000);
  for (let i = 148; i < 156; i++) b[i] = 0x20;
  b.write(typeFlag, 156, 1, 'latin1');
  b.write('ustar\0', 257, 6, 'latin1');
  b.write('00', 263, 2, 'latin1');
  b.write('purr', 265, 32, 'utf8');
  b.write('purr', 297, 32, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += b[i];
  writeOctal(b, 148, 8, sum);
  return b;
}

function tarFile(name, content, mode = 0o644) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const blocks = [tarHeader({ name, size: data.length, mode })];
  if (data.length > 0) {
    const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(pad);
    blocks.push(pad);
  }
  return Buffer.concat(blocks);
}

function makeTarGz(entries) {
  const blocks = entries.map(([name, content, mode]) => tarFile(name, content, mode ?? 0o644));
  blocks.push(Buffer.alloc(1024)); // two zero blocks end the archive
  return gzipSync(Buffer.concat(blocks));
}

/* ---------- the fixtures ---------- */

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

// the bin archive: one top folder with the fake llama-server (exec bit set,
// normalizeInstallLayout flattens the single top folder)
const BIN_ARCHIVE = makeTarGz([[`llama-${NIGHTLY_TAG}/llama-server`, FAKE_SERVER_SCRIPT, 0o755]]);
// the cudart archive: a single top folder with a placeholder (it is merged
// into the target dir; its content is irrelevant)
const CUDART_ARCHIVE = makeTarGz([[`cudart/PLACEHOLDER`, 'fake cudart placeholder\n']]);

const ASSET_FILES = {
  [`llama-${NIGHTLY_TAG}-bin-ubuntu-cuda-12.8-x64.tar.gz`]: BIN_ARCHIVE,
  [`cudart-llama-${NIGHTLY_TAG}-bin-ubuntu-cuda-12.8-x64.tar.gz`]: CUDART_ARCHIVE,
  [`llama-${NIGHTLY_TAG}-bin-ubuntu-cuda-13.5-x64.tar.gz`]: BIN_ARCHIVE,
  [`cudart-llama-${NIGHTLY_TAG}-bin-ubuntu-cuda-13.5-x64.tar.gz`]: CUDART_ARCHIVE,
  [`llama-${NIGHTLY_TAG}-bin-ubuntu-rocm-6.4-x64.tar.gz`]: BIN_ARCHIVE,
  [`llama-${NIGHTLY_TAG}-bin-ubuntu-vulkan-x64.tar.gz`]: BIN_ARCHIVE,
  [`llama-${NIGHTLY_TAG}-bin-ubuntu-x64.tar.gz`]: BIN_ARCHIVE,
};

const digestFor = (name) => (BAD_DIGEST ? `sha256:${'a'.repeat(64)}` : `sha256:${sha256Hex(ASSET_FILES[name])}`);

const NIGHTLY_TAG_BODY = `${NIGHTLY_TAG}\n`;

// the fake GGUF: deterministic bytes; V33 cancels mid-download and resumes,
// the final file must hash to this sha
const HF_BYTES = Buffer.alloc(2 * 1024 * 1024, 0x5a);
const HF_SHA = sha256Hex(HF_BYTES);
const HF_FILES = new Set([HF_FILE, HF_FILE_SLOW]);

const requests = [];

const server = createServer((req, res) => {
  requests.push({ method: req.method, url: req.url });
  const send = (status, body, type = 'application/json', extra = {}) => {
    res.writeHead(status, { 'content-type': type, ...extra });
    res.end(body);
  };

  /* ---- GitHub release API (paths kept by applyTestOrigin) ---- */
  if (req.method === 'GET' && req.url === '/repos/ggml-org/llama.cpp/releases/latest') {
    send(200, JSON.stringify({
      tag_name: LATEST_TAG,
      prerelease: false,
      body: `purr fake: the nightly tag is ${NIGHTLY_TAG}`,
      assets: [{
        name: 'nightly-tag.txt',
        digest: `sha256:${sha256Hex(Buffer.from(NIGHTLY_TAG_BODY))}`,
        size: Buffer.byteLength(NIGHTLY_TAG_BODY),
        browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${LATEST_TAG}/nightly-tag.txt`,
      }],
    }));
    return;
  }
  if (req.method === 'GET' && req.url === `/ggml-org/llama.cpp/releases/download/${LATEST_TAG}/nightly-tag.txt`) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(NIGHTLY_TAG_BODY);
    return;
  }
  if (req.method === 'GET' && req.url === `/repos/ggml-org/llama.cpp/releases/tags/${NIGHTLY_TAG}`) {
    send(200, JSON.stringify({
      tag_name: NIGHTLY_TAG,
      prerelease: true,
      body: 'purr fake nightly',
      assets: Object.keys(ASSET_FILES).map((name) => ({
        name,
        digest: digestFor(name),
        size: ASSET_FILES[name].length,
        browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${NIGHTLY_TAG}/${name}`,
      })),
    }));
    return;
  }
  const assetMatch = /^\/ggml-org\/llama\.cpp\/releases\/download\/b\d+\/(.+)$/.exec(req.url);
  if (req.method === 'GET' && assetMatch && ASSET_FILES[assetMatch[1]]) {
    const bytes = ASSET_FILES[assetMatch[1]];
    // a small delay keeps the download/verify/extract phases observable to
    // the runtime tests' polling (the real archives are large; these are not)
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(bytes.length) });
      res.end(bytes);
    }, 350);
    return;
  }

  /* ---- Hugging Face: tree API (lfs.oid) + file download (Range for resume) ---- */
  if (req.method === 'GET' && req.url === `/api/models/${HF_REPO}/tree/main`) {
    send(200, JSON.stringify([...HF_FILES].map((path) => ({ type: 'file', path, size: HF_BYTES.length, lfs: { oid: HF_SHA, size: HF_BYTES.length } }))));
    return;
  }
  const hfMatch = req.method === 'GET' && new RegExp(`^/${HF_REPO}/resolve/main/(${HF_FILE}|${HF_FILE_SLOW})$`).exec(req.url);
  if (hfMatch) {
    // download.ts sends an open-ended range (bytes=<partSize>-); a closed
    // range (bytes=a-b) is honoured too, anything else gets the whole file
    const range = /^bytes=(\d+)(?:-\d*)?$/.exec(req.headers['range'] ?? '');
    const start = range ? Number(range[1]) : 0;
    if (start > HF_BYTES.length) {
      res.writeHead(416, { 'content-type': 'text/plain' });
      res.end('unsatisfiable range');
      return;
    }
    const slice = HF_BYTES.subarray(start);
    const headers = {
      'content-type': 'application/octet-stream',
      'content-length': String(slice.length),
      'accept-ranges': 'bytes',
    };
    if (range) {
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${HF_BYTES.length - 1}/${HF_BYTES.length}` });
    } else {
      res.writeHead(200, headers);
    }
    if (!SLOW || slice.length === 0) {
      res.end(slice);
      return;
    }
    // slow mode: small chunks with delays, so a cancel catches the middle
    let off = 0;
    const chunk = () => {
      if (off >= slice.length || res.writableEnded || res.destroyed) { res.end(); return; }
      const next = Math.min(off + HF_CHUNKS, slice.length);
      res.write(slice.subarray(off, next));
      off = next;
      setTimeout(chunk, 15);
    };
    chunk();
    return;
  }

  /* ---- readiness for the test script ---- */
  if (req.method === 'GET' && req.url === '/health') {
    send(200, JSON.stringify({ ok: true, badDigest: BAD_DIGEST, slow: SLOW }));
    return;
  }
  if (req.method === 'GET' && req.url === '/requests') {
    send(200, JSON.stringify({ count: requests.length, last: requests.slice(-10) }));
    return;
  }

  send(404, JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake-setup-server listening on 127.0.0.1:${port} (badDigest=${BAD_DIGEST} slow=${SLOW})`);
  console.log(`HF_SHA=${HF_SHA}`);
  console.log(`PURR_FAKE_READY fake-setup-server ${port}`);
});