// Row 80: a fake OpenAI-compatible engine on an ephemeral 127.0.0.1 port
// for the hidden runtime check (verify-no-silent-hangs.mjs). One model,
// 'slow-model'; the behaviour comes from a marker in the LAST user message:
//   v80-slow   - "prefill": 2.5 s of prompt_progress chunks (only when the
//                request asked for return_progress) and ': keep-alive'
//                comments, then 40 tokens at one per 120 ms (a slow writer
//                that is longer than the test deadlines in total)
//   v80-hang   - accepts the request and never answers (both attempts)
//   anything else - one short answer
// GET /stats answers { requests, closedByClient } so the check can see the
// abandoned requests were closed by purr. Prints "PURR_FAKE_READY
// fake-slow-engine <port>" (runtime-harness spawnFakeServer). Never touches
// the network beyond loopback.
import { createServer } from 'node:http';

const stats = { requests: 0, closedByClient: 0, returnProgress: 0, log: [] };
const data = (o) => `data: ${JSON.stringify(o)}\n\n`;
const tok = (t) => data({ choices: [{ index: 0, delta: { content: t } }] });
const end = (res) => { res.write(data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })); res.end('data: [DONE]\n\n'); };

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'slow-model', object: 'model' }] }));
      return;
    }
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* empty */ }
    stats.requests++;
    if (parsed.return_progress === true) stats.returnProgress++;
    let ended = false;
    res.on('finish', () => { ended = true; });
    res.on('close', () => { if (!ended) stats.closedByClient++; });
    const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
    const last = users.length ? String(typeof users.at(-1).content === 'string' ? users.at(-1).content : JSON.stringify(users.at(-1).content)) : '';
    stats.log.push({ at: Date.now(), progress: parsed.return_progress === true, sys: String(parsed.messages?.[0]?.content ?? '').slice(0, 40), last: last.slice(0, 40) });
    if (/v80-hang/.test(last)) return; // never answers
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (/v80-slow/.test(last)) {
      const timers = [];
      res.on('close', () => timers.forEach((t) => clearInterval(t)));
      let processed = 0;
      const total = 8000;
      const pre = setInterval(() => {
        processed += 1000;
        if (parsed.return_progress === true) res.write(data({ choices: [], prompt_progress: { total, cache: 0, processed: Math.min(processed, total), time_ms: processed } }));
        else res.write(': keep-alive\n\n');
        if (processed >= total) {
          clearInterval(pre);
          let i = 0;
          const gen = setInterval(() => {
            if (++i > 40) { clearInterval(gen); end(res); return; }
            res.write(tok(i === 1 ? 'Slow answer' : ' word'));
          }, 120);
          timers.push(gen);
        }
      }, 310);
      timers.push(pre);
      return;
    }
    res.write(tok('Hello from the slow engine.'));
    end(res);
  });
});
server.listen(Number(process.env.PURR_FAKE_PORT ?? 0), '127.0.0.1', () => {
  console.log(`PURR_FAKE_READY fake-slow-engine ${server.address().port}`);
});
