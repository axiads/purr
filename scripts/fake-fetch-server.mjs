// Tiny fetch_url fixture server (row 06, V15) on an ephemeral 127.0.0.1
// port (row 39); the harness reads the actual port from stdout.
// Serves ONE deterministic HTML page and records the request headers of the
// most recent /page request, so verify-runtime can assert at runtime what
// unit tests assert offline:
//   GET /page          text/html with script/style/noscript blocks carrying
//                      secret markers, p/li/br structure and the five basic
//                      entities; the cleaned observation must keep the
//                      visible text and none of the secret markers
//   GET /plain         text/plain, a small body (the non-html raw path)
//   GET /last-headers  JSON of the recorded /page request headers
//   GET /hits          JSON { hits: n } - how many /page requests were served
//   GET /              health endpoint
// Nothing else: no redirects, no caps, no delays - the unit tests in
// scripts/test-fetch-url.mjs cover those against their own inline server.
// Usage: node scripts/fake-fetch-server.mjs   (listens on an ephemeral port,
// override with PURR_FETCH_FIXTURE_PORT)
import { createServer } from 'node:http';

// row 39: port 0 (ephemeral) by default; the actual port is reported on stdout
const PORT = Number(process.env.PURR_FETCH_FIXTURE_PORT ?? 0);

// the visible text the cleaned observation must contain
const PAGE = [
  '<html><head>',
  '<style>.a{color:red} FETCH-V15-STYLE-SECRET</style>',
  "<script>var s = 'FETCH-V15-SCRIPT-SECRET';</script>",
  '<noscript>FETCH-V15-NOSCRIPT-SECRET</noscript>',
  '</head><body>',
  '<p>Hello <b>fetch</b> world</p>',
  '<p>Tom &amp; Jerry &lt;quoted&gt;</p>',
  '<ul><li>alpha</li><li>beta</li></ul>',
  'after<br>break',
  '</body></html>',
].join('\n');

let lastPageHeaders = null;
let pageHits = 0;

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/page') {
    pageHits += 1;
    lastPageHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  if (path === '/plain') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('plain body ok');
    return;
  }
  if (path === '/last-headers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(lastPageHeaders ?? {}));
    return;
  }
  if (path === '/hits') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hits: pageHits }));
    return;
  }
  // health endpoint
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('fake-fetch-server ok');
});

server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake-fetch-server listening on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-fetch-server ${port}`);
});