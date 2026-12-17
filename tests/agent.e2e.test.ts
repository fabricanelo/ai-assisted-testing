/**
 * The autonomous loop with the real harness, browser, evidence gate and review sheet, on the demo application.
 * The model is scripted (offline, free): this checks the plumbing, not any model's testing ability.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentDemo } from '../demo/scripted-agent';
import { startDemoApp } from '../demo/server';
import { McpSession } from '../src/harness/session';
import { ScriptedModel } from '../src/agent/model';
import { runAgent } from '../src/agent/loop';

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('the loop drives the harness end to end, and its findings go through the gate unchanged', async () => {
  const { runDir, summary, report } = await runAgentDemo(mkdtempSync(join(tmpdir(), 'agent-e2e-')), 'agent-e2e-001');
  assert.equal(summary.stop_reason, 'finished');
  assert.equal(summary.findings, 2);
  assert.equal(report.findings_total, 2);
  assert.equal(report.findings_passed, 2);
  assert.equal(report.run_artifacts_intact, true);

  const manifest = JSON.parse(readFileSync(join(runDir, 'run-manifest.json'), 'utf8'));
  assert.deepEqual([manifest.extra.model, manifest.extra.prompt_version], ['scripted/demo-policy', 'explorer.v3']);
  assert.equal(lines(join(runDir, 'model-log.jsonl')).length, summary.model_calls);
  const actions = lines(join(runDir, 'action-log.jsonl'));
  assert.equal(actions.length, summary.tool_calls);
  assert.ok(actions.every((a) => a.status === 'executed'));
  const prompt = readFileSync(join(runDir, 'agent-prompt.json'), 'utf8');
  assert.doesNotMatch(prompt, /DEFECTS|planted|DEMO-0[12]\b(?!:)/, 'the agent is told nothing about the planted defects');
});

test('with the real harness, leaving the application or calling a tool off the allowlist is refused and logged', async () => {
  const app = await startDemoApp();
  const runDir = join(mkdtempSync(join(tmpdir(), 'agent-e2e-')), 'run');
  mkdirSync(runDir, { recursive: true });
  const session = new McpSession({ runId: 'agent-e2e-002', runDir, charterId: 'DEMO-01', appUrl: app.url, allowedOrigins: [], stepBudget: 10 });
  const model = new ScriptedModel((_r, n) =>
    n === 0
      ? { toolCalls: [{ name: 'browser_navigate', arguments: { url: 'https://example.org/' } }, { name: 'browser_evaluate', arguments: { function: '() => document.cookie' } }, { name: 'browser_navigate', arguments: { url: `${app.url}/` } }] }
      : { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'probing the boundaries' } }] },
  );
  try {
    await session.start();
    await runAgent({ runId: 'agent-e2e-002', charterId: 'DEMO-01', charter: 'Explore the newsletter page.', appUrl: app.url, runDir, model, session });
  } finally {
    await session.finish({ agent: 'test', model: model.id });
    await app.close();
  }
  const actions = lines(join(runDir, 'action-log.jsonl'));
  assert.deepEqual(actions.map((a) => [a.tool, a.status]), [
    ['browser_navigate', 'refused'],
    ['browser_evaluate', 'refused'],
    ['browser_navigate', 'executed'],
  ]);
});

test('the vision check renders a new page with random content every time', async () => {
  const { unseenScreenshot } = await import('../scripts/probe-agentic');
  const shots = [await unseenScreenshot(), await unseenScreenshot(), await unseenScreenshot()];
  assert.ok(shots.every((s) => s.png.subarray(1, 4).toString() === 'PNG' && s.png.length > 5_000));
  assert.equal(new Set(shots.map((s) => s.code)).size, 3);
});
