import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDemo } from '../demo/run-demo';
import { readJsonLines, type ActionLogEntry } from '../src/shared/run-files';

// End to end on the demo application: real browser, real Playwright MCP server, real harness and gate.
// The agent is scripted, so this checks the pipeline, not the quality of any AI model.
test('the pipeline captures evidence and refuses what it must; the gate rejects what it can check, but not a false statement with real evidence', { timeout: 120_000 }, async () => {
  const { runDir, report } = await runDemo(mkdtempSync(join(tmpdir(), 'demo-')), 'demo-test');

  const actions = readJsonLines<ActionLogEntry>(join(runDir, 'action-log.jsonl'));
  assert.deepEqual(actions.map((a) => [a.tool, a.allowed]), [
    ['browser_navigate', true],
    ['browser_type', true],
    ['browser_click', true],
    ['browser_wait_for', true],
    ['harness_axe_scan', true],
    ['browser_navigate', false], // another origin
    ['browser_evaluate', false], // not on the allowlist
  ]);
  assert.ok(actions.slice(0, 5).every((a) => !a.is_error), 'the allowed actions ran without errors');

  const evidence = JSON.parse(readFileSync(join(runDir, 'evidence-index.json'), 'utf8')) as { type: string; summary: string }[];
  assert.ok(evidence.some((e) => e.type === 'http_error' && e.summary.startsWith('HTTP 500 for POST')), 'DEMO-01: HTTP 500 captured');
  assert.ok(evidence.some((e) => e.type === 'console' && e.summary.includes('Subscription failed with status 500')), 'DEMO-01: console error captured');
  assert.ok(evidence.some((e) => e.type === 'axe_violations' && e.summary.includes('image-alt')), 'DEMO-02: missing alt text captured');

  const manifest = JSON.parse(readFileSync(join(runDir, 'run-manifest.json'), 'utf8'));
  assert.match(manifest.integrity.evidence_index_sha256, /^[a-f0-9]{64}$/);
  assert.match(manifest.integrity.action_log_sha256, /^[a-f0-9]{64}$/);

  assert.equal(report.findings_total, 6);
  assert.equal(report.findings_passed, 3);
  assert.equal(report.findings_rejected, 3);
  type GateResult = { passed: boolean; checks: { check: string; passed: boolean }[] };
  const processed: Record<string, GateResult> = Object.fromEntries(
    readdirSync(join(runDir, 'processed')).map((f) => {
      const p = JSON.parse(readFileSync(join(runDir, 'processed', f), 'utf8'));
      return [p.agent_finding.finding_id ?? f, p.gate as GateResult];
    }),
  );
  const failed = (id: string) => processed[id].checks.filter((c) => !c.passed).map((c) => c.check);
  assert.equal(processed['F-1'].passed, true);
  assert.equal(processed['F-2'].passed, true);
  assert.ok(failed('F-3').includes('evidence_ids_exist'), 'invented evidence is rejected');
  assert.ok(failed('F-4').includes('steps_in_action_log'), 'a refused step cannot support a finding');
  assert.ok(failed('F-5').includes('schema_valid'), 'the agent cannot give itself a verdict');
  // Integrity is not validity: F-6 cites real, unchanged evidence for a false statement, so it passes the gate.
  assert.equal(processed['F-6'].passed, true, 'the gate checks that evidence is real, not that it supports the claim');

  const sheet = readFileSync(join(runDir, 'review', 'review-sheet.md'), 'utf8');
  assert.ok(existsSync(join(runDir, 'review', 'reviews.template.json')));
  assert.doesNotMatch(sheet, /passed the gate|rejected by/i, 'the review sheet is blind to the gate result');
  assert.doesNotMatch(sheet, /invented|self-approved|deliberately|trap|planted/i, 'nothing in the sheet tells the reviewer which findings are traps');
});
