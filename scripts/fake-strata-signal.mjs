// Row 34 (C2): a fake Strata-signal server for verify-runtime. It answers the
// OpenAI shape on /v1/models (so the engine probe sees an OpenAI server on the
// port mapped as 8080) and GET /health in the shape documented in
// the Strata README, "Hosts, ports, access":
//   {"status": "ok", "max_context": 262144, "model": "qwen3.8-flash-next-iq3_s",
//    "images": true, "api_key": true, "image_generation": false, "loaded": true,
//    "service": "strata"}
// With PURR_FAKE_STRATA_SIGNAL=1 the "service": "strata" field is there; without
// it the rest of the documented body stays and only the signal is missing, so
// the two runtime instances differ in exactly the signal purr checks.
// purr never reaches a real Strata in tests: this fake listens on an ephemeral
// port (FAKE_STRATA_PORT overrides it for manual runs) and reports the actual
// port on stdout, like every row-39 fake.
import { createServer } from 'node:http';

// the documented /health body, verbatim from the Strata docs (minus "service",
// added back only when the signal is asked for)
const HEALTH_BASE = {
  status: 'ok',
  max_context: 262144,
  model: 'qwen3.8-flash-next-iq3_s',
  images: true,
  api_key: true,
  image_generation: false,
  loaded: true,
};
const SIGNAL = process.env.PURR_FAKE_STRATA_SIGNAL === '1';
const health = SIGNAL ? { ...HEALTH_BASE, service: 'strata' } : HEALTH_BASE;

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(health));
    return;
  }
  if (req.method === 'GET' && req.url === '/v1/models') {
    // the served model id is the documented one (strata README, "Models and
    // GET /v1/models"): qwen3.8-flash-next-iq3_s
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3.8-flash-next-iq3_s', object: 'model' }] }));
    return;
  }
  // not the Ollama shape: /api/tags must not answer, or the engine probe would
  // call the server Ollama on 11434
  res.statusCode = 404;
  res.end('{}');
});

const FAKE_PORT = Number(process.env.FAKE_STRATA_PORT || 0);
server.listen(FAKE_PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake strata-signal (signal=${SIGNAL ? '1' : '0'}) on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-strata-signal ${port}`);
});