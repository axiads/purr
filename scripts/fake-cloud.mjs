#!/usr/bin/env node
/**
 * Row 51 part 10: the fake cloud servers, ONE per preset shape, on ephemeral
 * loopback ports. No real network, no real key: the marker keys below are
 * made-up strings that trigger the error statuses, and every other key is a
 * good one.
 *
 * The four shapes (copied from the API facts of row 51, never from memory):
 * - openai:    GET /models (no context window, plus the embedding/image/
 *              audio ids the adapter must drop); POST /chat/completions SSE
 *              with the usage riding a LAST chunk with EMPTY choices
 *              (completion_tokens_details.reasoning_tokens included);
 * - anthropic: GET /v1/models?limit=1000 with has_more/last_id paging
 *              (id, display_name, max_input_tokens, max_tokens,
 *              capabilities.image_input, capabilities.thinking.types - the
 *              documented tree with {supported: bool} at every leaf, as
 *              GET /v1/models returns it, claude-api skill shared/models.md);
 *              POST /v1/messages SSE with ping, message_start (the three
 *              usage input fields), thinking_delta, signature_delta,
 *              text_delta, message_delta (cumulative output_tokens),
 *              message_stop, and `event: error` on the marker key;
 * - deepseek:  GET /models (context_window, max_output_tokens,
 *              input_modalities); POST /chat/completions SSE with
 *              `: keep-alive` comment lines, delta.reasoning_content and
 *              the usage always on the last chunk; finish_reason
 *              insufficient_system_resource on its marker key;
 * - openrouter: GET /models is PUBLIC (id, name, context_length,
 *              top_provider, architecture.input_modalities,
 *              supported_parameters, pricing as decimal strings);
 *              GET /key proves the key; POST /chat/completions SSE with
 *              delta.reasoning_details and, on its marker key, a mid-stream
 *              error data event with a top-level error {code, message,
 *              metadata} and finish_reason 'error'.
 *
 * Every request is recorded (url, method, the auth-relevant headers, the
 * parsed body); the last one is served at GET /last-request and the whole
 * list at GET /requests, the fake-agent-server pattern. The key itself is
 * only ever checked in the header: it is never part of a recorded URL or
 * body beyond what the provider sent (and purr never sends it there).
 *
 * Marker keys (all four shapes answer with them):
 *   purr-mk-401 -> 401, purr-mk-402 -> 402, purr-mk-404 -> 404,
 *   purr-mk-429 -> 429 (with Retry-After: 30), purr-mk-529 -> 529.
 * Mid-stream failures are triggered by prompt markers instead (the
 * fake-openai pattern): [[STREAM_ERROR]] makes the Anthropic stream end with
 * `event: error` and the OpenRouter stream with the mid-stream error event,
 * [[CAPACITY]] makes DeepSeek answer finish_reason insufficient_system_resource.
 * [[REJECT_EXTRAS]] makes OpenAI answer 400 while the body carries one of
 * its conditional fields (the row 13 (f) fallback), the fake-openai pattern.
 * Any other non-empty key is good. No key at all is 401, except OpenRouter's
 * public /models.
 *
 * Usage:
 *   node scripts/fake-cloud.mjs <openai|anthropic|deepseek|openrouter>
 *     listens on an ephemeral port and prints "PURR_FAKE_READY
 *     cloud-<preset> <port>" (the runtime-harness protocol).
 *   import { startFakeCloud } from './fake-cloud.mjs'
 *     in-process, for scripts/test-provider-presets.mjs.
 */
import { createServer } from 'node:http';

export const MARKER_KEYS = ['purr-mk-401', 'purr-mk-402', 'purr-mk-404', 'purr-mk-429', 'purr-mk-529'];

/** The model list of each /models (the OpenAI one carries the ids the
    adapter must drop: embedding, image, audio). */
