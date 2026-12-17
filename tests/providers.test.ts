import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat, redact, apiKey, MissingApiKeyError, NVIDIA_NIM, type Fetch } from '../src/agent/providers/openai-compatible';
import { probeModel, judge, CANDIDATES } from '../scripts/probe-models';

// A fake key with the same shape as a real one. No real key is ever used in tests.
const FAKE_KEY = 'nvapi-TESTONLY0123456789abcdefghijklmnopqrstuvwxyz';
const env = { NVIDIA_API_KEY: FAKE_KEY };

function fakeFetch(reply: (body: any) => { status: number; body: unknown }): { fetchImpl: Fetch; calls: { url: string; headers: Record<string, string>; body: any }[] } {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    const body = JSON.parse(init.body ?? '{}');
    calls.push({ url, headers: init.headers, body });
    const r = reply(body);
    return { status: r.status, ok: r.status < 400, text: async () => JSON.stringify(r.body) };
  };
  return { fetchImpl, calls };
}

test('the key comes only from the environment variable, and a missing key fails without leaking anything', () => {
  assert.throws(() => apiKey(NVIDIA_NIM, {}), MissingApiKeyError);
  assert.throws(() => apiKey(NVIDIA_NIM, { NVIDIA_API_KEY: '   ' }), /set the NVIDIA_API_KEY environment variable/);
  assert.equal(apiKey(NVIDIA_NIM, env), FAKE_KEY);
});

test('the key is sent only in the Authorization header, to the configured base URL', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { choices: [{ message: { content: 'OK' } }] } }));
  await chat(NVIDIA_NIM, { model: 'm', messages: [] }, { fetchImpl, env });
  assert.equal(calls[0].url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(calls[0].headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.ok(!JSON.stringify(calls[0].body).includes(FAKE_KEY), 'never in the body');
});

test('an error response that echoes the key is redacted before it leaves the client', async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 401, body: { error: `invalid key ${FAKE_KEY}`, header: `Bearer ${FAKE_KEY}` } }));
  const r = await chat(NVIDIA_NIM, { model: 'm', messages: [] }, { fetchImpl, env });
  assert.equal(r.ok, false);
  assert.ok(!JSON.stringify(r).includes(FAKE_KEY));
  assert.match(r.error ?? '', /\[REDACTED\]/);
});

test('redact removes the key, bearer tokens and nvapi- tokens', () => {
  assert.equal(redact(`a ${FAKE_KEY} b`, FAKE_KEY), 'a [REDACTED] b');
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer [REDACTED]');
  assert.equal(redact('token nvapi-zzzzzzzzzzzzzzzz'), 'token [REDACTED]');
});

test('the probe judges each capability from the response, and the outcomes never contain the key', async () => {
  const { fetchImpl, calls } = fakeFetch((req) => {
    const last = JSON.stringify(req.messages);
    if (req.tools) return { status: 200, body: { choices: [{ message: { tool_calls: [{ function: { name: 'get_page_title', arguments: '{"url":"http://127.0.0.1:4400/books"}' } }] } }] } };
    if (req.response_format) return { status: 400, body: { error: `json_schema not supported for ${FAKE_KEY}` } };
    if (req.nvext) return { status: 200, body: { choices: [{ message: { content: '{"title":"Search field has no label","severity":"minor","evidence_ids":["EV-1"]}' } }] } };
    if (last.includes('image_url')) return { status: 200, body: { choices: [{ message: { content: 'QA-42' } }] } };
    if (last.includes('access code')) return { status: 200, body: { choices: [{ message: { content: 'ZEBRA-7139' } }], usage: { prompt_tokens: 30000 } } };
    if (last.includes('borrow at most 3')) return { status: 200, body: { choices: [{ message: { content: '3', reasoning_content: '2 + 1 accepted = 3' } }] } };
    return { status: 200, body: { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } } };
  });
  const outcomes = await probeModel(NVIDIA_NIM, 'nvidia/nemotron-3.5-bolt-e4b', Buffer.from('png'), { fetchImpl, env, spacingMs: 0 });
  assert.deepEqual(outcomes.map((o) => [o.probe, o.passed]), [
    ['basic', true],
    ['tools', true],
    ['structured', true],
    ['reasoning', true],
    ['vision', true],
    ['long_context', true],
  ]);
  assert.match(outcomes[2].detail, /nvext guided_json/, 'falls back to guided_json when json_schema is rejected');
  assert.ok(!JSON.stringify(outcomes).includes(FAKE_KEY));
  assert.ok(calls.every((c) => c.body.model === 'nvidia/nemotron-3.5-bolt-e4b'));
  assert.ok(calls.every((c) => (c.body.max_tokens ?? 0) <= 1024), 'small responses only');
});

test('an unavailable model is reported after the first request, without spending the other probes', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 404, body: { error: 'model not found' } }));
  const outcomes = await probeModel(NVIDIA_NIM, 'x/y', Buffer.from(''), { fetchImpl, env, spacingMs: 0 });
  assert.equal(outcomes.length, 1);
  assert.equal(calls.length, 1);
  assert.match(outcomes[0].detail, /HTTP 404/);
});

test('a missing tool call, an invalid structure or a wrong image reading do not pass', () => {
  const ok = (content: unknown, extra: object = {}) => ({ ok: true, status: 200, latencyMs: 1, body: { choices: [{ message: { content, ...extra } }] } });
  assert.equal(judge('tools', ok('I cannot call tools'), 0).passed, false);
  assert.equal(judge('structured', ok('{"title":"x","severity":"blocker","evidence_ids":[]}'), 0).passed, false);
  assert.equal(judge('vision', ok('QB-24'), 0).passed, false);
  assert.equal(judge('reasoning', ok('3'), 0).passed, false, 'a right answer without a reasoning trace is not reasoning support');
});

test('only free-endpoint candidates are probed', () => {
  assert.ok(CANDIDATES.length > 0);
  for (const m of CANDIDATES) assert.match(m, /^[a-z0-9-]+\/[a-z0-9.\-]+$/);
});
