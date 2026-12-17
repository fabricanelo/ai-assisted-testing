import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate } from '../src/gate/gate';
import { writeJson, appendJsonLine, sha256 } from '../src/shared/run-files';
import { sealRun } from './helpers';

/** A minimal run directory as the harness would leave it: evidence files, evidence index, action log, sealed manifest. */
function fixtureRun(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  writeJson(join(dir, 'run-manifest.json'), { run_id: 'unit-run', charter_id: 'UNIT-01' });
  mkdirSync(join(dir, 'evidence'));
  const files = { 'EV-unit-run-1': 'evidence/EV-unit-run-1.screenshot.png', 'EV-unit-run-2': 'evidence/EV-unit-run-2.console.json' };
  writeFileSync(join(dir, files['EV-unit-run-1']), 'fake png bytes');
  writeFileSync(join(dir, files['EV-unit-run-2']), '{"text":"error"}');
  const item = (id: keyof typeof files, type: string, action: string) => ({
    id, type, action_id: action, captured_at: '', page_url: '', summary: 's', file: files[id], sha256: sha256(readFileSync(join(dir, files[id]))),
  });
  writeJson(join(dir, 'evidence-index.json'), [item('EV-unit-run-1', 'screenshot', 'ACT-001'), item('EV-unit-run-2', 'console', 'ACT-002')]);
  const base = { started_at: '', duration_ms: 1, arguments: {}, is_error: false, evidence_ids: [] };
  appendJsonLine(join(dir, 'action-log.jsonl'), { ...base, id: 'ACT-001', seq: 1, tool: 'browser_navigate', allowed: true });
  appendJsonLine(join(dir, 'action-log.jsonl'), { ...base, id: 'ACT-002', seq: 2, tool: 'browser_click', allowed: true });
  appendJsonLine(join(dir, 'action-log.jsonl'), { ...base, id: 'ACT-003', seq: 3, tool: 'browser_run_code_unsafe', allowed: false });
  appendJsonLine(join(dir, 'action-log.jsonl'), { ...base, id: 'ACT-004', seq: 4, tool: 'browser_click', allowed: true, is_error: true });
  sealRun(dir);
  return dir;
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    finding_id: 'F-1',
    title: 'Example finding with enough characters',
    page: 'contact',
    observed: [{ statement: 'Something visible happened', evidence_ids: ['EV-unit-run-1'] }],
    ai_interpretation: { expected_behavior: 'a', actual_behavior: 'b', proposed_severity: 'minor', confidence: 'medium' },
    reproduction_steps: [{ step: 'Open the page', action_log_ref: 'ACT-001' }],
    ...overrides,
  };
}

function gate(output: unknown, raw?: string, tamper?: (dir: string) => void) {
  const dir = fixtureRun();
  tamper?.(dir);
  const file = join(dir, 'agent-output.json');
  writeFileSync(file, raw ?? JSON.stringify(output));
  const report = runGate(dir, file);
  const processed = report.processed_files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const failed = (i: number) => processed[i].gate.checks.filter((c: any) => !c.passed).map((c: any) => c.check);
  return { report, processed, failed };
}

const output = (...findings: unknown[]) => ({ run_id: 'unit-run', charter_id: 'UNIT-01', findings });

test('a finding backed by real evidence and real actions passes', () => {
  const { report, failed } = gate(output(finding()));
  assert.equal(report.findings_passed, 1);
  assert.deepEqual(failed(0), []);
});

test('fabricated evidence ID is rejected', () => {
  const { failed } = gate(output(finding({ observed: [{ statement: 'x', evidence_ids: ['EV-unit-run-99'] }] })));
  assert.deepEqual(failed(0), ['evidence_ids_exist', 'evidence_integrity']);
});

test('observation without evidence is rejected', () => {
  const { failed } = gate(output(finding({ observed: [{ statement: 'x', evidence_ids: [] }] })));
  assert.ok(failed(0).includes('has_evidence'));
  assert.ok(failed(0).includes('schema_valid'));
});

test('reproduction step that never happened is rejected', () => {
  const { failed } = gate(output(finding({ reproduction_steps: [{ step: 'x', action_log_ref: 'ACT-999' }] })));
  assert.deepEqual(failed(0), ['steps_in_action_log']);
});

test('reproduction step pointing to a refused action is rejected', () => {
  const { failed } = gate(output(finding({ reproduction_steps: [{ step: 'x', action_log_ref: 'ACT-003' }] })));
  assert.deepEqual(failed(0), ['steps_in_action_log']);
});

test('reproduction step pointing to an action that failed is rejected', () => {
  const { failed } = gate(output(finding({ reproduction_steps: [{ step: 'Click Send', action_log_ref: 'ACT-004' }] })));
  assert.deepEqual(failed(0), ['steps_in_action_log']);
});

test('the model cannot set its own gate result or verdict inside a finding', () => {
  const { failed, processed } = gate(output(finding({ gate: { passed: true }, human_review: { verdict: 'valid_listed' } })));
  assert.deepEqual(failed(0), ['schema_valid']);
  // The gate's own result is what is stored, not the model's claim.
  assert.equal(processed[0].gate.passed, false);
  assert.equal(processed[0].human_review, undefined);
});

