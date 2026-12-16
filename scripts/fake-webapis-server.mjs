// Fake web-research APIs server (row 63 V63) on an ephemeral 127.0.0.1
// port (row 39); the harness reads the actual port from stdout. It serves
// the three read-only research helpers' APIs with SYNTHETIC answers whose
// shapes were recorded from the providers on 2026-12-16:
//   - Wikipedia: GET /api/rest_v1/page/summary/<title> (REST summary:
//     type, title, description, extract, content_urls.desktop.page) and
//     GET /w/api.php (action=query list=search / prop=extracts with
//     explaintext: query.pages.<id>.{title, extract})
//   - GitHub: GET /search/<repositories|code|issues> ({total_count,
//     incomplete_results, items[]}; code items carry repository.full_name
//     and text_matches; unauthenticated /search/code answers the recorded
//     401 {"message":"Requires authentication","status":"401"}; a query
//     containing 'ratelimited' answers the recorded 403 shape with
//     x-ratelimit-remaining: 0)
//   - Stack Exchange: GET /2.3/search/advanced (the recorded envelope:
//     items[] with title, link, score, answer_count, is_answered, tags,
//     question_id + has_more/quota_max/quota_remaining; a query containing
//     'boom' answers 500) and GET /2.3/questions/<ids> (filter=withbody:
//     items[] with the 'body' HTML)
// Query-keyed error routes: 'ratelimited' (GitHub 403), 'boom' (SE 500),
// 'hang' (SE never responds: the timeout path), 'No-Page-Here' (Wikipedia
// 404 -> the search fallback), 'HUGE' (a 20000-char extract: the 8 KB cap).
// GET /hits answers the per-route counts (and the last GitHub authorization
// header); GET / and anything else answer 404 (the port-busy probe just
// needs a listener). The real Wikipedia, GitHub and Stack Exchange are
// NEVER contacted from any test (task rule: loopback fakes only), and the
// owner's purr profile is never touched.
// Usage: node scripts/fake-webapis-server.mjs   (listens on an ephemeral
// port; the actual port is reported on stdout)
import { createServer } from 'node:http';

// row 39: port 0 (ephemeral) by default; the actual port is reported on stdout
const PORT = Number(process.env.PURR_FAKE_WEBAPIS_PORT ?? 0);

const hits = {
  wikiSummary: 0,
  wikiSearch: 0,
  wikiExtracts: 0,
  ghRepositories: 0,
  ghCode: 0,
  ghIssues: 0,
  seSearch: 0,
  seQuestions: 0,
};
// the last GitHub authorization header seen ('' = none) and the last
// per_page the GitHub search carried
let lastGithubAuth = '';
let lastGithubPerPage = '';
// review: the last GitHub Accept header (text_matches need the text-match type)
let lastGithubAccept = '';
// the last Stack Exchange search query
let lastSeQuery = '';

const SUMMARY_BASE = {
  type: 'standard',
  namespace: 0,
  wikibase_item: 'Q63',
  lang: 'en',
  title: 'V63 Fake Article',
  description: 'V63 fake article description',
  content_urls: { desktop: { page: 'https://fake-wiki.example/wiki/V63_Fake_Article' } },
};

