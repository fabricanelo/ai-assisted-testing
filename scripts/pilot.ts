/**
 * Feasibility pilot: the same model, charter, tools, configuration and budgets, against the two builds of a
 * private practice lab, in a random order the agent never learns.
 *
 *   npm run pilot -- --lab-dir ../qa-practice-lab --charter-file ../qa-practice-lab/charters/PL-01-reader-journeys.md \
 *                    --charter-id PL-01 --pilot pilot-01
 *   npm run pilot -- ... --dry-run          # scripted model, no key, no model call: checks the orchestration only
 *
 * For each session it starts the lab in a new process (fresh in-memory data), resets the data through the
 * lab's test endpoint, runs one session with a new browser and a new conversation, runs the gate and the
 * blind review sheet, and stops the lab. The URL, charter and everything the agent sees are identical for
 * both builds.
 *
 * Which session ran which build is written only to <pilot>/schedule.sealed.json, outside the session
 * folders. Open it after the human review of every session is complete, to score against the reference list.
 *
 * This is a feasibility pilot, not the evaluation experiment.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { writeJson } from '../src/shared/run-files';
import { NimChatModel } from '../src/agent/providers/nim-model';
import { NVIDIA_NIM, apiKey, redact } from '../src/agent/providers/openai-compatible';
import { assertFreeModel } from '../src/agent/providers/free-models';
import { ScriptedModel, type ChatModel } from '../src/agent/model';
import { assertBlindCharter } from '../src/agent/loop';
import { SESSION_OPTIONS, budgetsFrom, printSession, runSession } from './run-agent';

export type Build = 'regular' | 'with-defects';

/** A balanced schedule in random order: n sessions of each build. */
export function makeSchedule(pilot: string, perBuild: number, random: (max: number) => number = (max) => randomInt(max)): { session: string; build: Build }[] {
  const builds: Build[] = [...Array(perBuild).fill('regular'), ...Array(perBuild).fill('with-defects')];
  for (let i = builds.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [builds[i], builds[j]] = [builds[j], builds[i]];
  }
  return builds.map((build, i) => ({ session: `${pilot}-s${i + 1}`, build }));
}

async function healthy(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/api/health`)).ok;
  } catch {
    return false;
  }
}

async function startLab(labDir: string, build: Build, port: number): Promise<ChildProcess> {
  const url = `http://127.0.0.1:${port}`;
  if (await healthy(url)) throw new Error(`something already answers on ${url}; stop it first, so the pilot controls which build runs`);
  const child = spawn(process.execPath, [require.resolve('tsx/cli'), 'src/main.ts', '--mode', build, '--port', String(port)], { cwd: labDir, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await healthy(url)) return child;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error(`the lab did not start on ${url}`);
}

async function stopLab(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  child.kill();
  await exited;
}

/** Dry run: opens the application, reads it and finishes. No model call. */
const dryRunModel = (): ChatModel =>
  new ScriptedModel((req, n) => {
    const app = (req.messages[0] as { content: string }).content.match(/^Application under test: (\S+)/m)?.[1];
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${app}/login` } }] };
    if (n === 1) return { toolCalls: [{ name: 'browser_snapshot', arguments: {} }] };
    return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'dry run: orchestration check, no model' } }] };
  }, 'scripted/dry-run');

async function main() {
  const { values } = parseArgs({
    options: {
      ...SESSION_OPTIONS,
      'lab-dir': { type: 'string' },
      'charter-file': { type: 'string' },
      'charter-id': { type: 'string' },
      pilot: { type: 'string' },
      'sessions-per-build': { type: 'string', default: '3' },
      port: { type: 'string', default: '4400' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  for (const required of ['lab-dir', 'charter-file', 'charter-id', 'pilot'] as const) if (!values[required]) throw new Error(`--${required} is required`);
  if (!/^[A-Za-z0-9-]+$/.test(values.pilot!)) throw new Error('--pilot may contain only letters, digits and hyphens');
  const dryRun = values['dry-run']!;
  if (!dryRun) {
    assertFreeModel(values.model!);
    apiKey(NVIDIA_NIM);
  }
  const labDir = resolve(values['lab-dir']!);
  if (!existsSync(join(labDir, 'src', 'main.ts'))) throw new Error(`${labDir} does not look like the practice lab (src/main.ts missing)`);
  const charter = readFileSync(values['charter-file']!, 'utf8');
  assertBlindCharter(charter);

  const pilotDir = resolve(values['runs-dir']!, values.pilot!);
  if (existsSync(pilotDir)) throw new Error(`${pilotDir} already exists; choose another --pilot`);
  mkdirSync(pilotDir, { recursive: true });
  const port = Number(values.port);
  const app = new URL(`http://127.0.0.1:${port}`);
  const schedule = makeSchedule(values.pilot!, Number(values['sessions-per-build']));
  writeJson(join(pilotDir, 'schedule.sealed.json'), {
    note: 'Which build each session ran. Do not open before the human review of every session is complete.',
    created_at: new Date().toISOString(),
    schedule,
  });

  const settings = {
    model: dryRun ? 'scripted/dry-run' : values.model,
    charter_id: values['charter-id'],
    step_budget: Number(values['step-budget']),
    budgets: budgetsFrom(values),
    max_output_tokens: Number(values['max-output-tokens']),
    temperature: Number(values.temperature),
  };
  const sessions: Record<string, unknown>[] = [];
  for (const [i, { session, build }] of schedule.entries()) {
    console.log(`\n[${i + 1}/${schedule.length}] ${session}`);
    const lab = await startLab(labDir, build, port);
    try {
      const { runDir, summary, report } = await runSession({
        run: session,
        runsDir: pilotDir,
        app,
        charter,
        charterId: values['charter-id']!,
        model: dryRun ? dryRunModel() : new NimChatModel({ model: values.model! }),
        temperature: settings.temperature,
        stepBudget: settings.step_budget,
        maxOutputTokens: settings.max_output_tokens,
        budgets: settings.budgets,
        resetUrl: `${app.origin}/api/test/reset`,
      });
      printSession(runDir, summary, report);
      sessions.push({ session, stop_reason: summary.stop_reason, findings: summary.findings, gate_passed: report.findings_passed, turns: summary.turns, model_requests: summary.model_requests, provider_failures: summary.provider_failures, tokens: summary.tokens, wall_ms: summary.wall_ms });
    } catch (err) {
      console.error(`  session failed: ${redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY)}`);
      sessions.push({ session, error: redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY).slice(0, 300) });
    } finally {
      await stopLab(lab);
    }
  }
  // The summary lists sessions without their build, so it can be read before the review.
  writeJson(join(pilotDir, 'pilot-summary.json'), { pilot: values.pilot, dry_run: dryRun, settings, sessions });
  console.log(`\npilot: ${pilotDir}\nreview each session's review/ folder before opening schedule.sealed.json`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
