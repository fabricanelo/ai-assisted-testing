/**
 * One autonomous exploration session with a real model, followed by the evidence gate and the review sheet.
 *
 *   npm run agent -- --app http://127.0.0.1:4400 --charter-file <charter.md> --charter-id PL-01 --run pilot-001 \
 *                    [--reset-url http://127.0.0.1:4400/api/test/reset]
 *
 * Model: NVIDIA NIM free endpoints only (default: the provisional pilot model). The key is read from
 * NVIDIA_API_KEY for this terminal session; it never appears in the run files, which are redacted anyway.
 *
 * Guards before anything runs:
 *  - the model must be on the free-endpoint list (budget USD 0);
 *  - the application must be on this machine (localhost) unless --allow-remote-app is given, which is
 *    only for an application you own or are authorized to test;
 *  - the charter must not refer to a reference list of defects;
 *  - the run directory must not exist yet.
 *
 * Every session gets a new browser, a new browser context and a new conversation. With --reset-url, the
 * application's test data is reset (POST) before the session starts, and the result is recorded.
 *
 * Output: <runs-dir>/<run>/ with the action log, evidence, sealed manifest, model log, agent output, agent
 * summary, gate report and blind review sheet. runs-local/ is ignored by git: runs against a private
 * application stay on this machine.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { McpSession } from '../src/harness/session';
import { runGate, type GateReport } from '../src/gate/gate';
import { buildReviewSheet } from '../src/triage/review';
import { runAgent, assertBlindCharter, AGENT_VERSION, PROMPT_VERSION, type AgentSummary, type Budgets } from '../src/agent/loop';
import { NimChatModel } from '../src/agent/providers/nim-model';
import { NVIDIA_NIM, apiKey, redact } from '../src/agent/providers/openai-compatible';
import { PILOT_MODEL, assertFreeModel } from '../src/agent/providers/free-models';
import type { ChatModel } from '../src/agent/model';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

export function checkAppUrl(appUrl: string, allowRemote: boolean): URL {
  const url = new URL(appUrl);
  if (!LOCAL_HOSTS.includes(url.hostname) && !allowRemote) throw new Error(`${url.hostname} is not on this machine; pass --allow-remote-app only for an application you own`);
  return url;
}

/** Resets the application's test data. Same origin as the application only. */
export async function resetData(resetUrl: string, app: URL): Promise<string> {
  const url = new URL(resetUrl);
  if (url.origin !== app.origin) throw new Error('--reset-url must be on the application origin');
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error(`data reset failed: POST ${url.pathname} answered ${res.status}`);
  return `test data reset before the session: POST ${url.pathname} answered ${res.status}`;
}

export type SessionPlan = {
  run: string;
  runsDir: string;
  app: URL;
  charter: string;
  charterId: string;
  model: ChatModel;
  temperature: number;
  stepBudget: number;
  maxOutputTokens: number;
  budgets: Partial<Budgets>;
  allowedOrigins?: string[];
  resetUrl?: string;
};

export async function runSession(plan: SessionPlan): Promise<{ runDir: string; summary: AgentSummary; report: GateReport }> {
  assertBlindCharter(plan.charter);
  const runDir = resolve(plan.runsDir, plan.run);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists; choose another run name`);
  mkdirSync(runDir, { recursive: true });
  const notes = plan.resetUrl ? await resetData(plan.resetUrl, plan.app) : 'no data reset requested';

  const session = new McpSession({ runId: plan.run, runDir, charterId: plan.charterId, appUrl: plan.app.origin, allowedOrigins: plan.allowedOrigins ?? [], stepBudget: plan.stepBudget });
  let summary: AgentSummary | undefined;
  try {
    await session.start();
    summary = await runAgent({
      runId: plan.run,
      charterId: plan.charterId,
      charter: plan.charter,
      appUrl: plan.app.origin,
      runDir,
      model: plan.model,
      session,
      stepBudget: plan.stepBudget,
      temperature: plan.temperature,
      maxOutputTokens: plan.maxOutputTokens,
      budgets: plan.budgets,
    });
  } finally {
    await session.finish({ agent: `autonomous loop ${AGENT_VERSION}`, model: plan.model.id, prompt_version: PROMPT_VERSION, temperature: plan.temperature, notes });
  }
  const report = runGate(runDir);
  buildReviewSheet(runDir);
  return { runDir, summary: summary!, report };
}

export function printSession(runDir: string, s: AgentSummary, report: GateReport): void {
  console.log(`run: ${runDir}`);
  console.log(`stop: ${s.stop_reason}${s.stop_detail ? ` (${s.stop_detail})` : ''}`);
  console.log(
    `turns ${s.turns}, model requests ${s.model_requests}, browser actions ${s.tool_calls}, findings ${s.findings}, tokens ${s.tokens.prompt} in / ${s.tokens.completion} out, ${Math.round(s.wall_ms / 1000)} s` +
      (Object.keys(s.provider_failures).length ? `, provider failures ${JSON.stringify(s.provider_failures)}` : ''),
  );
  console.log(`gate: ${report.findings_passed}/${report.findings_total} findings passed`);
}

export const SESSION_OPTIONS = {
  model: { type: 'string', default: PILOT_MODEL },
  'runs-dir': { type: 'string', default: 'runs-local' },
  'step-budget': { type: 'string', default: '50' },
  'max-turns': { type: 'string', default: '60' },
  'max-tokens': { type: 'string', default: '400000' },
  'max-requests': { type: 'string', default: '120' },
  'max-minutes': { type: 'string', default: '15' },
  'max-output-tokens': { type: 'string', default: '2048' },
  temperature: { type: 'string', default: '0.2' },
} as const;

export function budgetsFrom(values: Record<string, unknown>): Partial<Budgets> {
  return {
    maxTurns: Number(values['max-turns']),
    maxTokens: Number(values['max-tokens']),
    maxModelRequests: Number(values['max-requests']),
    maxWallMs: Number(values['max-minutes']) * 60_000,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      ...SESSION_OPTIONS,
      app: { type: 'string' },
      'charter-file': { type: 'string' },
      'charter-id': { type: 'string' },
      run: { type: 'string' },
      'reset-url': { type: 'string' },
      'allow-origin': { type: 'string', multiple: true, default: [] },
      'allow-remote-app': { type: 'boolean', default: false },
    },
  });
  for (const required of ['app', 'charter-file', 'charter-id', 'run'] as const) if (!values[required]) throw new Error(`--${required} is required`);
  if (!/^[A-Za-z0-9-]+$/.test(values.run!)) throw new Error('--run may contain only letters, digits and hyphens');
  assertFreeModel(values.model!);
  apiKey(NVIDIA_NIM); // fails early, without printing anything secret

  const { runDir, summary, report } = await runSession({
    run: values.run!,
    runsDir: values['runs-dir']!,
    app: checkAppUrl(values.app!, values['allow-remote-app']!),
    charter: readFileSync(values['charter-file']!, 'utf8'),
    charterId: values['charter-id']!,
    model: new NimChatModel({ model: values.model! }),
    temperature: Number(values.temperature),
    stepBudget: Number(values['step-budget']),
    maxOutputTokens: Number(values['max-output-tokens']),
    budgets: budgetsFrom(values),
    allowedOrigins: values['allow-origin'],
    resetUrl: values['reset-url'],
  });
  printSession(runDir, summary, report);
  console.log(`review sheet: ${join(runDir, 'review')}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
