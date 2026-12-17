import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSession } from '../src/harness/session';
import { readJsonLines, type ActionLogEntry } from '../src/shared/run-files';
import { startDemoApp } from '../demo/server';

async function withSession(stepBudget: number, fn: (session: McpSession, url: string, runDir: string) => Promise<void>) {
  const app = await startDemoApp();
  const runDir = mkdtempSync(join(tmpdir(), 'session-'));
  const session = new McpSession({ runId: 'session-test', runDir, charterId: 'TEST', appUrl: app.url, allowedOrigins: [], stepBudget });
  await session.start();
  try {
    await fn(session, app.url, runDir);
  } finally {
    await session.finish();
    await app.close();
  }
}

// Finding 1 (review of 2026-12-17): the accessibility scan is an action and must count against the budget.
test('the step budget applies to every action, the accessibility scan included', { timeout: 90_000 }, async () => {
  await withSession(1, async (session, url, runDir) => {
    const first = await session.callTool('browser_navigate', { url: `${url}/` });
    assert.equal(first.allowed, true);
    const axe = await session.runAxe();
    assert.equal(axe.allowed, false, 'a scan beyond the budget is refused');
    assert.match(axe.text, /step budget of 1 exhausted/);
    assert.deepEqual(axe.evidence, [], 'a refused scan captures no evidence');
    const log = readJsonLines<ActionLogEntry>(join(runDir, 'action-log.jsonl'));
    assert.deepEqual(log.map((a) => [a.tool, a.allowed]), [['browser_navigate', true], ['harness_axe_scan', false]]);
  });
});

// Finding 2: the HTTP server can receive requests at the same time. Actions must still run one at a time,
// so the log is in sequence order and every evidence item belongs to the action that produced it.
test('concurrent requests are executed one at a time, in order, with their own evidence', { timeout: 90_000 }, async () => {
  await withSession(10, async (session, url, runDir) => {
    await session.callTool('browser_navigate', { url: `${url}/` });
    const results = await Promise.all([
      session.callTool('browser_navigate', { url: `${url}/` }),
      session.runAxe(),
      session.callTool('browser_navigate', { url: `${url}/` }),
      session.runAxe(),
    ]);
    assert.deepEqual(results.map((r) => r.action_id), ['ACT-002', 'ACT-003', 'ACT-004', 'ACT-005'], 'IDs follow the order the calls were made');

    const log = readJsonLines<ActionLogEntry>(join(runDir, 'action-log.jsonl'));
    assert.deepEqual(log.map((a) => a.seq), [1, 2, 3, 4, 5], 'the log is written in sequence order');
    for (let i = 1; i < log.length; i++) {
      const previousEnd = Date.parse(log[i - 1].started_at) + log[i - 1].duration_ms;
      assert.ok(Date.parse(log[i].started_at) >= previousEnd, `${log[i].id} started after ${log[i - 1].id} ended`);
    }
    const evidence = JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as { id: string; action_id: string }[];
    for (const entry of log) {
      for (const id of entry.evidence_ids) assert.equal(evidence.find((e) => e.id === id)?.action_id, entry.id, `${id} belongs to ${entry.id}`);
    }
  });
});

test('no action is accepted after the session is finished', { timeout: 60_000 }, async () => {
  const app = await startDemoApp();
  const session = new McpSession({ runId: 'closed', runDir: mkdtempSync(join(tmpdir(), 'session-')), charterId: 'TEST', appUrl: app.url, allowedOrigins: [], stepBudget: 5 });
  await session.start();
  await session.finish();
  await assert.rejects(session.callTool('browser_navigate', { url: `${app.url}/` }), /session is finished/);
  await assert.rejects(session.runAxe(), /session is finished/);
  await app.close();
});

