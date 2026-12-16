// Fake OpenAI-compatible server (llama.cpp / LM Studio shape) for runtime verification.
// Contract: GET /v1/models -> { object: 'list', data: [{ id, object, owned_by }] }
//           POST /v1/chat/completions with stream: true -> SSE lines "data: {json}",
//           deltas in choices[0].delta.content, sentinel "data: [DONE]".
// Row 14 additions (V25, V26, V29):
//   - every chat request body is recorded and served at GET /last-request
//     (the fake-agent-server /last-request pattern); GET /reject-count serves
//     how many times the 400-on-extras mode answered; GET /requests serves
//     the last 50 recorded chat requests (newest last);
//   - a [[THINK]] marker in the prompt streams delta.reasoning_content first,
//     then the content, then a final chunk with finish_reason "stop" and a
//     usage carrying completion_tokens_details.reasoning_tokens;
//   - a [[REJECT_EXTRAS]] marker in the prompt makes the server answer HTTP 400
//     while the body carries at least one M5D extra (the provider then retries
//     without the extras, per row 13 (f)); without the marker nothing 400s;
//   - a [[THINK_AGENT]] marker streams reasoning, then a valid agent JSON
//     reply, then the usage with the reported reasoning tokens (the Row 14
//     agent-run check reads the thought count off the step detail).
// Usage: node scripts/fake-openai.mjs   (listens on 127.0.0.1:1234;
//        FAKE_OPENAI_PORT=<port> starts a second instance on another port,
//        used by verify-runtime for the manual-endpoint test on M5)
import { createServer } from 'node:http';

// the M5D extra keys, mirrored from src/main/domains/providers/internal/wire.ts OPENAI_EXTRA_KEYS
const EXTRA_KEYS = [
  'reasoning_effort', 'chat_template_kwargs', 'top_p', 'top_k', 'min_p',
  'presence_penalty', 'seed', 'repetition_penalty', 'repeat_penalty',
];

let lastRequest = null;
let rejectHits = 0;
// run 55 integration: the last chat requests (newest last, capped), served at
// GET /requests, so a check can find ITS request even when a background
// request (the row 42 part 20 memory extraction) lands right after it
const recentRequests = [];

const REASONING_V26 = 'REASON-V26-TOKEN Let me think step by step about the request. ';
const REASONING_V19 = 'REASON-V19-TOKEN The agent asked; I will answer with JSON. ';

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      object: 'list',
      data: [
        { id: 'qwen2.5-7b-instruct-q4_k_m.gguf', object: 'model', owned_by: 'local' },
        { id: 'smolLM-3b-q4_0.gguf', object: 'model', owned_by: 'local' },
      ],
    }));
    return;
  }
  if (req.method === 'GET' && req.url === '/last-request') {
    res.setHeader('content-type', 'application/json');
    if (lastRequest === null) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify(lastRequest));
    return;
  }
  if (req.method === 'GET' && req.url === '/requests') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(recentRequests));
    return;
  }
  if (req.method === 'GET' && req.url === '/reject-count') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ count: rejectHits }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const chatReq = JSON.parse(body || '{}');
      // best-effort recording for verify-runtime V25/V26/V29; the recorded
      // body is exactly what the client sent, extras included
      lastRequest = { at: Date.now(), model: chatReq.model, body: chatReq };
      recentRequests.push(lastRequest);
      if (recentRequests.length > 50) recentRequests.shift();
      const prompt = (chatReq.messages || []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      // row 14 V29: 400-on-extras mode. Only a request that carries at least
      // one M5D extra AND the marker gets the 400, so the provider's retry
      // without the extras always lands on a normal stream.
      const hasExtras = EXTRA_KEYS.some((key) => key in chatReq);
      if (prompt.includes('[[REJECT_EXTRAS]]') && hasExtras) {
        rejectHits++;
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'unsupported parameters', type: 'invalid_request_error' } }));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      // row 14 (agent-run check): [[THINK_AGENT]] streams reasoning, then a
      // valid agent JSON reply; the final chunk below carries the usage with
      // the reported reasoning tokens
      const agentThink = prompt.includes('[[THINK_AGENT]]');
      const tokens = agentThink
        ? ['{"answer": ', '"v19 thought done."}']
        : ['Hello', ' from', ' the', ' OpenAI-', 'compatible', ' local', ' server', '.', ' You', ' asked', ': ', prompt.slice(0, 30)];
      const chunk = (delta, extra = {}) =>
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model: chatReq.model, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
      // row 14 V26: the [[THINK]] marker streams reasoning first, in its own
      // delta field, never mixed into content; [[THINK_SLOW]] holds the
      // content back ~1.5 s so a check can catch the reasoning-only phase
      // [[THINK_SWITCH]] (review 1, F1) also holds the reasoning back ~1.2 s,
      // so a check can switch sessions before the first reasoning chunk
      const switchMode = prompt.includes('[[THINK_SWITCH]]');
      const think = prompt.includes('[[THINK]]') || prompt.includes('[[THINK_SLOW]]') || switchMode || agentThink;
      const slow = prompt.includes('[[THINK_SLOW]]');
      let preHoldTicks = switchMode ? 20 : 0; // 20 * 60ms = 1.2 s before the reasoning
      const reasonText = agentThink ? REASONING_V19 : REASONING_V26;
      const reasonPieces = think ? [reasonText.slice(0, 17), reasonText.slice(17)] : [];
      let i = 0;
      let r = 0;
      let holdTicks = slow ? 25 : switchMode ? 40 : 0; // 25 * 60ms = 1.5 s of held content
      const timer = setInterval(() => {
        if (preHoldTicks > 0) {
          preHoldTicks--;
        } else if (r < reasonPieces.length) {
          chunk({ reasoning_content: reasonPieces[r] });
          r++;
        } else if (holdTicks > 0) {
          holdTicks--;
        } else if (i < tokens.length) {
          chunk({ content: tokens[i] });
          i++;
        } else {
          clearInterval(timer);
          if (think) {
            // the final chunk carries finish_reason and the usage with the
            // reported reasoning tokens (the provider reads both)
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl-fake', object: 'chat.completion.chunk', model: chatReq.model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 7 } },
            })}\n\n`);
          } else {
            chunk({});
          }
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 60);
    });
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
// row 39: port 0 (ephemeral) by default, the actual port is reported on
// stdout so the harness can wire it into the app under test.
const FAKE_PORT = Number(process.env.FAKE_OPENAI_PORT || 0);
server.listen(FAKE_PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake openai-compatible on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-openai ${port}`);
});