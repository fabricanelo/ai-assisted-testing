/**
 * Compares pilots session by session, with the measures of docs/pilot-protocol.md.
 *
 *   npm run compare:pilots -- runs-local/pilot-01 runs-local/pilot-02 [--phase2 phase2.json] [--out comparison]
 *
 * Coverage and repetition are recomputed from what the harness recorded (action log, page responses, evidence
 * index), the same way for every agent version, so pilots run with different agents stay comparable.
 * Precision comes from the human review stored in processed/*.json; recall and F1 need the phase 2 matching,
 * made after the schedule is unsealed:
 *
 *   { "pilot-01-s1": { "build": "regular" },
 *     "pilot-01-s2": { "build": "with-defects", "reference_size": 9, "detected": ["…"] } }
 *
 * Without a review or the matching, those measures are reported as undefined or pending, never estimated.
 * It reads run folders only; it calls no model.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { SessionMemory } from '../src/agent/memory';
import type { ToolCallResult } from '../src/harness/session';

type Phase2 = Record<string, { build: 'regular' | 'with-defects'; reference_size?: number; detected?: string[] }>;
const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const pct = (x: number | null) => (x === null ? 'undefined' : `${(x * 100).toFixed(1)} %`);

export function measureSession(dir: string, phase2?: Phase2) {
  const name = basename(dir);
  const summary = existsSync(join(dir, 'agent-summary.json')) ? readJson(join(dir, 'agent-summary.json')) : {};
  const gate = existsSync(join(dir, 'gate-report.json')) ? readJson(join(dir, 'gate-report.json')) : {};
  const evidence = new Map<string, { id: string; type: string; summary: string }>((existsSync(join(dir, 'evidence-index.json')) ? readJson(join(dir, 'evidence-index.json')) : []).map((e: { id: string }) => [e.id, e]));
  const actions = lines(join(dir, 'action-log.jsonl'));
  const modelLog = lines(join(dir, 'model-log.jsonl')).filter((e) => e.usage);

  // Replay the session through the same memory the agent 0.2 uses: coverage and cycles, measured alike for all.
  const memory = new SessionMemory();
  let cycleSince = 0;
  let inCycles = 0;
  let cyclesFound = 0;
  for (const a of actions) {
    const file = a.response_file ? join(dir, String(a.response_file).replace(/\\/g, '/')) : '';
    const text = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
    const result: ToolCallResult = { action_id: a.id, allowed: a.allowed, is_error: a.is_error, status: a.status, text, evidence: (a.evidence_ids ?? []).map((id: string) => evidence.get(id)).filter(Boolean) };
    memory.record(a.tool, a.arguments ?? {}, result, 0);
    const c = memory.detectCycle(cycleSince);
    if (c) {
      cyclesFound += 1;
      inCycles += c.actions.length;
      cycleSince = memory.actions.length;
    }
  }

  // Human review (phase 1) from the processed findings.
  const processedDir = join(dir, 'processed');
  const reviews = existsSync(processedDir) ? readdirSync(processedDir).filter((f) => f.endsWith('.json')).map((f) => readJson(join(processedDir, f)).human_review?.verdict as string | undefined) : [];
  const count = (v: string[]) => reviews.filter((r) => r && v.includes(r)).length;
  const valid = count(['valid_listed', 'valid_unlisted']);
  const incorrect = count(['incorrect']);
  const findings = Number(gate.findings_total ?? summary.findings ?? 0);
  const reviewed = reviews.filter(Boolean).length;
  // Only over a complete review: a partial one would show a precision that the remaining verdicts could change.
  const precision = reviewed === findings && valid + incorrect > 0 ? valid / (valid + incorrect) : null;

  // Recall and F1: with-defects sessions after phase 2 only.
  const p2 = phase2?.[name];
  let recall: number | null | 'pending' | 'not applicable' = 'pending';
  if (p2?.build === 'regular') recall = 'not applicable';
  if (p2?.build === 'with-defects' && p2.reference_size) recall = (p2.detected?.length ?? 0) / p2.reference_size;
  const f1 = typeof recall === 'number' && precision !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;

  const prompts = modelLog.map((e) => e.usage.prompt).filter((x: unknown): x is number => typeof x === 'number');
  return {
    session: name,
    agent: `${summary.agent_version ?? '?'} / ${summary.prompt_version ?? '?'}`,
    model: summary.model ?? '?',
    stop_reason: summary.stop_reason ?? '?',
    turns: summary.turns ?? 0,
    browser_actions: actions.length,
    refused_actions: actions.filter((a) => a.status === 'refused').length,
    failed_actions: actions.filter((a) => a.status === 'failed').length,
    /** Executed actions that the browser answered with an error (a bad ref, a disabled element). Same count for every agent version. */
    tool_errors: actions.filter((a) => a.status === 'executed' && a.is_error).length,
    guards: summary.guards ?? null,
    tokens: { prompt: summary.tokens?.prompt ?? 0, completion: summary.tokens?.completion ?? 0, per_turn_first: prompts[0] ?? null, per_turn_last: prompts.at(-1) ?? null, per_turn_max: prompts.length ? Math.max(...prompts) : null },
    coverage: memory.coverage(),
    repetition: { cycles: cyclesFound, actions_in_cycles: inCycles, share: actions.length ? inCycles / actions.length : 0 },
    findings: { produced: findings, passed_gate: gate.findings_passed ?? 0, rejected_by_gate: gate.findings_rejected ?? 0, reviewed, valid, incorrect, duplicate: count(['duplicate']), inconclusive: count(['inconclusive']) },
    precision,
    recall,
    f1,
    build: p2?.build ?? 'sealed',
    review_complete: reviewed === findings,
  };
}

