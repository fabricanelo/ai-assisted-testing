import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat, redact, apiKey, MissingApiKeyError, NVIDIA_NIM, type Fetch } from '../src/agent/providers/openai-compatible';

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
