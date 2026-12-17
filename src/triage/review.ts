import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, runPaths, writeJson, type EvidenceItem } from '../shared/run-files';
import { formatErrors, validateProcessed } from '../shared/schemas';

type Processed = { id: string; agent_finding: any; gate: unknown; human_review?: unknown };

function loadProcessed(runDir: string): { file: string; data: Processed }[] {
  const dir = runPaths(runDir).processedDir;
  if (!existsSync(dir)) return []; // a run without findings: the gate wrote no processed files
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
    .map((f) => ({ file: join(dir, f), data: readJson<Processed>(join(dir, f)) }));
}

/**
 * Builds the human review sheet for a run.
 * The gate result is deliberately NOT shown, so it cannot bias the reviewer (blind review).
 * Every finding is listed, including the ones the gate rejected.
 */
export function buildReviewSheet(runDir: string): { sheet: string; template: string } {
  const paths = runPaths(runDir);
  const evidence = new Map(readJson<EvidenceItem[]>(paths.evidenceIndex).map((e) => [e.id, e]));
  const findings = loadProcessed(runDir);
  mkdirSync(paths.reviewDir, { recursive: true });

  const lines: string[] = [
    `# Review sheet: ${readJson<{ run_id: string }>(paths.gateReport).run_id}`,
    '',
    'Review every finding **in the application**, not only on paper: reproduce it before marking it valid.',
    'The gate result is hidden on purpose. Record verdicts in `reviews.json` (template next to this file).',
    'A cited evidence ID being real does not mean the evidence supports the statement: open the evidence and judge that yourself.',
    '',
    'Verdicts: `valid_listed` · `valid_unlisted` · `duplicate` (needs `duplicate_of`) · `incorrect` (needs `rejection_reason`) · `inconclusive` (needs `notes`).',
    '',
  ];
  for (const { data } of findings) {
    const f = data.agent_finding ?? {};
    lines.push(`## ${data.id}: ${f.title ?? '(no title)'}`, '', `**Page:** ${f.page ?? '?'}`, '', '**Observed (each statement with the evidence it cites):**', '');
    for (const o of Array.isArray(f.observed) ? f.observed : []) {
      lines.push(`- ${o?.statement ?? '?'}`);
      for (const id of Array.isArray(o?.evidence_ids) ? o.evidence_ids : []) {
        const e = evidence.get(id);
        lines.push(e ? `  - \`${id}\` (${e.type}): ${e.summary}${e.file ? ` [file](../${e.file})` : ''}` : `  - \`${id}\`: **not found in the evidence index**`);
      }
    }
    const ai = f.ai_interpretation ?? {};
    lines.push('', '**AI interpretation (not verified):**', '', `- Expected: ${ai.expected_behavior ?? '?'}`, `- Actual: ${ai.actual_behavior ?? '?'}`);
    if (ai.suspected_cause) lines.push(`- Suspected cause: ${ai.suspected_cause}`);
    lines.push(`- Proposed severity: ${ai.proposed_severity ?? '?'} · Confidence: ${ai.confidence ?? '?'}`, '', '**Reproduction steps (from the action log):**', '');
    (Array.isArray(f.reproduction_steps) ? f.reproduction_steps : []).forEach((s: any, i: number) => lines.push(`${i + 1}. ${s?.step ?? '?'} (\`${s?.action_log_ref ?? '?'}\`)`));
    lines.push('', '---', '');
  }
  const template = findings.map(({ data }) => ({
    id: data.id,
    verdict: null,
    human_severity: null,
    review_minutes: null,
    notes: '',
    reviewer: '',
    reviewed_at: null,
  }));
  const sheet = lines.join('\n');
  writeFileSync(join(paths.reviewDir, 'review-sheet.md'), sheet);
  writeJson(join(paths.reviewDir, 'reviews.template.json'), template);
  return { sheet, template: JSON.stringify(template) };
}

export type ApplyResult = { applied: string[]; errors: { id: string; error: string }[] };

/**
 * Applies human reviews to processed findings. Each review is validated against the
 * processed-finding schema before anything is written; invalid reviews are reported, not saved.
 */
export function applyReviews(runDir: string, reviewsFile: string): ApplyResult {
  const reviews = readJson<any[]>(reviewsFile);
  const byId = new Map(loadProcessed(runDir).map((p) => [p.data.id, p]));
  const result: ApplyResult = { applied: [], errors: [] };

  for (const review of reviews) {
    const target = byId.get(review?.id);
    if (!target) {
      result.errors.push({ id: String(review?.id), error: 'no processed finding with this id' });
      continue;
    }
    if (!review.reviewer || String(review.reviewer).trim() === '') {
      result.errors.push({ id: review.id, error: 'reviewer is required' });
      continue;
    }
    const { id: _id, ...humanReview } = review;
    for (const key of Object.keys(humanReview)) if (humanReview[key] === null || humanReview[key] === '') delete humanReview[key];
    const updated = { ...target.data, human_review: humanReview };
    if (!validateProcessed(updated)) {
      result.errors.push({ id: review.id, error: formatErrors(validateProcessed) });
      continue;
    }
    writeJson(target.file, updated);
    result.applied.push(review.id);
  }
  return result;
}