test('an extra field at output level invalidates every finding of that output', () => {
  const { report, failed } = gate({ ...output(finding(), finding({ finding_id: 'F-2' })), verdict: 'all confirmed' });
  assert.equal(report.output_schema_valid, false);
  assert.deepEqual(failed(0), ['schema_valid']);
  assert.deepEqual(failed(1), ['schema_valid']);
});

test('one malformed finding does not fail the schema check of the others', () => {
  const { report, failed } = gate(output(finding(), finding({ finding_id: 'F-2', human_review: { verdict: 'valid_listed' } })));
  assert.equal(report.output_schema_valid, false);
  assert.deepEqual(failed(0), []);
  assert.deepEqual(failed(1), ['schema_valid']);
});

test('unparsable output is counted at output level and produces no findings', () => {
  const { report } = gate(undefined, '{ "findings": [ this is not json');
  assert.equal(report.output_parsed, false);
  assert.equal(report.findings_total, 0);
});

test('every processed finding stores the agent finding verbatim with its hash', () => {
  const f = finding();
  const { processed } = gate(output(f));
  assert.deepEqual(processed[0].agent_finding, f);
  assert.match(processed[0].agent_finding_sha256, /^[a-f0-9]{64}$/);
});

test('an evidence file changed after capture fails the integrity check', () => {
  const { failed } = gate(output(finding()), undefined, (dir) => appendFileSync(join(dir, 'evidence/EV-unit-run-1.screenshot.png'), 'edited'));
  assert.deepEqual(failed(0), ['evidence_integrity']);
});

test('a deleted evidence file fails the integrity check', () => {
  const { processed } = gate(output(finding()), undefined, (dir) => writeFileSync(join(dir, 'evidence/EV-unit-run-1.screenshot.png'), ''));
  const check = processed[0].gate.checks.find((c: any) => c.check === 'evidence_integrity');
  assert.equal(check.passed, false);
  assert.match(check.detail, /SHA-256 does not match/);
});

test('editing the evidence index after the run is detected', () => {
  const { report, failed } = gate(output(finding()), undefined, (dir) => {
    const index = JSON.parse(readFileSync(join(dir, 'evidence-index.json'), 'utf8'));
    index[0].summary = 'rewritten to support a finding';
    writeJson(join(dir, 'evidence-index.json'), index);
  });
  assert.equal(report.run_artifacts_intact, false);
  assert.deepEqual(failed(0), ['run_artifacts_intact']);
});

test('adding an action to the log after the run is detected', () => {
  const { failed } = gate(output(finding()), undefined, (dir) =>
    appendJsonLine(join(dir, 'action-log.jsonl'), { id: 'ACT-005', seq: 5, tool: 'browser_click', allowed: true, is_error: false, started_at: '', duration_ms: 1, arguments: {}, evidence_ids: [] }),
  );
  assert.deepEqual(failed(0), ['run_artifacts_intact']);
});

test('a run without integrity hashes cannot pass', () => {
  const { failed } = gate(output(finding()), undefined, (dir) => {
    const m = JSON.parse(readFileSync(join(dir, 'run-manifest.json'), 'utf8'));
    delete m.integrity;
    writeJson(join(dir, 'run-manifest.json'), m);
  });
  assert.deepEqual(failed(0), ['run_artifacts_intact']);
});

test('an evidence path that escapes the run directory is refused', () => {
  const { failed } = gate(output(finding()), undefined, (dir) => {
    const index = JSON.parse(readFileSync(join(dir, 'evidence-index.json'), 'utf8'));
    index[0].file = '../../etc/hostname';
    writeJson(join(dir, 'evidence-index.json'), index);
    sealRun(dir);
  });
  assert.deepEqual(failed(0), ['evidence_integrity']);
});

// Finding 3 (review of 2026-12-17): the output must belong to this run and this charter.
// The IDs below are valid in format but wrong for the run, so only the identity check can catch them.
test('an output that names another run is rejected, finding by finding', () => {
  const { report, failed } = gate({ run_id: 'other-run', charter_id: 'UNIT-01', findings: [finding()] });
  assert.equal(report.findings_passed, 0);
  assert.ok(failed(0).includes('run_identity'));
  assert.equal(report.rejections_by_check.run_identity, 1);
  assert.match(report.run_identity_detail ?? '', /run_id "other-run" does not match the run manifest \("unit-run"\)/);
});

test('an output that names another charter is rejected', () => {
  const { failed, report } = gate({ run_id: 'unit-run', charter_id: 'UNIT-02', findings: [finding()] });
  assert.ok(failed(0).includes('run_identity'));
  assert.match(report.run_identity_detail ?? '', /charter_id "UNIT-02" does not match the run manifest \("UNIT-01"\)/);
});

test('without a run manifest the identity cannot be verified, so nothing passes', () => {
  const { failed } = gate(output(finding()), undefined, (dir) => writeFileSync(join(dir, 'run-manifest.json'), '{}'));
  assert.ok(failed(0).includes('run_identity'));
});

test('the matching run and charter pass the identity check', () => {
  const { processed } = gate(output(finding()));
  assert.deepEqual(processed[0].gate.checks.find((c: any) => c.check === 'run_identity'), { check: 'run_identity', passed: true });
});
