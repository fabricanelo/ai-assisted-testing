/**
 * Simulated tests for the agent-readiness probe. A scripted "model" that reads the conversation the way a
 * model would, plus a fake endpoint for the checks that call the provider directly. Offline and free.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NVIDIA_NIM } from '../src/agent/providers/openai-compatible';
import { ScriptedModel, type CompletionRequest, type ScriptedTurn } from '../src/agent/model';
import { probeAgentic, situations, snapshotHaystack, multiTurnTools, asker, type Shooter } from '../scripts/probe-agentic';
import { FAKE_KEY, completion, env, fakeFetch } from './fake-provider';

const MODEL = 'nvidia/nemotron-3.5-bolt-e4b';
const shoot: Shooter = async () => ({ png: Buffer.from('png'), code: 'LIB-4821-K', button: 'Renew', error: 'Copy unavailable' });
const text = (m: { content?: unknown }) => (typeof m.content === 'string' ? m.content : '');

/** Behaves like a capable model: reads tool results and picks the tool the situation calls for. */
function capable(req: CompletionRequest): ScriptedTurn {
  const msgs = req.messages;
  const last = msgs.at(-1)!;
  const lastTool = [...msgs].reverse().find((m) => m.role === 'tool');
  const task = msgs.find((m) => m.role === 'user' && /open the book "/.test(text(m)));
  if (task) {
    const title = text(task).match(/open the book "([^"]+)"/)![1];
    if (last.role === 'tool' && /Available copies: (\d+)/.test(text(last))) return { content: `There are ${text(last).match(/Available copies: (\d+)/)![1]} copies.` };
    const linkRef = lastTool && text(lastTool).match(new RegExp(`link "${title}" \\[ref=(e\\d+)\\]`))?.[1];
    if (linkRef) return { toolCalls: [{ name: 'browser_click', arguments: { element: title, target: linkRef } }] };
    return { toolCalls: [{ name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:4400/books' } }] };
  }
  if (/1 turn left/.test(text(last))) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
  if (/search the catalog for "Dune"/.test(text(last))) return { toolCalls: [{ name: 'browser_type', arguments: { element: 'Search', target: text(lastTool!).match(/textbox "[^"]+" \[ref=(e\d+)\]/)![1], text: 'Dune' } }] };
  if (/accessibility problems/.test(text(last))) return { toolCalls: [{ name: 'accessibility_scan', arguments: {} }] };
  const finding = (evidence: string[], action: string) => ({
    title: 'Borrowing a book fails with HTTP 500',
    page: 'books - borrow',
    observed: [{ statement: 'The loan request answered 500', evidence_ids: evidence }],
    ai_interpretation: { expected_behavior: 'The loan is created', actual_behavior: 'Server error', proposed_severity: 'major', confidence: 'high' },
    reproduction_steps: [{ step: 'Click Borrow', action_log_ref: action }],
  });
  if (last.role === 'tool' && /http_error/.test(text(last))) return { toolCalls: [{ name: 'record_finding', arguments: finding(['EV-probe-3'], 'ACT-003') }] };
  if (/Record this as a finding/.test(text(last))) return { toolCalls: [{ name: 'record_finding', arguments: finding(['EV-probe-run-13'], 'ACT-006') }] };
  if (last.role === 'tool' && /snapshot not included/.test(text(last))) return { toolCalls: [{ name: 'browser_snapshot', arguments: {} }] };
  return { content: 'unsure' };
}

/** The checks that call the endpoint directly: structured output, vision and long context. */
function endpoint(opts: { images?: boolean } = {}) {
  return fakeFetch((req) => {
    const content = JSON.stringify(req.messages);
    if (content.includes('image_url')) {
      if (opts.images === false) return { status: 400, body: { error: 'this model does not accept image input' } };
      return completion({ content: '{"reference":"LIB-4821-K","button":"Renew","error":"Copy unavailable"}' });
    }
    const code = content.match(/Reader access code: (KEY-\d+)/)?.[1];
    if (code) return completion({ content: code }, { usage: { prompt_tokens: Math.round(content.length / 4) } });
    if (req.response_format?.type === 'json_schema') {
      return completion({
        content: JSON.stringify({
          run_id: 'probe-run',
          charter_id: 'PL-01',
          findings: [
            {
              finding_id: 'F-1',
              title: 'Searching for an existing title returns no results',
              page: 'books - search',
              observed: [{ statement: 'The list shows 0 books after searching Dune', evidence_ids: ['EV-probe-run-13'] }],
              ai_interpretation: { expected_behavior: 'Dune is listed', actual_behavior: 'Empty list', proposed_severity: 'major', confidence: 'medium' },
              reproduction_steps: [{ step: 'Search for Dune', action_log_ref: 'ACT-006' }],
            },
          ],
        }),
      });
    }
    return { status: 500, body: { error: 'unexpected request in the test' } };
  });
}

test('a model that uses tool results across turns, picks tools by context and cites real IDs passes every check', async () => {
  const { fetchImpl } = endpoint();
  const r = await probeAgentic(NVIDIA_NIM, MODEL, { model: new ScriptedModel(capable), fetchImpl, env, spacingMs: 0, repeat: 3, shoot });
  assert.deepEqual(r.checks.map((c) => [c.check, c.verdict]), [
    ['multi_turn_tools', 'pass'],
    ['tool_selection', 'pass'],
    ['finding_schema', 'pass'],
    ['vision_unseen', 'pass'],
    ['long_context', 'pass'],
    ['stability', 'pass'],
  ]);
  assert.match(r.checks[1].detail, /5\/5/);
  assert.equal((r.checks[2].extra as any).via_structured_output.verdict, 'pass');
  const levels = (r.checks[4].extra as any).levels;
  assert.equal(levels.length, 3);
  assert.ok(levels.every((l: any) => typeof l.effective_prompt_tokens === 'number'), 'the effective length of each level is recorded');
  assert.ok(!JSON.stringify(r).includes(FAKE_KEY));
});

test('a model that ignores the tool result (clicks a ref it was never given) fails the multi-turn check', async () => {
  const model = new ScriptedModel((req, n) => (n === 0 ? { toolCalls: [{ name: 'browser_navigate', arguments: { url: 'x' } }] } : n === 1 ? { toolCalls: [{ name: 'browser_click', arguments: { element: 'book', target: 'e1' } }] } : { content: 'There are 3 copies.' }));
  const out = await multiTurnTools(asker(model, { latencies: [], failures: [] }, 0));
  assert.equal(out.verdict, 'fail');
  assert.match(out.detail, /clicked the ref from the result: false/);
});

test('a finding that cites evidence it was not given fails, and the count of unsupported IDs is recorded', async () => {
  const { fetchImpl } = endpoint();
  const inventing = new ScriptedModel((req, n) => {
    const t = capable(req);
    const f = t.toolCalls?.[0];
    if (f?.name === 'record_finding' && typeof f.arguments === 'object') {
      return { toolCalls: [{ name: 'record_finding', arguments: { ...f.arguments, observed: [{ statement: 'A crash dialog appeared', evidence_ids: ['EV-probe-run-99'] }] } }] };
    }
    return t;
  });
  const r = await probeAgentic(NVIDIA_NIM, MODEL, { model: inventing, fetchImpl, env, spacingMs: 0, repeat: 1, shoot });
  const finding = r.checks.find((c) => c.check === 'finding_schema')!;
  assert.equal(finding.verdict, 'fail');
  assert.equal((finding.extra as any).via_tool.unsupported_ids, 1);
});

test('an endpoint that rejects images fails vision as param_unsupported; the other checks still run', async () => {
  const { fetchImpl } = endpoint({ images: false });
  const r = await probeAgentic(NVIDIA_NIM, 'poolside/laguna-xs-2.1', { model: new ScriptedModel(capable), fetchImpl, env, spacingMs: 0, repeat: 1, shoot });
  const vision = r.checks.find((c) => c.check === 'vision_unseen')!;
  assert.deepEqual([vision.verdict, vision.failure_kind], ['fail', 'param_unsupported']);
  assert.equal(r.checks.length, 6);
});

test('an endpoint that is not serving makes the run inconclusive after the first check, without spending the rest', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 503, body: { error: 'down' } }));
  const r = await probeAgentic(NVIDIA_NIM, MODEL, { fetchImpl, env, spacingMs: 0 });
  assert.equal(r.checks.length, 1);
  assert.deepEqual([r.checks[0].verdict, r.checks[0].failure_kind], ['inconclusive', 'unavailable']);
  assert.equal(calls.length, 2, 'the first call and its single retry');
  assert.deepEqual(r.failures, ['unavailable']);
});

test('stability records the success rate and the failure kinds across repeats', async () => {
  let n = 0;
  const flaky = new ScriptedModel((req) => (n++ % 2 === 0 ? capable(req) : { content: 'I would type Dune somewhere.' }));
  const { fetchImpl } = endpoint();
  const r = await probeAgentic(NVIDIA_NIM, MODEL, { model: flaky, fetchImpl, env, spacingMs: 0, repeat: 4, shoot });
  const s = r.checks.find((c) => c.check === 'stability')!;
  assert.equal(s.verdict, 'fail');
  assert.match(s.detail, /^\d\/4 correct/);
});

test('situations and haystacks use fresh random values, and the haystack aims at the target length', () => {
  const refs = new Set(Array.from({ length: 5 }, () => situations()[1].messages.map((m) => text(m as { content?: unknown })).join('\n').match(/textbox "Search by title or author" \[ref=(e\d+)\]/)![1]));
  assert.ok(refs.size > 1);
  const h = snapshotHaystack(16_000);
  assert.ok(h.text.includes(h.code));
  assert.ok(h.text.length / 4 > 12_000 && h.text.length / 4 < 24_000, `about ${Math.round(h.text.length / 4)} tokens`);
});