// Finding 1 (review of 2026-12-17): extra manifest metadata must not overwrite what the harness owns.
test('extra manifest metadata cannot overwrite identity, integrity, configuration or version fields', { timeout: 60_000 }, async () => {
  for (const reserved of ['run_id', 'charter_id', 'app_url', 'step_budget', 'actions', 'harness_version', 'integrity', 'allowed_tools', 'browser', 'started_at', 'extra']) {
    const app = await startDemoApp();
    const runDir = mkdtempSync(join(tmpdir(), 'session-'));
    const session = new McpSession({ runId: 'meta', runDir, charterId: 'TEST', appUrl: app.url, allowedOrigins: [], stepBudget: 3 });
    await session.start();
    await assert.rejects(session.finish({ [reserved]: 'forged' }), /not an allowed manifest field/, reserved);
    await session.finish({ agent: 'scripted' }); // the session is still usable and closes normally
    const manifest = JSON.parse(readFileSync(join(runDir, 'run-manifest.json'), 'utf8'));
    assert.equal(manifest.run_id, 'meta');
    assert.equal(manifest.charter_id, 'TEST');
    assert.equal(manifest.step_budget, 3);
    assert.deepEqual(manifest.extra, { agent: 'scripted' });
    assert.ok(!JSON.stringify(manifest).includes('forged'));
    await app.close();
  }
});

test('extra manifest metadata is limited to short text, numbers and booleans', { timeout: 60_000 }, async () => {
  const app = await startDemoApp();
  const session = new McpSession({ runId: 'meta2', runDir: mkdtempSync(join(tmpdir(), 'session-')), charterId: 'TEST', appUrl: app.url, allowedOrigins: [], stepBudget: 3 });
  await session.start();
  await assert.rejects(session.finish({ agent: { nested: true } } as never), /must be a string, number or boolean/);
  await assert.rejects(session.finish({ notes: 'x'.repeat(1001) }), /longer than 1000/);
  await session.finish({ agent: 'scripted', model: 'none', prompt_version: 'v2', demo: true, notes: 'ok' });
  await app.close();
});

// Finding 2: an action that throws is still logged, as a failure distinct from a refusal, and the queue keeps working.
test('an action that fails during execution is logged as a failure, invents no evidence, and does not block the queue', { timeout: 90_000 }, async () => {
  await withSession(10, async (session, url, runDir) => {
    await session.callTool('browser_navigate', { url: `${url}/` });
    const internals = session as unknown as { client: { callTool: (...a: unknown[]) => Promise<unknown> } };
    const real = internals.client.callTool.bind(internals.client);
    internals.client.callTool = async () => {
      throw new Error('simulated MCP transport failure');
    };
    const failed = await session.callTool('browser_click', { element: 'Subscribe', target: 'e1' });
    internals.client.callTool = real;
    assert.equal(failed.allowed, true);
    assert.equal(failed.is_error, true);
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.evidence, [], 'no evidence is invented for a failed action');

    const after = await session.callTool('browser_navigate', { url: `${url}/` });
    assert.equal(after.status, 'executed', 'the queue still works after a failure');

    const log = readJsonLines<ActionLogEntry>(join(runDir, 'action-log.jsonl'));
    assert.deepEqual(log.map((a) => [a.seq, a.status]), [[1, 'executed'], [2, 'failed'], [3, 'executed']]);
    assert.deepEqual(log[1].error, { phase: 'execution', name: 'Error', message: 'simulated MCP transport failure' });

    const refused = await session.callTool('browser_evaluate', {});
    assert.equal(refused.status, 'refused', 'a policy refusal is not a failure');
  });
});

test('a failure while capturing evidence keeps the action and only the evidence that was really captured', { timeout: 90_000 }, async () => {
  await withSession(10, async (session, url, runDir) => {
    const internals = session as unknown as { collector: { captureAfterAction: (...a: unknown[]) => Promise<string[]> } };
    internals.collector.captureAfterAction = async () => {
      throw new Error('simulated screenshot failure');
    };
    const result = await session.callTool('browser_navigate', { url: `${url}/` });
    assert.equal(result.status, 'failed');
    assert.equal(result.is_error, true);
    const log = readJsonLines<ActionLogEntry>(join(runDir, 'action-log.jsonl'));
    assert.equal(log[0].error?.phase, 'evidence_capture');
    assert.deepEqual(log[0].evidence_ids, []);
    const evidence = JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as unknown[];
    assert.equal(evidence.length, 0, 'nothing is added to the evidence index for it');
  });
});