const MODELS = {
  openai: {
    object: 'list',
    data: [
      { id: 'gpt-6-astra', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4.9-turbo', object: 'model', owned_by: 'openai' },
      { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' },
      { id: 'gpt-image-2-image', object: 'model', owned_by: 'openai' },
      { id: 'whisper-audio-1', object: 'model', owned_by: 'openai' },
    ],
  },
  anthropic: {
    // page 1 (served without last_id); page 2 carries last_id=page-2
    pages: [
      {
        data: [
          {
            id: 'claude-opus-5.5',
            display_name: 'Claude Opus 5.5',
            max_input_tokens: 1000000,
            max_tokens: 64000,
            capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false }, disabled: { supported: true }, between_tools: { supported: false } } } },
          },
          {
            id: 'claude-always-4',
            display_name: 'Claude Always 4',
            max_input_tokens: 200000,
            max_tokens: 32000,
            capabilities: { image_input: { supported: false }, thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true }, disabled: { supported: false }, between_tools: { supported: false } } } },
          },
        ],
        has_more: true,
        last_id: 'page-2',
      },
      {
        data: [
          {
            id: 'claude-haiku-x',
            display_name: 'Claude Haiku X',
            max_input_tokens: 200000,
            max_tokens: 16000,
            capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: true }, disabled: { supported: true }, between_tools: { supported: true } } } },
          },
        ],
        has_more: false,
      },
    ],
  },
  deepseek: {
    data: [
      { id: 'deepseek-v4', context_window: 131072, max_output_tokens: 65536, input_modalities: ['text'] },
      { id: 'deepseek-vision', context_window: 65536, max_output_tokens: 32768, input_modalities: ['text', 'image'] },
    ],
  },
  openrouter: {
    data: [
      {
        id: 'openai/gpt-6.1-terra',
        name: 'GPT-6.1 Terra',
        context_length: 1050000,
        top_provider: { max_completion_tokens: 128000, context_length: 1050000 },
        architecture: { input_modalities: ['text', 'image'] },
        supported_parameters: ['reasoning', 'temperature', 'top_p', 'seed'],
        pricing: { prompt: '0.000003', completion: '0.000015' },
      },
      {
        id: 'deepseek/deepseek-v4',
        name: 'DeepSeek V4',
        top_provider: { context_length: 131072 },
        architecture: { input_modalities: ['text'] },
        supported_parameters: ['temperature'],
        pricing: { prompt: '0.0000004', completion: '0.0000008' },
      },
    ],
  },
};

/** The error body of a status, in the shape of the preset (the mapper reads
    type/code, the 400 rule reads the message). */
