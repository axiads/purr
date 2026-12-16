// Fake GitHub releases endpoint (row 67) on an ephemeral 127.0.0.1 port; the
// harness reads the actual port from stdout (PURR_FAKE_READY). It answers
// GET /repos/axiads/purr/releases/latest with the documented fields of
// GitHub's "latest release" payload (tag_name, html_url, body, published_at,
// draft, prerelease, assets[].name / browser_download_url / size), and serves
// the assets: /download/<name> answers 302 to /objects/<name> (the redirect
// hop a real download takes), /objects/<name> the bytes. SHA256SUMS.txt is
// the `sha256sum` format of the release workflow.
// Row 74: it also serves the web route the check falls back to:
// GET /axiads/purr/releases/latest answers 302 to /axiads/purr/releases/tag/<tag>
// (the Location github.com gives), and /axiads/purr/releases/download/<tag>/<name>
// redirects to /objects/<name> like a real asset download.
// Control (test only):
//   GET /__set?tag=v99.0.0&mode=ok|badsum|nosums|404|offhost|ratelimit|ratelimit429|busy|down|badlocation
//     ok          correct checksums
//     badsum      SHA256SUMS.txt lists a wrong hash for every asset
//     nosums      the release has no SHA256SUMS.txt
//     404         the endpoint and the web route answer 404 (a private repository)
//     offhost     /download/<name> redirects to a host outside the allow-list
//     ratelimit   the API answers 403 with x-ratelimit-remaining: 0 and
//                 x-ratelimit-reset 10 min ahead; the web route works
//     ratelimit429 the API answers 429 with retry-after: 120; the web route works
//     busy        the API is rate limited (reset 12 min ahead) and the web
//                 route answers 429 with retry-after: 300
//     down        the API and the web route answer 500
//     badlocation the API is rate limited; the web route redirects off the repository
//   GET /__hits  -> { latest, download, objects, sums, web }
// The real api.github.com is NEVER contacted from any test.
// Usage: node scripts/fake-releases-server.mjs
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const PORT = Number(process.env.PURR_FAKE_RELEASES_PORT ?? 0);
let tag = 'v0.0.1';
let mode = 'ok';
const hits = { latest: 0, download: 0, objects: 0, sums: 0, web: 0 };

const NAMES = (v) => [
  `purr-${v}-linux-x86_64.AppImage`,
  `purr-${v}-linux-arm64.AppImage`,
  `purr_${v}_amd64.deb`,
  `purr-${v}-linux-x64.tar.gz`,
  `purr-${v}-win-x64-setup.exe`,
  `purr-${v}-win-x64.zip`,
  `purr-${v}-mac-arm64.dmg`,
  `purr-${v}-mac-x64.dmg`,
  `purr-${v}-mac-arm64.zip`,
  `purr-${v}-mac-x64.zip`,
];

/** deterministic bytes per asset: ~384 KB so the progress has steps */
function bytesOf(name) {
  const head = Buffer.from(`FAKE-ASSET ${name} ${tag}\n`);
  return Buffer.concat([head, Buffer.alloc(384 * 1024, name.length % 251)]);
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

function sumsText() {
  const v = tag.replace(/^v/, '');
  return NAMES(v).map((n) => {
    const h = mode === 'badsum' ? sha(Buffer.from('not the file ' + n)) : sha(bytesOf(n));
    return `${h}  ${n}`;
  }).join('\n') + '\n';
}

const server = createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = new URL(req.url, base);
  const send = (code, body, type = 'application/json', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(code, { 'content-type': type, 'content-length': buf.length, ...extra });
    res.end(buf);
  };
  if (url.pathname === '/__set') {
    if (url.searchParams.get('tag')) tag = url.searchParams.get('tag');
    if (url.searchParams.get('mode')) mode = url.searchParams.get('mode');
    return send(200, { tag, mode });
  }
  if (url.pathname === '/__hits') return send(200, hits);
  if (url.pathname === '/repos/axiads/purr/releases/latest') {
    hits.latest += 1;
    if (mode === '404') return send(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest/releases/releases#get-the-latest-release', status: '404' });
    const nowS = Math.floor(Date.now() / 1000);
    const limited = (resetIn) => send(403, { message: 'API rate limit exceeded for 127.0.0.1.' }, 'application/json', {
      'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-used': '60', 'x-ratelimit-reset': String(nowS + resetIn), 'x-ratelimit-resource': 'core',
    });
    if (mode === 'ratelimit' || mode === 'badlocation') return limited(600);
    if (mode === 'busy') return limited(720);
    if (mode === 'ratelimit429') return send(429, { message: 'Too many requests' }, 'application/json', { 'retry-after': '120' });
    if (mode === 'down') return send(500, { message: 'Server Error' });
    const v = tag.replace(/^v/, '');
    const names = NAMES(v);
    const assets = names.map((n, i) => ({ id: i + 1, name: n, size: bytesOf(n).length, browser_download_url: `${base}/download/${encodeURIComponent(n)}` }));
    if (mode !== 'nosums') assets.push({ id: 99, name: 'SHA256SUMS.txt', size: Buffer.byteLength(sumsText()), browser_download_url: `${base}/download/SHA256SUMS.txt` });
    return send(200, {
      tag_name: tag,
      name: `purr ${tag}`,
      html_url: `${base}/release-page/${tag}`,
      body: `## What's new in ${tag}\n\n- **Faster** startup\n- A [link](https://example.com/r67)\n\n<script>alert(1)</script>`,
      draft: false,
      prerelease: false,
      published_at: '2026-12-20T10:00:00Z',
      assets,
    });
  }
  if (url.pathname === '/axiads/purr/releases/latest') {
    hits.web += 1;
    if (mode === '404') return send(404, 'Not Found', 'text/html');
    if (mode === 'down') return send(500, 'Server Error', 'text/html');
    if (mode === 'busy') return send(429, 'Too Many Requests', 'text/html', { 'retry-after': '300' });
    const loc = mode === 'badlocation' ? `${base}/someone/else/releases/tag/${tag}` : `${base}/axiads/purr/releases/tag/${tag}`;
    res.writeHead(302, { location: loc, 'content-type': 'text/html; charset=utf-8', 'content-length': 0 });
    return res.end();
  }
  const wdl = /^\/axiads\/purr\/releases\/download\/([^/]+)\/(.+)$/.exec(url.pathname);
  const dl = wdl ? [null, wdl[2]] : /^\/download\/(.+)$/.exec(url.pathname);
  if (dl) {
    hits.download += 1;
    const name = decodeURIComponent(dl[1]);
    if (wdl && (decodeURIComponent(wdl[1]) !== tag || (mode === 'nosums' && name === 'SHA256SUMS.txt'))) return send(404, 'Not Found', 'text/plain');
    if (mode === 'offhost') {
      res.writeHead(302, { location: `https://example.com/${encodeURIComponent(name)}` });
      return res.end();
    }
    res.writeHead(302, { location: `/objects/${encodeURIComponent(name)}` });
    return res.end();
  }
  const ob = /^\/objects\/(.+)$/.exec(url.pathname);
  if (ob) {
    hits.objects += 1;
    const name = decodeURIComponent(ob[1]);
    if (name === 'SHA256SUMS.txt') {
      hits.sums += 1;
      return send(200, sumsText(), 'text/plain');
    }
    return send(200, bytesOf(name), 'application/octet-stream');
  }
  send(404, { message: 'Not Found' });
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`PURR_FAKE_READY fake-releases-server ${port}`);
});