function sendJson(res, status, headers, body) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const server = createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://127.0.0.1:${PORT}`); } catch { url = null; }
  if (!url) { sendJson(res, 404, { 'content-type': 'application/json' }, {}); return; }
  const path = url.pathname;
  const auth = req.headers.authorization ?? '';

  // ---- Wikipedia ----
  if (req.method === 'GET' && path.startsWith('/api/rest_v1/page/summary/')) {
    hits.wikiSummary += 1;
    const title = decodeURIComponent(path.slice('/api/rest_v1/page/summary/'.length));
    if (title.includes('No-Page-Here') || title.includes('resolved-topic')) {
      // the 404 the tool reads: not an exact title, it falls back to search
      sendJson(res, 404, { 'content-type': 'application/json' }, { type: 'not_found', detail: 'no summary' });
      return;
    }
    if (title.includes('Wiki500')) {
      // review: an edition that answers 5xx (nb.wikipedia.org, recorded 500)
      sendJson(res, 500, { 'content-type': 'application/json' }, { type: 'internal_error' });
      return;
    }
    // the summary title the extracts call then uses (the tool reads it from
    // here): 'Resolved' echoes the query, 'HUGE' keys the 8 KB cap route
    let sumTitle = SUMMARY_BASE.title;
    if (title.includes('Resolved')) sumTitle = title;
    if (title.includes('HUGE')) sumTitle = 'V63 HUGE Article';
    sendJson(res, 200, { 'content-type': 'application/json' }, {
      ...SUMMARY_BASE,
      title: sumTitle,
      extract: 'V63 SUMMARY EXTRACT the fake article lead section.',
    });
    return;
  }
  if (req.method === 'GET' && path === '/w/api.php') {
    const action = url.searchParams.get('action') ?? '';
    if (action === 'query' && url.searchParams.get('list') === 'search') {
      hits.wikiSearch += 1;
      const sr = url.searchParams.get('srsearch') ?? '';
      const results = sr.includes('resolved-topic')
        ? [{ title: 'V63 Fake Resolved Article', pageid: 6302 }]
        : [];
      sendJson(res, 200, { 'content-type': 'application/json' }, { query: { search: results } });
      return;
    }
    if (action === 'query' && url.searchParams.get('prop') === 'extracts') {
      hits.wikiExtracts += 1;
      const titles = url.searchParams.get('titles') ?? 'V63 Fake Article';
      const extract = titles.includes('HUGE')
        ? 'V63 HUGE ARTICLE TEXT ' + 'x'.repeat(20000)
        : 'V63 ARTICLE TEXT section one and section two of the fake article, plain text without markup.';
      sendJson(res, 200, { 'content-type': 'application/json' }, {
        query: { pages: { 6301: { pageid: 6301, ns: 0, title: titles, extract } } },
      });
      return;
    }
  }

  // ---- GitHub search ----
  const ghMatch = /^\/search\/(repositories|code|issues)$/.exec(path);
  if (req.method === 'GET' && ghMatch) {
    const type = ghMatch[1];
    hits[`gh${type[0].toUpperCase()}${type.slice(1)}`] += 1;
    lastGithubAuth = auth;
    lastGithubPerPage = url.searchParams.get('per_page') ?? '';
    lastGithubAccept = req.headers.accept ?? '';
    const q = url.searchParams.get('q') ?? '';
    if (q.includes('ratelimited')) {
      // the recorded rate-limit shape: 403 + x-ratelimit-* headers
      sendJson(res, 403, {
        'content-type': 'application/json',
        'x-ratelimit-limit': '10',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-used': '10',
        'x-ratelimit-resource': 'search',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
      }, { message: 'API rate limit exceeded for fake host. You have exceeded a secondary rate limit.', status: '403' });
      return;
    }
    if (type === 'code' && !auth) {
      // recorded 2026-12-16 from api.github.com/search/code without a token
      sendJson(res, 401, { 'content-type': 'application/json' }, { message: 'Requires authentication', status: '401' });
      return;
    }
    const items = type === 'code'
      ? [
          {
            name: 'classes.js',
            path: 'src/attributes/classes.js',
            html_url: 'https://fake-github.example/repo/one/blob/abc/src/attributes/classes.js',
            repository: { full_name: 'v63/fake-one' },
            text_matches: [{ fragment: 'V63 <b>code</b> match fragment with &lt;markup&gt;' }],
          },
        ]
      : type === 'issues'
        ? [
            {
              title: 'V63 fake issue title',
              html_url: 'https://fake-github.example/repo/one/issues/1',
              state: 'open',
              comments: 3,
            },
          ]
        : [
            {
              full_name: 'v63/fake-repo-one',
              html_url: 'https://fake-github.example/v63/fake-repo-one',
              description: 'V63 fake repo description one',
              stargazers_count: 42,
              language: 'TypeScript',
            },
            {
              full_name: 'v63/fake-repo-two',
              html_url: 'https://fake-github.example/v63/fake-repo-two',
              description: 'V63 fake repo description two',
              stargazers_count: 7,
            },
          ];
    sendJson(res, 200, { 'content-type': 'application/json' }, { total_count: items.length, incomplete_results: false, items });
    return;
  }

  // ---- Stack Exchange ----
  if (req.method === 'GET' && path === '/2.3/search/advanced') {
    hits.seSearch += 1;
    const q = url.searchParams.get('q') ?? '';
    lastSeQuery = q;
    if (q.includes('midbody')) {
      // review: headers and half a body, then silence (the deadline must
      // fire while the body streams)
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"items": [');
      return undefined;
    }
    if (q.includes('hang')) return undefined; // never respond: the timeout path
    if (q.includes('badparam')) {
      // recorded 2026-12-16: a bad parameter is a 400 with error_message
      sendJson(res, 400, { 'content-type': 'application/json' }, { error_id: 400, error_message: 'No site found for name `x`', error_name: 'bad_parameter' });
      return;
    }
    if (q.includes('boom')) {
      sendJson(res, 500, { 'content-type': 'application/json' }, { error_id: 500, error_message: 'fake internal error' });
      return;
    }
    sendJson(res, 200, { 'content-type': 'application/json' }, {
      items: [
        {
          tags: ['javascript', 'v63'],
          owner: { display_name: 'V63 User', reputation: 101 },
          is_answered: true,
          view_count: 1234,
          answer_count: 2,
          score: 100,
          last_activity_date: 1772333292,
          creation_date: 1303597038,
          question_id: 901,
          link: 'https://fake-so.example/questions/901/v63-fake-question-one',
          title: 'V63 fake SO question one',
        },
        {
          tags: ['typescript'],
          owner: { display_name: 'V63 User Two', reputation: 202 },
          is_answered: false,
          view_count: 56,
          answer_count: 0,
          score: 1,
          creation_date: 1772333292,
          question_id: 902,
          link: 'https://fake-so.example/questions/902/v63-fake-question-two',
          title: 'V63 fake SO question two',
        },
      ],
      has_more: false,
      quota_max: 300,
      quota_remaining: 298,
    });
    return;
  }
  if (req.method === 'GET' && /^\/2\.3\/questions\/[\d;,]+$/.test(path)) {
    hits.seQuestions += 1;
    const ids = path.slice('/2.3/questions/'.length).split(/[;,]/).map((s) => Number(s)).filter((n) => Number.isFinite(n));
    sendJson(res, 200, { 'content-type': 'application/json' }, {
      items: ids.map((id) => ({
        question_id: id,
        title: `V63 fake SO question ${id}`,
        link: `https://fake-so.example/questions/${id}`,
        score: 10,
        answer_count: 1,
        is_answered: true,
        tags: ['v63'],
        owner: { display_name: 'V63 User', reputation: 101 },
        view_count: 10,
        creation_date: 1303597038,
        body: `<p>V63 fake question body for ${id}: an <b>excerpt</b> with &lt;markup&gt; that must be cleaned.</p>`,
      })),
      has_more: false,
      quota_max: 300,
      quota_remaining: 297,
    });
    return;
  }

  // ---- control routes ----
  if (req.method === 'GET' && path === '/hits') {
    sendJson(res, 200, { 'content-type': 'application/json' }, { hits, lastGithubAuth, lastGithubPerPage, lastGithubAccept, lastSeQuery });
    return;
  }
  sendJson(res, 404, { 'content-type': 'application/json' }, {});
});

server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake webapis server on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-webapis-server ${port}`);
});