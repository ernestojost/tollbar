import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mainModel, makeDriver } from '../src/llm.ts';
import type { AiConfig } from '../src/config.ts';

interface Captured {
  url: string;
  headers: IncomingMessage['headers'];
  body: any;
}

let server: Server;
let base = '';
const captured: Captured[] = [];
let anthropicStop = 'end_turn';
let openaiRejectSchema = false;

const FINDINGS = { findings: [{ file: 'a.js', line: 3, severity: 'major', category: 'bug', title: 't', explanation: 'e', fix: 'f', evidence: 'x', confidence: 0.9 }] };

function sse(res: ServerResponse, events: Array<[string, unknown]>) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      if (req.url?.startsWith('/v1/messages')) {
        const text = JSON.stringify(FINDINGS);
        sse(res, [
          ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: anthropicStop === 'refusal' ? '' : text } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: anthropicStop, stop_sequence: null, ...(anthropicStop === 'refusal' ? { stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' } } : {}) }, usage: { output_tokens: 200 } }],
          ['message_stop', { type: 'message_stop' }],
        ]);
        return;
      }
      if (req.url === '/v1/chat/completions') {
        if (openaiRejectSchema && body.response_format?.type === 'json_schema') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'response_format json_schema not supported' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Acá va:\n```json\n' + JSON.stringify(FINDINGS) + '\n```' } }],
            usage: { prompt_tokens: 500, completion_tokens: 100 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function cfg(over: Partial<AiConfig>): AiConfig {
  return { provider: 'anthropic', fallbacks: true, verify: true, concurrency: 1, timeoutSeconds: 20, ...over };
}

const REQ = { system: 'sys', prefix: 'reglas del proyecto', prompt: 'revisá esto', schema: { type: 'object' } };

test('anthropic driver: request shape and parsing', async () => {
  process.env.TOLLBAR_TEST_KEY = 'sk-ant-test';
  captured.length = 0;
  anthropicStop = 'end_turn';
  const d = makeDriver(cfg({ model: 'claude-opus-5-5', apiKeyEnv: 'TOLLBAR_TEST_KEY', baseUrl: base }))!;
  const r = await d.complete(REQ);
  assert.deepEqual(r.data, FINDINGS);
  assert.equal(r.inputTokens, 1000);
  assert.equal(r.outputTokens, 200);
  assert.ok(Math.abs((r.costUsd ?? 0) - (1000 * 4 + 200 * 20) / 1e6) < 1e-9);

  const c = captured[0];
  assert.match(c.url, /^\/v1\/messages/);
  assert.ok(c.headers['x-api-key'] === 'sk-ant-test' || c.headers.authorization === 'Bearer sk-ant-test');
  assert.match(String(c.headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
  assert.equal(c.body.model, 'claude-opus-5-5');
  assert.equal(c.body.system, 'sys');
  assert.equal(c.body.stream, true);
  assert.equal(c.body.fallbacks, 'default');
  assert.deepEqual(c.body.output_config, { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } });
  assert.deepEqual(c.body.messages[0].content[0], { type: 'text', text: 'reglas del proyecto', cache_control: { type: 'ephemeral' } });
  assert.equal(c.body.messages[0].content[1].text, 'revisá esto');
  assert.equal(c.body.thinking, undefined);
});

test('anthropic driver: haiku 5.5 gets no fallbacks', async () => {
  captured.length = 0;
  const d = makeDriver(cfg({ model: 'claude-haiku-5-5', apiKeyEnv: 'TOLLBAR_TEST_KEY', baseUrl: base }))!;
  await d.complete(REQ);
  assert.equal(captured[0].body.fallbacks, undefined);
  assert.equal(captured[0].headers['anthropic-beta'], undefined);
});

test('anthropic driver: refusal becomes a clear error', async () => {
  anthropicStop = 'refusal';
  const d = makeDriver(cfg({ model: 'claude-opus-5-5', apiKeyEnv: 'TOLLBAR_TEST_KEY', baseUrl: base }))!;
  await assert.rejects(d.complete(REQ), /se negó.*cyber/);
  anthropicStop = 'end_turn';
});

test('openai-compatible driver: structured output, then steps down when unsupported', async () => {
  process.env.TOLLBAR_TEST_OPENAI = 'sk-test';
  captured.length = 0;
  openaiRejectSchema = false;
  const d = makeDriver(cfg({ provider: 'openai-compatible', model: 'some-model', apiKeyEnv: 'TOLLBAR_TEST_OPENAI', baseUrl: `${base}/v1`, price: { input: 1, output: 2 } }))!;
  const r = await d.complete(REQ);
  assert.deepEqual(r.data, FINDINGS);
  assert.equal(captured[0].headers.authorization, 'Bearer sk-test');
  assert.equal(captured[0].body.response_format.type, 'json_schema');
  assert.equal(captured[0].body.messages[0].role, 'system');
  assert.match(captured[0].body.messages[1].content, /^reglas del proyecto\n\nrevisá esto$/);
  assert.ok(Math.abs((r.costUsd ?? 0) - (500 * 1 + 100 * 2) / 1e6) < 1e-9);

  captured.length = 0;
  openaiRejectSchema = true;
  const d2 = makeDriver(cfg({ provider: 'openai-compatible', model: 'm', apiKeyEnv: 'TOLLBAR_TEST_OPENAI', baseUrl: `${base}/v1` }))!;
  const r2 = await d2.complete(REQ);
  assert.deepEqual(r2.data, FINDINGS);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].body.response_format.type, 'json_object');
  assert.match(captured[1].body.messages[1].content, /JSON Schema/);
  // the step-down is remembered for the next call
  captured.length = 0;
  await d2.complete(REQ);
  assert.equal(captured.length, 1);
  openaiRejectSchema = false;
});

test('missing API key gives a clear error', () => {
  delete process.env.TOLLBAR_NO_KEY;
  assert.throws(() => makeDriver(cfg({ provider: 'openai', model: 'm', apiKeyEnv: 'TOLLBAR_NO_KEY', baseUrl: base })), /TOLLBAR_NO_KEY está vacía/);
});

test('claude-cli: the model that answered is the one that wrote the most, not the first one listed', () => {
  const usage = {
    'claude-haiku-4-5-20251001': { inputTokens: 300, outputTokens: 12 },
    'claude-sonnet-5-5': { inputTokens: 3000, outputTokens: 480 },
  };
  assert.equal(mainModel(usage), 'claude-sonnet-5-5');
  assert.equal(mainModel({}), undefined);
  assert.equal(mainModel(undefined), undefined);
});