function errorBody(preset, status) {
  const anthropic = preset === 'anthropic';
  const wrap = (err) => (anthropic ? { type: 'error', error: err } : { error: err });
  switch (status) {
    case 401:
      return { code: status, body: wrap({ type: 'authentication_error', message: 'invalid key' }) };
    case 402:
      return { code: status, body: wrap({ type: 'billing_error', code: 'insufficient_quota', message: 'insufficient funds' }) };
    case 404:
      return { code: status, body: wrap({ type: 'invalid_request_error', code: 'model_not_found', message: 'model does not exist' }) };
    case 429:
      return { code: status, body: wrap({ type: 'rate_limit_error', message: 'rate limited' }) };
    case 529:
      return { code: status, body: wrap({ type: 'overloaded_error', message: 'overloaded' }) };
    default:
      return { code: status, body: wrap({ type: 'api_error', message: `status ${status}` }) };
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function sseWrite(res, text) {
  res.write(text);
}

/** The chat SSE of a preset for a good key; the prompt markers [[CAPACITY]]
    (DeepSeek) and [[STREAM_ERROR]] (Anthropic, OpenRouter) select the
    mid-stream failure of that shape. */
function chatStream(preset, res, wantsStreamError, wantsCapacity) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (preset === 'openai') {
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' }, index: 0 }] })}\n\n`);
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' }, index: 0 }] })}\n\n`);
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { content: ' there' }, index: 0 }], })}\n\n`);
    // the usage rides a LAST chunk with EMPTY choices (row 51 part 2)
    sseWrite(res, `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 11, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 5 } },
    })}\n\n`);
    sseWrite(res, 'data: [DONE]\n\n');
    res.end();
    return;
  }
  if (preset === 'deepseek') {
    // `: keep-alive` comment lines interleaved (row 51 part 4)
    sseWrite(res, ': keep-alive\n\n');
    if (wantsCapacity) {
      sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'insufficient_system_resource' }], usage: { prompt_tokens: 9, completion_tokens: 0 } })}\n\n`);
      res.end();
      return;
    }
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'let me think' }, index: 0 }] })}\n\n`);
    sseWrite(res, ': keep-alive\n\n');
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' }, index: 0 }] })}\n\n`);
    // the usage ALWAYS rides the last chunk (no stream_options)
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 12 } })}\n\n`);
    sseWrite(res, 'data: [DONE]\n\n');
    res.end();
    return;
  }
  if (preset === 'openrouter') {
    sseWrite(res, ': ping\n\n');
    if (wantsStreamError) {
      // a mid-stream error is a data event with a top-level error
      // {code, message, metadata} and finish_reason 'error' (row 51 part 5)
      sseWrite(res, `data: ${JSON.stringify({ error: { code: 500, message: 'provider exploded', metadata: {} } })}\n\n`);
      sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'error' }] })}\n\n`);
      res.end();
      return;
    }
    // reasoning from delta.reasoning_details (the documented shape)
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: 'weighing the options' }] }, index: 0 }] })}\n\n`);
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' }, index: 0 }] })}\n\n`);
    // usage exactly once, in the final chunk
    sseWrite(res, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 13, completion_tokens: 21 } })}\n\n`);
    sseWrite(res, 'data: [DONE]\n\n');
    res.end();
    return;
  }
  // anthropic: POST /v1/messages SSE (ping, thinking, signature, error);
  // the SSE headers were already written at the top of this function
  sseWrite(res, 'event: ping\ndata: {"type":"ping"}\n\n');
  sseWrite(res, 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_creation_input_tokens":2,"cache_read_input_tokens":3}}}\n\n');
  if (wantsStreamError) {
    sseWrite(res, 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
    res.end();
    return;
  }
  sseWrite(res, 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"let me weigh this"}}\n\n');
  sseWrite(res, 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}\n\n');
  sseWrite(res, 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n');
  sseWrite(res, 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n');
  // usage.output_tokens is cumulative: the last one wins
  sseWrite(res, 'event: message_delta\ndata: {"type":"message_delta","delta":{},"usage":{"output_tokens":20}}\n\n');
  sseWrite(res, 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
  res.end();
}

/** Row 75: the OpenAI-shaped list of 20 chat models (the runtime check
    'the cards come first'): the three OpenAI picks of PRESET_MODEL_PICKS
    among 17 made-up ids, the picks deliberately NOT first, so the cards
    showing first proves the picker puts them there. The shape is the
    documented GET /models one (id, object, owned_by; no context window). */
const OPENAI_MANY = {
  object: 'list',
  data: [
    ...Array.from({ length: 9 }, (_, i) => ({ id: `fake-chat-a${String(i + 1).padStart(2, '0')}`, object: 'model', owned_by: 'openai' })),
    { id: 'gpt-6-luna', object: 'model', owned_by: 'openai' },
    ...Array.from({ length: 4 }, (_, i) => ({ id: `fake-chat-b${String(i + 1).padStart(2, '0')}`, object: 'model', owned_by: 'openai' })),
    { id: 'gpt-6.2-astra', object: 'model', owned_by: 'openai' },
    ...Array.from({ length: 4 }, (_, i) => ({ id: `fake-chat-c${String(i + 1).padStart(2, '0')}`, object: 'model', owned_by: 'openai' })),
    { id: 'gpt-6.2-sol', object: 'model', owned_by: 'openai' },
  ],
};

/**
 * Starts one fake cloud server. Returns { port, baseUrl, requests, close };
 * `requests` is the live recorded list (url, method, headers, body).
 */
export function startFakeCloud(preset, { onReady, many = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      const h = req.headers;
      // the auth header of the preset's wire (never recorded beyond here:
      // the recording keeps the header NAMES the adapter must send)
      const auth = preset === 'anthropic' ? h['x-api-key'] : (h.authorization ?? '').replace(/^Bearer /i, '') || undefined;
      let parsedBody;
      try { parsedBody = body ? JSON.parse(body) : undefined; } catch { parsedBody = undefined; }
      // the recording endpoints of the fake itself are not provider traffic
      if (req.method === 'GET' && (url === '/last-request' || url === '/requests')) {
        if (url === '/last-request') return sendJson(res, 200, requests.at(-1) ?? {});
        return sendJson(res, 200, { count: requests.length, urls: requests.map((r) => r.url) });
      }
      requests.push({
        url,
        method: req.method,
        headers: {
          authorization: h.authorization ?? null,
          'x-api-key': h['x-api-key'] ?? null,
          'anthropic-version': h['anthropic-version'] ?? null,
          'x-openrouter-title': h['x-openrouter-title'] ?? null,
          referer: h.referer ?? h['http-referer'] ?? null,
          'content-type': h['content-type'] ?? null,
        },
        body: parsedBody ?? (body || undefined),
        rawBody: body,
      });

      const marker = MARKER_KEYS.includes(auth) ? auth : null;
      const keyBad = marker !== null;

      // ---- the model lists ----
      if (req.method === 'GET' && (url === '/models' || url.startsWith('/models?'))) {
        if (preset === 'openrouter') {
          // GET /models is PUBLIC (row 51 part 5): no key needed
          return sendJson(res, 200, MODELS.openrouter);
        }
        if (keyBad) return sendJson(res, errorBody(preset, Number(marker.slice('purr-mk-'.length))).code, errorBody(preset, Number(marker.slice('purr-mk-'.length))).body);
        if (auth === undefined) return sendJson(res, 401, errorBody(preset, 401).body);
        if (preset === 'openai') return sendJson(res, 200, many ? OPENAI_MANY : MODELS.openai);
        if (preset === 'deepseek') return sendJson(res, 200, MODELS.deepseek);
      }
      if (req.method === 'GET' && url.startsWith('/v1/models')) {
        // anthropic: has_more/last_id paging
        if (keyBad) return sendJson(res, errorBody(preset, Number(marker.slice('purr-mk-'.length))).code, errorBody(preset, Number(marker.slice('purr-mk-'.length))).body);
        if (auth === undefined) return sendJson(res, 401, errorBody(preset, 401).body);
        const lastId = /last_id=([^&]*)/.exec(url)?.[1];
        const pages = MODELS.anthropic.pages;
        const page = lastId === 'page-2' ? pages[1] : pages[0];
        return sendJson(res, 200, page);
      }
      // OpenRouter's Test proves the key on /key (since /models is public)
      if (req.method === 'GET' && url === '/key') {
        if (auth === undefined) return sendJson(res, 401, errorBody('openrouter', 401).body);
        if (keyBad) return sendJson(res, errorBody('openrouter', Number(marker.slice('purr-mk-'.length))).code, errorBody('openrouter', Number(marker.slice('purr-mk-'.length))).body);
        return sendJson(res, 200, { data: { label: 'purr fake', usage: 0 } });
      }

      // ---- the chat calls ----
      if (req.method === 'POST' && (url === '/chat/completions' || url === '/v1/messages')) {
        if (auth === undefined) return sendJson(res, 401, errorBody(preset, 401).body);
        if (keyBad) {
          const status = Number(marker.slice('purr-mk-'.length));
          const extra = status === 429 ? { 'retry-after': '30' } : {};
          return sendJson(res, status, errorBody(preset, status).body, extra);
        }
        // row 13 (f) for the OpenAI preset: a 400 while the body carries one
        // of its conditional fields (the provider then retries without them)
        if (preset === 'openai' && body.includes('[[REJECT_EXTRAS]]') && parsedBody) {
          const carried = ['reasoning_effort', 'temperature', 'top_p'].some((k) => k in parsedBody);
          if (carried) return sendJson(res, 400, errorBody('openai', 400).body);
        }
        chatStream(
          preset,
          res,
          body.includes('[[STREAM_ERROR]]'),
          body.includes('[[CAPACITY]]'),
        );
        return;
      }
      sendJson(res, 404, { error: { type: 'not_found_error', message: 'no such path' } });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      onReady?.(port);
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// CLI mode: one preset per process, the runtime-harness ready protocol
if (process.argv[1] && process.argv[1].endsWith('fake-cloud.mjs')) {
  const preset = process.argv[2];
  if (!['openai', 'anthropic', 'deepseek', 'openrouter'].includes(preset)) {
    console.error('usage: node scripts/fake-cloud.mjs <openai|anthropic|deepseek|openrouter>');
    process.exit(2);
  }
  // row 75: 'many' as the third argument serves the 20-model OpenAI list
  const fake = await startFakeCloud(preset, { many: process.argv[3] === 'many' });
  process.stdout.write(`PURR_FAKE_READY cloud-${preset} ${fake.port}\n`);
  // the process stays up until killed; nothing to clean up but the socket
  process.on('SIGTERM', () => { void fake.close().then(() => process.exit(0)); });
  process.on('SIGINT', () => { void fake.close().then(() => process.exit(0)); });
}