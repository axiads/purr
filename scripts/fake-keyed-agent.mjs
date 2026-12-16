#!/usr/bin/env node
// Row 33 (V42): fake OpenAI-compatible server that REQUIRES
// "Authorization: Bearer <FAKE_KEYED_KEY>" and answers 401 (the real
// Basalt shape: {"error":{"type":"authentication_error",...}}) without
// it, on /v1/models and /v1/chat/completions alike. It serves one
// scripted agent answer per chat request: when the system prompt
// carries the "Attached files:" block the answer says so, so the
// runtime check can tell an agent run WITH an attached file apart
// from a plain chat, and prove the run completed against the keyed
// endpoint instead of dying on "Engine answered HTTP 401".
// GET /observed (test-only, no auth) reports how many chat requests
// arrived, with which auth, whether the key ever leaked into a URL
// or a body, and whether the attached-files block was seen.
// Env: FAKE_KEYED_PORT (default 0 = any free port), FAKE_KEYED_KEY.
import { createServer } from 'node:http';

const PORT = Number(process.env.FAKE_KEYED_PORT || 0);
const KEY = process.env.FAKE_KEYED_KEY || 'r33-runtime-key';
const MODEL = 'keyed-agent-model';
// forma reala a 401-ului Basalt (contract observat live, row 13)
const authBad = { error: { type: 'authentication_error', message: 'missing or wrong API key' } };

let chatCount = 0;
let chatWithKey = 0;
let keyLeaks = 0;
let attachedSeen = 0;

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const url = req.url ?? '';
    // R12: cheia calatoreste DOAR in header-ul Authorization; orice
    // request care o poarta in URL sau in corp e o scurgere, numarată
    if (url.includes(KEY) || body.includes(KEY)) keyLeaks++;
    if (url === '/observed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chatCount, chatWithKey, keyLeaks, attachedSeen }));
      return;
    }
    const auth = req.headers.authorization;
    // review-1: every chat request is counted BEFORE the auth check, so a
    // request that arrived without the key (and got 401) breaks
    // chatWithKey === chatCount in the runtime check
    const isChat = req.method === 'POST' && url === '/v1/chat/completions';
    if (isChat) chatCount++;
    if (auth !== `Bearer ${KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(authBad));
      return;
    }
    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL }] }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      chatWithKey++;
      let payload = {};
      try { payload = JSON.parse(body); } catch { /* ramane gol */ }
      const sys = (Array.isArray(payload.messages) ? payload.messages : [])
        .filter((m) => m && m.role === 'system')
        .map((m) => String(m.content ?? ''))
        .join('\n');
      const hasAttached = sys.includes('Attached files:');
      if (hasAttached) attachedSeen++;
      const answer = hasAttached
        ? 'Keyed run completed with attached file context.'
        : 'Keyed run completed without attached files.';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ answer }) } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
});
server.listen(PORT, '127.0.0.1', () => {
  // row 39: the machine-readable ready line, like every other fake
  console.log(`fake keyed agent server on 127.0.0.1:${server.address().port}`);
  console.log(`PURR_FAKE_READY fake-keyed-agent ${server.address().port}`);
});