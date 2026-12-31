// A stand-in for the Claude Messages API that speaks its streaming (SSE) wire format.
// Used as an injected fetch in unit tests and as a real HTTP server in the end-to-end test.
import http from 'node:http';

const enc = new TextEncoder();
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * @param {Array<string | { text: string, delayMs?: number }>} pieces  text deltas, optionally delayed
 * @param {{ stopReason?: string, model?: string, stopDetails?: object, container?: string }} [opts]
 * @returns {Array<{ frame: string, delayMs: number }>}
 */
export function sseScript(pieces, opts = {}) {
  const stopReason = opts.stopReason ?? 'end_turn';
  const out = [];
  const push = (event, delayMs = 0) => out.push({ frame: frame(event), delayMs });
  push({
    type: 'message_start',
    message: {
      id: 'msg_test', type: 'message', role: 'assistant', model: opts.model ?? 'claude-test', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 },
    },
  });
  push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const piece of pieces) {
    const text = typeof piece === 'string' ? piece : piece.text;
    const delayMs = typeof piece === 'string' ? 0 : (piece.delayMs ?? 0);
    push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, delayMs);
  }
  push({ type: 'content_block_stop', index: 0 });
  push({
    type: 'message_delta',
    delta: {
      stop_reason: stopReason,
      stop_sequence: null,
      ...(opts.stopDetails ? { stop_details: opts.stopDetails } : {}),
      ...(opts.container ? { container: { id: opts.container, expires_at: '2099-01-01T00:00:00Z' } } : {}),
    },
    usage: { output_tokens: 20 },
  });
  push({ type: 'message_stop' });
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fetch Response that streams the script. */
export function sseResponse(pieces, opts = {}) {
  const script = sseScript(pieces, opts);
  const body = new ReadableStream({
    async start(controller) {
      for (const step of script) {
        if (step.delayMs) await sleep(step.delayMs);
        controller.enqueue(enc.encode(step.frame));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export function errorResponse(status, type, message) {
  return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
  });
}

/**
 * An injectable fetch. `reply(body, callIndex)` returns a Response (or pieces for a plain reply).
 * Every request is recorded on `.calls` as { url, headers, body }.
 */
export function mockAnthropicFetch(reply) {
  const calls = [];
  const fn = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json();
    calls.push({ url: request.url, headers: Object.fromEntries(request.headers), body });
    const result = await reply(body, calls.length - 1);
    return result instanceof Response ? result : sseResponse(result);
  };
  fn.calls = calls;
  return fn;
}

/**
 * A real HTTP server with the same behaviour, for tests that run the Worker in its own process.
 * `reply(body)` returns { pieces, stopReason? } or { status, type, message }.
 */
export function startMockAnthropicServer(reply) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ url: req.url, headers: req.headers, body });
    const result = await reply(body, calls.length - 1);
    if (result.status) {
      res.writeHead(result.status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      res.end(JSON.stringify({ type: 'error', error: { type: result.type, message: result.message } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const step of sseScript(result.pieces, result)) {
      if (step.delayMs) await sleep(step.delayMs);
      res.write(step.frame);
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(done);
          }),
      });
    });
  });
}
