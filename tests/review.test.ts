import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate } from '../src/gate/gate';
import { applyReviews, buildReviewSheet } from '../src/triage/review';
import { writeJson, appendJsonLine, sha256 } from '../src/shared/run-files';
import { sealRun } from './helpers';

// Reviewer name used only by automated tests. Real reviews are always made by a person.
const FIXTURE_REVIEWER = 'unit-test-fixture';

function gatedRun(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  writeJson(join(dir, 'run-manifest.json'), { run_id: 'unit-run', charter_id: 'UNIT-01' });
  mkdirSync(join(dir, 'evidence'));
  writeFileSync(join(dir, 'evidence/x.png'), 'png');
  writeJson(join(dir, 'evidence-index.json'), [{ id: 'EV-unit-run-1', type: 'screenshot', action_id: 'ACT-001', captured_at: '', page_url: '', summary: 'shot', file: 'evidence/x.png', sha256: sha256('png') }]);
  appendJsonLine(join(dir, 'action-log.jsonl'), { id: 'ACT-001', seq: 1, tool: 'browser_navigate', allowed: true, started_at: '', duration_ms: 1, arguments: {}, is_error: false, evidence_ids: [] });
  sealRun(dir);
  const f = (id: string, ev: string) => ({
    finding_id: id, title: 'Example finding with enough characters', page: 'contact',
    observed: [{ statement: 'Something visible', evidence_ids: [ev] }],
    ai_interpretation: { expected_behavior: 'a', actual_behavior: 'b', proposed_severity: 'minor', confidence: 'low' },
    reproduction_steps: [{ step: 'Open', action_log_ref: 'ACT-001' }],
  });
  writeFileSync(join(dir, 'agent-output.json'), JSON.stringify({ run_id: 'unit-run', charter_id: 'UNIT-01', findings: [f('F-1', 'EV-unit-run-1'), f('F-2', 'EV-unit-run-404')] }));
  runGate(dir);
  return dir;
}

const review = (over: Record<string, unknown>) => ({ id: 'unit-run/F-1', reviewer: FIXTURE_REVIEWER, reviewed_at: '2026-12-15T12:00:00Z', review_minutes: 3, ...over });

function apply(dir: string, reviews: unknown[]) {
  const file = join(dir, 'reviews.json');
  writeFileSync(file, JSON.stringify(reviews));
  return applyReviews(dir, file);
}

test('review sheet lists every finding, including gate-rejected ones, without showing the gate result', () => {
  const dir = gatedRun();
  const { sheet } = buildReviewSheet(dir);
  assert.match(sheet, /unit-run\/F-1/);
  assert.match(sheet, /unit-run\/F-2/);
  assert.doesNotMatch(sheet, /passed|rejected by the gate|evidence_ids_exist/i);
  // A cited ID that is not in the index is flagged as a fact, which the reviewer needs anyway.
  assert.match(sheet, /EV-unit-run-404`: \*\*not found in the evidence index\*\*/);
});

test('a complete review is validated and stored in the processed finding', () => {
  const dir = gatedRun();
  const r = apply(dir, [review({ verdict: 'valid_unlisted', human_severity: 'minor' })]);
  assert.deepEqual(r.errors, []);
  const stored = JSON.parse(readFileSync(join(dir, 'processed', 'F-1.json'), 'utf8'));
  assert.equal(stored.human_review.verdict, 'valid_unlisted');
});

test('incorrect without a reason is refused', () => {
  const r = apply(gatedRun(), [review({ verdict: 'incorrect' })]);
  assert.equal(r.errors.length, 1);
});

test('duplicate without duplicate_of is refused', () => {
  const r = apply(gatedRun(), [review({ verdict: 'duplicate' })]);
  assert.equal(r.errors.length, 1);
});

test('inconclusive without notes is refused', () => {
  const r = apply(gatedRun(), [review({ verdict: 'inconclusive' })]);
  assert.equal(r.errors.length, 1);
});

test('a review without a reviewer is refused', () => {
  const r = apply(gatedRun(), [review({ verdict: 'valid_unlisted', reviewer: '' })]);
  assert.deepEqual(r.errors.map((e) => e.error), ['reviewer is required']);
});

test('a review for an unknown finding is refused', () => {
  const r = apply(gatedRun(), [review({ id: 'unit-run/F-9', verdict: 'valid_unlisted' })]);
  assert.equal(r.errors.length, 1);
});

test('a run without findings gets a review sheet too, with nothing to review', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-empty-'));
  writeJson(join(dir, 'run-manifest.json'), { run_id: 'unit-run', charter_id: 'UNIT-01' });
  writeJson(join(dir, 'evidence-index.json'), []);
  appendJsonLine(join(dir, 'action-log.jsonl'), { id: 'ACT-001', seq: 1, tool: 'browser_navigate', allowed: true, started_at: '', duration_ms: 1, arguments: {}, is_error: false, evidence_ids: [] });
  sealRun(dir);
  writeFileSync(join(dir, 'agent-output.json'), JSON.stringify({ run_id: 'unit-run', charter_id: 'UNIT-01', findings: [] }));
  assert.equal(runGate(dir).findings_total, 0);
  const { sheet } = buildReviewSheet(dir);
  assert.match(sheet, /# Review sheet: unit-run/);
});
