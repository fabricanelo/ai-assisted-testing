/**
 * One autonomous exploration session with a real model, followed by the evidence gate and the review sheet.
 *
 *   npm run agent -- --app http://127.0.0.1:4400 --charter-file <charter.md> --charter-id PL-01 --run pilot-001
 *
 * Model: NVIDIA NIM free endpoints only (default: the provisional pilot model). The key is read from
 * NVIDIA_API_KEY for this terminal session; it never appears in the run files, which are redacted anyway.
 *
 * Guards before anything runs:
 *  - the model must be on the free-endpoint list (budget USD 0);
 *  - the application must be on this machine (localhost) unless --allow-remote-app is given, which is
 *    only for an application you own or are authorized to test;
 *  - the charter must not refer to a reference list of defects.
 *
 * Output: <runs-dir>/<run>/ with the action log, evidence, sealed manifest, model log, agent output, agent
 * summary, gate report and blind review sheet. runs-local/ is ignored by git: runs against a private
 * application stay on this machine.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { McpSession } from '../src/harness/session';
import { runGate } from '../src/gate/gate';
import { buildReviewSheet } from '../src/triage/review';
import { runAgent, assertBlindCharter, AGENT_VERSION, PROMPT_VERSION, type AgentSummary } from '../src/agent/loop';
import { NimChatModel } from '../src/agent/providers/nim-model';
import { NVIDIA_NIM, apiKey, redact } from '../src/agent/providers/openai-compatible';
import { PILOT_MODEL, assertFreeModel } from '../src/agent/providers/free-models';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

export function checkAppUrl(appUrl: string, allowRemote: boolean): URL {
  const url = new URL(appUrl);
  if (!LOCAL_HOSTS.includes(url.hostname) && !allowRemote) throw new Error(`${url.hostname} is not on this machine; pass --allow-remote-app only for an application you own`);
  return url;
}

async function main() {
  const { values } = parseArgs({
    options: {
      app: { type: 'string' },
      'charter-file': { type: 'string' },
      'charter-id': { type: 'string' },
      run: { type: 'string' },
      model: { type: 'string', default: PILOT_MODEL },
      'runs-dir': { type: 'string', default: 'runs-local' },
      'step-budget': { type: 'string', default: '30' },
      'max-turns': { type: 'string', default: '40' },
      'max-tokens': { type: 'string', default: '300000' },
      'max-minutes': { type: 'string', default: '15' },
      'max-output-tokens': { type: 'string', default: '2048' },
      temperature: { type: 'string', default: '0.2' },
      'allow-origin': { type: 'string', multiple: true, default: [] },
      'allow-remote-app': { type: 'boolean', default: false },
    },
  });
  for (const required of ['app', 'charter-file', 'charter-id', 'run'] as const) if (!values[required]) throw new Error(`--${required} is required`);
  if (!/^[A-Za-z0-9-]+$/.test(values.run!)) throw new Error('--run may contain only letters, digits and hyphens');

  assertFreeModel(values.model!);
  apiKey(NVIDIA_NIM); // fails early, without printing anything secret
  const app = checkAppUrl(values.app!, values['allow-remote-app']!);
  const charter = readFileSync(values['charter-file']!, 'utf8');
  assertBlindCharter(charter);

  const runDir = resolve(values['runs-dir']!, values.run!);
  if (existsSync(runDir)) throw new Error(`${runDir} already exists; choose another --run`);
  mkdirSync(runDir, { recursive: true });

  const temperature = Number(values.temperature);
  const model = new NimChatModel({ model: values.model! });
  const session = new McpSession({
    runId: values.run!,
    runDir,
    charterId: values['charter-id']!,
    appUrl: app.origin,
    allowedOrigins: values['allow-origin']!,
    stepBudget: Number(values['step-budget']),
  });

  let summary: AgentSummary | undefined;
  try {
    await session.start();
    summary = await runAgent({
      runId: values.run!,
      charterId: values['charter-id']!,
      charter,
      appUrl: app.origin,
      runDir,
      model,
      session,
      temperature,
      maxOutputTokens: Number(values['max-output-tokens']),
      budgets: { maxTurns: Number(values['max-turns']), maxTokens: Number(values['max-tokens']), maxWallMs: Number(values['max-minutes']) * 60_000 },
    });
  } finally {
    await session.finish({ agent: `autonomous loop ${AGENT_VERSION}`, model: model.id, prompt_version: PROMPT_VERSION, temperature });
  }
  const report = runGate(runDir);
  buildReviewSheet(runDir);

  console.log(`run: ${runDir}`);
  if (!summary) return;
  console.log(`stop: ${summary.stop_reason}${summary.stop_detail ? ` (${summary.stop_detail})` : ''}`);
  console.log(`turns ${summary.turns}, browser actions ${summary.tool_calls}, findings ${summary.findings}, tokens ${summary.tokens.prompt} in / ${summary.tokens.completion} out, ${Math.round(summary.wall_ms / 1000)} s`);
  console.log(`gate: ${report.findings_passed}/${report.findings_total} findings passed`);
  console.log(`review sheet: ${join(runDir, 'review')}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
