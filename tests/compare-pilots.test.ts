/** The pilot comparison: measures as the protocol defines them, and undefined or pending where they must be. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measurePilot, toMarkdown } from '../scripts/compare-pilots';

function session(pilot: string, name: string, verdicts: string[]) {
  const dir = join(pilot, name);
  mkdirSync(join(dir, 'processed'), { recursive: true });
  writeFileSync(join(dir, 'run-manifest.json'), JSON.stringify({ run_id: name }));
  writeFileSync(join(dir, 'agent-summary.json'), JSON.stringify({ agent_version: '0.2.0', prompt_version: 'explorer.v4', model: 'm', stop_reason: 'finished', turns: 3, findings: verdicts.length, tokens: { prompt: 900, completion: 30 } }));
  writeFileSync(join(dir, 'gate-report.json'), JSON.stringify({ findings_total: verdicts.length, findings_passed: verdicts.length, findings_rejected: 0 }));
  writeFileSync(join(dir, 'evidence-index.json'), '[]');
  writeFileSync(join(dir, 'action-log.jsonl'), JSON.stringify({ id: 'ACT-001', tool: 'browser_navigate', arguments: { url: 'http://a/x' }, status: 'executed', evidence_ids: [] }) + '\n');
  writeFileSync(join(dir, 'model-log.jsonl'), [JSON.stringify({ usage: { prompt: 300 } }), JSON.stringify({ usage: { prompt: 320 } })].join('\n') + '\n');
  verdicts.forEach((v, i) => writeFileSync(join(dir, 'processed', `F-${i + 1}.json`), JSON.stringify({ human_review: v ? { verdict: v } : undefined })));
}

test('precision, recall and F1 follow the protocol; nothing is estimated or shown as 100 % by default', () => {
  const pilot = mkdtempSync(join(tmpdir(), 'cmp-'));
  session(pilot, 'p-s1', []);
  session(pilot, 'p-s2', ['valid_listed', 'incorrect', 'duplicate', 'valid_unlisted']);
  session(pilot, 'p-s3', ['valid_listed', '']);
  const before = measurePilot(pilot);
  assert.equal(before[0].precision, null);
  assert.equal(before[0].recall, 'pending');
  assert.equal(before[1].precision, 2 / 3, 'duplicates are excluded from precision');
  assert.equal(before[2].review_complete, false);
  const md = toMarkdown([{ pilot: 'p', sessions: before }]);
  assert.match(md, /undefined \(no findings\)/);
  assert.match(md, /pending phase 2/);
  assert.match(md, /\(review incomplete\)/);
  assert.equal(before[2].precision, null, 'no precision over a partial review');
  assert.match(md, /pending \(review incomplete\)/);
  assert.doesNotMatch(md, /100\.0 %/);

  const after = measurePilot(pilot, { 'p-s1': { build: 'with-defects', reference_size: 9, detected: [] }, 'p-s2': { build: 'with-defects', reference_size: 9, detected: ['X1', 'X2', 'X3'] }, 'p-s3': { build: 'regular' } });
  assert.equal(after[0].recall, 0);
  assert.equal(after[0].f1, null, 'no precision, so no F1');
  assert.equal(after[1].recall, 3 / 9);
  assert.ok(Math.abs((after[1].f1 as number) - (2 * (2 / 3) * (1 / 3)) / (2 / 3 + 1 / 3)) < 1e-9);
  assert.equal(after[2].recall, 'not applicable');
  assert.deepEqual(after[1].tokens, { prompt: 900, completion: 30, per_turn_first: 300, per_turn_last: 320, per_turn_max: 320 });
});
