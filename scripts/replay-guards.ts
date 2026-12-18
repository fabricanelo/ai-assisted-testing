/**
 * What the agent 0.3 safeguards would have done in a session that ran without them.
 *
 * Replays the session's action log and recorded MCP responses through the session memory, and reports, for each
 * action, whether its element refs would have been normalized or held back and whether a relative URL would have
 * been resolved; then checks the session's findings, in order, as record_finding would have. Nothing is executed
 * and the session folder is only read. This is a retrospective check on the data that motivated the safeguards,
 * not a measure of how a new session would go: a model that is told why a call or a finding was refused may
 * act differently afterwards.
 *
 *   npm run replay:guards -- <session dir> [--app-url http://127.0.0.1:4400]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionMemory } from '../src/agent/memory';
import { checkFinding, normalizeTargets, resolveAppUrl, type FindingInput, type RecordedFinding } from '../src/agent/guards';
import type { ToolCallResult } from '../src/harness/session';

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const readLines = (p: string) => readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

export type ReplayReport = {
  actions: number;
  targets: { action: string; tool: string; verdict: 'normalized' | 'blocked'; detail: string }[];
  urls: { action: string; original: string; resolved: string }[];
  findings: { id: string; title: string; verdict: string; detail?: string }[];
};

export function replaySession(dir: string, appUrl: string): ReplayReport {
  const memory = new SessionMemory();
  const evidence = new Map<string, { id: string; type: string; summary: string }>((existsSync(join(dir, 'evidence-index.json')) ? readJson(join(dir, 'evidence-index.json')) : []).map((e: { id: string }) => [e.id, e]));
  const report: ReplayReport = { actions: 0, targets: [], urls: [], findings: [] };
  for (const a of readLines(join(dir, 'action-log.jsonl'))) {
    report.actions += 1;
    const args = a.arguments ?? {};
    if (a.tool === 'browser_navigate' && typeof args.url === 'string') {
      const r = resolveAppUrl(args.url, appUrl, memory.pageUrl());
      if (r.resolved) report.urls.push({ action: a.id, original: args.url, resolved: r.url });
    } else if (a.tool !== 'harness_axe_scan') {
      const t = normalizeTargets(args, memory.latestSnapshot());
      if (t.problem) report.targets.push({ action: a.id, tool: a.tool, verdict: 'blocked', detail: t.problem });
      else if (t.fixes.length) report.targets.push({ action: a.id, tool: a.tool, verdict: 'normalized', detail: t.fixes.map((f) => `${f.original} → ${f.normalized}`).join(', ') });
    }
    const file = a.response_file ? join(dir, String(a.response_file).replace(/\\/g, '/')) : '';
    const text = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
    const result: ToolCallResult = { action_id: a.id, allowed: a.allowed, is_error: a.is_error, status: a.status, text, evidence: (a.evidence_ids ?? []).map((id: string) => evidence.get(id)).filter(Boolean) };
    memory.record(a.tool, args, result, 0);
  }
  const output = existsSync(join(dir, 'agent-output.json')) ? readJson(join(dir, 'agent-output.json')) : { findings: [] };
  const recorded: RecordedFinding[] = [];
  for (const f of output.findings as (FindingInput & { finding_id: string })[]) {
    const check = checkFinding(f, recorded, { typeOf: (id) => memory.evidenceType(id), hasAction: (id) => memory.hasAction(id), textOf: (id) => memory.evidenceText(id) });
    const title = String(f.title ?? '');
    if (check.ok) {
      recorded.push({ id: f.finding_id, title, evidence_ids: [...new Set((f.observed ?? []).flatMap((o) => (Array.isArray(o.evidence_ids) ? o.evidence_ids.map(String) : [])))] });
      report.findings.push({ id: f.finding_id, title, verdict: check.similarTitle ? `recorded (title close to ${check.similarTitle})` : 'recorded' });
    } else report.findings.push({ id: f.finding_id, title, verdict: `refused: ${check.reason}`, detail: check.message });
  }
  return report;
}

if (process.argv[1] && /replay-guards\.ts$/.test(process.argv[1])) {
  const dir = process.argv[2];
  const i = process.argv.indexOf('--app-url');
  const appUrl = i > 0 ? process.argv[i + 1] : 'http://127.0.0.1:4400';
  if (!dir) {
    console.error('usage: replay-guards <session dir> [--app-url URL]');
    process.exit(2);
  }
  const r = replaySession(dir, appUrl);
  console.log(`actions replayed: ${r.actions}`);
  console.log(`\nelement refs (${r.targets.length}):`);
  for (const t of r.targets) console.log(`  ${t.action} ${t.tool}: ${t.verdict} — ${t.detail}`);
  console.log(`\nrelative URLs resolved (${r.urls.length}):`);
  for (const u of r.urls) console.log(`  ${u.action}: ${u.original} → ${u.resolved}`);
  console.log(`\nfindings (${r.findings.length}):`);
  for (const f of r.findings) console.log(`  ${f.id} ${f.verdict} — ${f.title}${f.detail ? `\n      ${f.detail}` : ''}`);
}
