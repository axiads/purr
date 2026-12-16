// Fake SearXNG-style search server (row 11 V23) on an ephemeral 127.0.0.1
// port (row 39); the harness reads the actual port from stdout.
// GET /search?q=<query>&format=json answers SearXNG JSON with synthetic
// titles; GET /hits answers the number of /search requests served so far
// (GET / and anything else answer 404, the port-busy probe just needs a
// listener). Every title is synthetic: the real DuckDuckGo is never
// contacted from any runtime scenario (§5.3.6), and the owner's purr
// profile is never touched.
// Usage: node scripts/fake-search-server.mjs   (listens on an ephemeral port,
// override with PURR_SEARCH_FIXTURE_PORT)
import { createServer } from 'node:http';

// row 39: port 0 (ephemeral) by default; the actual port is reported on stdout
const PORT = Number(process.env.PURR_SEARCH_FIXTURE_PORT ?? 0);
// row 11: how many /search requests this server answered (GET /hits)
let hits = 0;

const SEARX_BODY = {
  query: 'purr v23 search',
  results: [
    {
      title: 'V23 Fake Result One',
      url: 'https://fake-search.example/one',
      content: 'Synthetic first result of the V23 check; it never leaves the machine.',
    },
    {
      title: 'V23 Fake Result Two',
      url: 'https://fake-search.example/two',
      content: 'Synthetic second result of the V23 check.',
    },
    {
      title: 'V23 Fake Result Three',
      url: 'https://fake-search.example/three',
      content: 'Synthetic third result of the V23 check.',
    },
  ],
};

const server = createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, `http://127.0.0.1:${PORT}`).pathname; } catch { /* keep '/' */ }
  if (req.method === 'GET' && pathname === '/search') {
    hits += 1;
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(SEARX_BODY));
    return;
  }
  if (req.method === 'GET' && pathname === '/hits') {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ hits }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake search server on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-search-server ${port}`);
});