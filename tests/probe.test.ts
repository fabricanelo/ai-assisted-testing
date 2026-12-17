/**
 * Simulated tests for the capability probe (version 2). Each case reproduces one of the problems found in the
 * review of the first real report (2026-12-17) with a fake endpoint, so no request leaves the machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NVIDIA_NIM, chat, classifyHttpFailure, completionInfo } from '../src/agent/providers/openai-compatible';
import { FREE_NIM_MODELS, SHORTLIST, PILOT_MODEL, assertFreeModel } from '../src/agent/providers/free-models';
import { latencySummary, runVariants } from '../src/probe/common';
import { judgeProbe, longContextPrompt, probeModel, variantsFor, NEEDLE, TOKENS_PER_FILLER } from '../scripts/probe-models';
import { FAKE_KEY, completion, env, fakeFetch, toolCall } from './fake-provider';

const opts = { env, spacingMs: 0 };
const MODEL = 'nvidia/nemotron-3.5-bolt-e4b';
const ask = (req: any) => JSON.stringify(req.messages);

test('1. limits leave room for reasoning models, and a cut-off answer is retried with a larger limit', async () => {
  for (const p of ['basic', 'tools', 'structured', 'reasoning', 'vision', 'long_context'] as const) {
    for (const v of variantsFor(p, MODEL, Buffer.from('x'))) assert.ok((v.request.max_tokens ?? 0) >= 512, `${p} limit ${v.request.max_tokens}`);
  }
  // First answer: the whole budget went to reasoning and nothing was emitted. Second, with 4x the limit: the answer.
  const { fetchImpl, calls } = fakeFetch((req) =>
    req.max_tokens <= 512
      ? completion({ content: '', reasoning_content: 'thinking...' }, { finish_reason: 'length', usage: { completion_tokens: 512, completion_tokens_details: { reasoning_tokens: 512 } } })
      : completion({ content: 'OK' }, { usage: { completion_tokens: 600, completion_tokens_details: { reasoning_tokens: 590 } } }),
  );
  const out = await runVariants(NVIDIA_NIM, 'basic', variantsFor('basic', MODEL, Buffer.from('')), (r) => judgeProbe('basic', r), { ...opts, fetchImpl });
  assert.equal(out.verdict, 'pass');
  assert.deepEqual(calls.map((c) => c.body.max_tokens), [512, 2048]);
  assert.equal(out.attempts[0].failure_kind, 'truncated');
});

test('1b. an answer still cut off after the retry is inconclusive, never a failure', async () => {
  const { fetchImpl } = fakeFetch(() => completion({ content: '' }, { finish_reason: 'length' }));
  const out = await runVariants(NVIDIA_NIM, 'basic', variantsFor('basic', MODEL, Buffer.from('')), (r) => judgeProbe('basic', r), { ...opts, fetchImpl });
  assert.equal(out.verdict, 'inconclusive');
  assert.equal(out.failure_kind, 'truncated');
});

test('2. structured output: a rejected mechanism is recorded as param_unsupported and the next one runs', async () => {
  const good = '{"title":"Search field has no label","severity":"minor","evidence_ids":["EV-1"]}';
  const { fetchImpl, calls } = fakeFetch((req) => {
    if (req.response_format?.type === 'json_schema') return { status: 400, body: { error: 'response_format json_schema is not supported' } };
    if (req.response_format?.type === 'json_object') return completion({ content: good });
    return { status: 400, body: { error: 'unknown field nvext' } };
  });
  const out = await runVariants(NVIDIA_NIM, 'structured', variantsFor('structured', MODEL, Buffer.from('')), (r) => judgeProbe('structured', r), { ...opts, fetchImpl });
  assert.equal(out.verdict, 'pass');
  assert.equal(out.variant, 'response_format_json_object');
  assert.equal(out.attempts[0].failure_kind, 'param_unsupported');
  assert.equal(calls.length, 2, 'guided_json is not needed once a mechanism works');
});

test('2b. when every mechanism is rejected the check fails as param_unsupported, not as a wrong answer', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 400, body: { error: 'unsupported' } }));
  const out = await runVariants(NVIDIA_NIM, 'structured', variantsFor('structured', MODEL, Buffer.from('')), (r) => judgeProbe('structured', r), { ...opts, fetchImpl });
  assert.equal(out.verdict, 'fail');
  assert.equal(out.failure_kind, 'param_unsupported');
  assert.equal(calls.length, 3);
});

test('3. reasoning: a correct answer passes without a trace; the trace is recorded separately', () => {
  const r = (message: object, usage?: object) => ({ ok: true, status: 200, latencyMs: 1, body: { choices: [{ message, finish_reason: 'stop' }], usage } });
  const noTrace = judgeProbe('reasoning', r({ content: 'They end with 3.' }));
  assert.equal(noTrace.ok, true);
  assert.equal(noTrace.extra?.reasoning_trace, 'none');
  const field = judgeProbe('reasoning', r({ content: '3', reasoning_content: '2 + 1 = 3' }, { completion_tokens_details: { reasoning_tokens: 40 } }));
  assert.equal(field.extra?.reasoning_trace, 'reasoning_field');
  assert.equal(field.extra?.reasoning_tokens, 40);
  const tags = judgeProbe('reasoning', r({ content: '<think>2 + 2 would be 4, but one is refused</think>3' }));
  assert.equal(tags.ok, true, 'the 4 inside the trace is not taken as the answer');
  assert.equal(tags.extra?.reasoning_trace, 'think_tags');
  assert.equal(judgeProbe('reasoning', r({ content: 'They have 4.' })).ok, false);
});

test('4. finish_reason and the reported token counts are recorded; unreported counts stay empty', async () => {
  const { fetchImpl } = fakeFetch(() => completion({ content: 'OK' }, { usage: { prompt_tokens: 12, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 28 }, total_tokens: 42 } }));
  const out = await runVariants(NVIDIA_NIM, 'basic', variantsFor('basic', MODEL, Buffer.from('')), (r) => judgeProbe('basic', r), { ...opts, fetchImpl });
  assert.equal(out.attempts[0].finish_reason, 'stop');
  assert.deepEqual(out.attempts[0].tokens, { prompt: 12, completion: 30, reasoning: 28, total: 42 });
  const bare = completionInfo({ ok: true, status: 200, latencyMs: 1, body: { choices: [{ message: { content: 'OK' } }] } });
  assert.deepEqual(bare.tokens, { prompt: undefined, completion: undefined, reasoning: undefined, total: undefined });
});

test('5. availability, timeout, rate limit, auth, parameters and wrong answers are told apart', async () => {
  const base = { ok: false, latencyMs: 1, body: null };
  assert.equal(classifyHttpFailure({ ...base, status: 503 }), 'unavailable');
  assert.equal(classifyHttpFailure({ ...base, status: 404 }), 'unavailable');
  assert.equal(classifyHttpFailure({ ...base, status: 429 }), 'rate_limited');
  assert.equal(classifyHttpFailure({ ...base, status: 401 }), 'auth');
  assert.equal(classifyHttpFailure({ ...base, status: 422 }), 'param_unsupported');
  assert.equal(classifyHttpFailure({ ...base, status: 500 }), 'http_error');
  assert.equal(classifyHttpFailure({ ...base, status: 0 }), 'network');

  const hanging = fakeFetch(() => 'hang');
  const t = await chat(NVIDIA_NIM, { model: MODEL, messages: [] }, { fetchImpl: hanging.fetchImpl, env, timeoutMs: 30 });
  assert.equal(t.timedOut, true);
  assert.equal(classifyHttpFailure(t), 'timeout');

  const unavailable = await runVariants(NVIDIA_NIM, 'tools', variantsFor('tools', MODEL, Buffer.from('')), (r) => judgeProbe('tools', r), { ...opts, fetchImpl: fakeFetch(() => ({ status: 503, body: {} })).fetchImpl });
  assert.deepEqual([unavailable.verdict, unavailable.failure_kind], ['inconclusive', 'unavailable']);
  const wrong = await runVariants(NVIDIA_NIM, 'tools', variantsFor('tools', MODEL, Buffer.from('')), (r) => judgeProbe('tools', r), { ...opts, fetchImpl: fakeFetch(() => completion({ content: 'The title is Books' })).fetchImpl });
  assert.deepEqual([wrong.verdict, wrong.failure_kind], ['fail', 'wrong_answer']);
  const empty = await runVariants(NVIDIA_NIM, 'tools', variantsFor('tools', MODEL, Buffer.from('')), (r) => judgeProbe('tools', r), { ...opts, fetchImpl: fakeFetch(() => completion({ content: '' })).fetchImpl });
  assert.deepEqual([empty.verdict, empty.failure_kind], ['fail', 'empty_output']);
  const noImages = await runVariants(NVIDIA_NIM, 'vision', variantsFor('vision', MODEL, Buffer.from('')), (r) => judgeProbe('vision', r), { ...opts, fetchImpl: fakeFetch(() => ({ status: 400, body: { error: 'image input is not supported' } })).fetchImpl });
  assert.deepEqual([noImages.verdict, noImages.failure_kind], ['fail', 'param_unsupported']);
});

test('6. long context: the prompt aims at the target and the effective token count is recorded', () => {
  const prompt = longContextPrompt(30_000);
  assert.ok(prompt.includes(NEEDLE));
  const reps = prompt.split('keeps track of every loan').length - 1;
  assert.ok(reps * TOKENS_PER_FILLER >= 30_000, `${reps} repetitions are about ${Math.round(reps * TOKENS_PER_FILLER)} tokens`);
  const r = (prompt_tokens: number) => ({ ok: true, status: 200, latencyMs: 1, body: { choices: [{ message: { content: NEEDLE }, finish_reason: 'stop' }], usage: { prompt_tokens } } });
  assert.deepEqual(judgeProbe('long_context', r(25_571), 30_000).extra, { target_tokens: 30_000, effective_prompt_tokens: 25_571, below_target: true });
  assert.equal(judgeProbe('long_context', r(30_900), 30_000).extra?.below_target, false);
});

test('7. latency is summarized from repeated samples, and fewer than 3 samples are flagged as not a stability measure', async () => {
  assert.deepEqual(latencySummary([]), { samples: 0 });
  assert.match(String((latencySummary([630]) as { note?: string }).note), /not a measure of stable performance/);
  const s = latencySummary([100, 300, 200, 500, 400]);
  assert.deepEqual(s, { samples: 5, min_ms: 100, median_ms: 300, p90_ms: 500, max_ms: 500 });

  const { fetchImpl, calls } = fakeFetch((req) => {
    if (req.tools) return toolCall('get_page_title', { url: 'http://127.0.0.1:4400/books' });
    if (ask(req).includes('image_url')) return completion({ content: 'QA-42' });
    if (ask(req).includes('access code')) return completion({ content: NEEDLE }, { usage: { prompt_tokens: 30_500 } });
    if (ask(req).includes('borrow at most 3')) return completion({ content: '3' });
    if (req.response_format?.type === 'json_schema') return completion({ content: '{"title":"Search field has no label","severity":"minor","evidence_ids":["EV-1"]}' });
    return completion({ content: 'OK' });
  });
  const result = await probeModel(NVIDIA_NIM, MODEL, Buffer.from('png'), { ...opts, fetchImpl, repeat: 3 });
  assert.deepEqual(result.checks.map((c) => [c.check, c.verdict]), [
    ['basic', 'pass'],
    ['tools', 'pass'],
    ['structured', 'pass'],
    ['reasoning', 'pass'],
    ['vision', 'pass'],
    ['long_context', 'pass'],
  ]);
  assert.equal(calls.filter((c) => ask(c.body).includes('single word OK')).length, 3);
  assert.equal(result.latency.samples, 8);
  assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
});

test('an endpoint that is not serving is reported after the first check, without spending the others', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 503, body: { error: 'service unavailable' } }));
  const result = await probeModel(NVIDIA_NIM, MODEL, Buffer.from(''), { ...opts, fetchImpl });
  assert.equal(result.checks.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual([result.checks[0].verdict, result.checks[0].failure_kind], ['inconclusive', 'unavailable']);
});

test('only free endpoints can be probed or used, and the shortlist and pilot model are among them', () => {
  for (const m of [...SHORTLIST, PILOT_MODEL]) assert.ok((FREE_NIM_MODELS as readonly string[]).includes(m));
  assert.throws(() => assertFreeModel('openai/gpt-5'), /USD 0/);
});