export function measurePilot(dir: string, phase2?: Phase2) {
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, 'run-manifest.json')))
    .sort()
    .map((d) => measureSession(join(dir, d), phase2));
}

type Row = ReturnType<typeof measureSession>;

export function toMarkdown(pilots: { pilot: string; sessions: Row[] }[]): string {
  const out: string[] = ['# Pilot comparison', ''];
  const cols: [string, (r: Row) => string][] = [
    ['Agent / prompt', (r) => r.agent],
    ['Model', (r) => r.model],
    ['Build', (r) => r.build],
    ['Stop reason', (r) => r.stop_reason],
    ['Turns', (r) => String(r.turns)],
    ['Browser actions (refused, failed)', (r) => `${r.browser_actions} (${r.refused_actions}, ${r.failed_actions})`],
    ['Tool errors (executed actions answered with an error)', (r) => String(r.tool_errors)],
    [
      'Safeguards: refs fixed / held back, URLs resolved, recovery snapshots, findings refused',
      (r) => {
        const g = r.guards as { targets: { normalized: number; blocked: number }; relative_urls_resolved: number; tool_errors: { recovery_snapshots: number }; findings: { rejected: Record<string, number> } } | null;
        if (!g) return 'n/a (agent before 0.3)';
        const refused = Object.entries(g.findings.rejected).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
        return `${g.targets.normalized} / ${g.targets.blocked}, ${g.relative_urls_resolved}, ${g.tool_errors.recovery_snapshots}, ${refused}`;
      },
    ],
    ['Tokens in / out', (r) => `${r.tokens.prompt} / ${r.tokens.completion}`],
    ['Prompt per turn: first → last (max)', (r) => (r.tokens.per_turn_first === null ? 'n/a' : `${r.tokens.per_turn_first} → ${r.tokens.per_turn_last} (${r.tokens.per_turn_max})`)],
    ['Coverage: pages / distinct actions / distinct states', (r) => `${r.coverage.pages} / ${r.coverage.distinct_actions} / ${r.coverage.distinct_states}`],
    ['Repetitive actions (in cycles)', (r) => `${r.repetition.actions_in_cycles} of ${r.browser_actions} (${(r.repetition.share * 100).toFixed(0)} %)`],
    ['Findings produced / passed gate', (r) => `${r.findings.produced} / ${r.findings.passed_gate}`],
    ['Reviewed: valid / incorrect / duplicate / inconclusive', (r) => (r.findings.produced ? `${r.findings.valid} / ${r.findings.incorrect} / ${r.findings.duplicate} / ${r.findings.inconclusive}${r.review_complete ? '' : ' (review incomplete)'}` : 'nothing to review')],
    ['Precision', (r) => (r.precision !== null ? pct(r.precision) : !r.findings.produced ? 'undefined (no findings)' : !r.review_complete ? 'pending (review incomplete)' : 'undefined (none judged valid or incorrect)')],
    ['Recall', (r) => (typeof r.recall === 'number' ? pct(r.recall) : r.recall === 'pending' ? 'pending phase 2' : 'not applicable (regular build)')],
    ['F1', (r) => (r.f1 === null ? (typeof r.recall === 'number' ? 'undefined' : 'pending / not applicable') : pct(r.f1))],
  ];
  const sessions = pilots.flatMap((p) => p.sessions);
  out.push(`| Measure | ${sessions.map((s) => s.session).join(' | ')} |`, `|---|${sessions.map(() => '---').join('|')}|`);
  for (const [label, f] of cols) out.push(`| ${label} | ${sessions.map(f).join(' | ')} |`);
  out.push(
    '',
    'Notes:',
    '- Precision is undefined when no finding was judged valid or incorrect; it is never shown as 100 %.',
    '- Recall and F1 apply to the with-defects build only and need the phase 2 matching (after the schedule is unsealed).',
    '- Coverage and repetition are recomputed from the harness records, alike for every agent version.',
    '- One session per build per pilot: a feasibility sample. No statistical conclusion follows from it.',
  );
  return out.join('\n') + '\n';
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { phase2: { type: 'string' }, out: { type: 'string', default: 'pilot-comparison' } } });
  if (!positionals.length) throw new Error('give one or more pilot folders, e.g. runs-local/pilot-01 runs-local/pilot-02');
  const phase2: Phase2 | undefined = values.phase2 ? readJson(values.phase2) : undefined;
  const pilots = positionals.map((dir) => ({ pilot: basename(dir), sessions: measurePilot(dir, phase2) }));
  writeFileSync(`${values.out}.json`, JSON.stringify(pilots, null, 2) + '\n');
  const md = toMarkdown(pilots);
  writeFileSync(`${values.out}.md`, md);
  console.log(md);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
