/**
 * The autonomous loop on the demo application, driven by a scripted policy instead of a language model.
 *
 *   npm run demo:agent        # writes the run to demo-runs/agent-demo-001/
 *
 * The policy reads only what a real model would get (the system prompt and the tool results in the
 * conversation) and answers with tool calls. It exercises the whole loop offline and for free: tool
 * definitions, fenced tool results, finding validation, budgets, the model log, then the harness, the
 * evidence gate and the review sheet. It proves the plumbing, not the judgment of any model.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { McpSession } from '../src/harness/session';
import { runGate, type GateReport } from '../src/gate/gate';
import { buildReviewSheet } from '../src/triage/review';
import { ScriptedModel, type CompletionRequest, type Message } from '../src/agent/model';
import { runAgent, PROMPT_VERSION, AGENT_VERSION, type AgentSummary } from '../src/agent/loop';
import { startDemoApp } from './server';

type Evidence = { id: string; type: string; summary: string; action: string };

/**
 * Everything the model is shown about actions and evidence: the session memory kept by the harness, and the
 * headers of the recent tool results. The policy reads it the way a model would.
 */
export function readConversation(messages: Message[]) {
  const tools = messages.filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool');
  const memoryText = (messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('SESSION MEMORY')) as { content: string } | undefined)?.content ?? '';
  const actions: string[] = [];
  const evidence: Evidence[] = [];
  const add = (e: Evidence) => {
    const known = evidence.find((x) => x.id === e.id);
    if (!known) evidence.push(e);
    else if (!known.summary && e.summary) known.summary = e.summary;
  };
  for (const m of memoryText.matchAll(/^- (ACT-\d+) \S+ "[^"]*" on [^\n]*?; evidence (.*)$/gm)) {
    actions.push(m[1]);
    for (const e of m[2].matchAll(/(EV-[A-Za-z0-9-]+-\d+) ([a-z_]+)/g)) add({ id: e[1], type: e[2], summary: '', action: m[1] });
  }
  for (const m of memoryText.matchAll(/^- (EV-[A-Za-z0-9-]+-\d+) \(([a-z_]+)\) (.*) \[(ACT-\d+)\]$/gm)) add({ id: m[1], type: m[2], summary: m[3], action: m[4] });
  for (const t of tools) {
    const action = t.content.match(/^action_id: (ACT-\d+)/m)?.[1];
    if (!action) continue;
    if (!actions.includes(action)) actions.push(action);
    for (const m of t.content.matchAll(/^- (EV-[A-Za-z0-9-]+-\d+) \(([a-z_]+)\): (.*)$/gm)) add({ id: m[1], type: m[2], summary: m[3], action });
  }
  const appUrl = (messages[0] as { content: string }).content.match(/^Application under test: (\S+)/m)?.[1] ?? '';
  return { tools, actions, evidence, appUrl, last: tools.at(-1)?.content ?? '' };
}

export function refIn(text: string, role: string, name: string): string | undefined {
  return text.split('\n').find((l) => l.includes(`${role} "${name}"`) && /\[ref=[^\]]+\]/.test(l))?.match(/\[ref=([^\]]+)\]/)?.[1];
}

/** The scripted policy for the demo application's subscribe form. */
export function demoPolicy(request: CompletionRequest, call: number) {
  const c = readConversation(request.messages);
  const actionOf = (n: number) => c.actions[n] ?? 'ACT-000';
  const interpretation = (severity: string, category: string, expected: string, actual: string) => ({
    expected_behavior: expected,
    actual_behavior: actual,
    proposed_severity: severity,
    category,
    confidence: 'high',
  });
  switch (call) {
    case 0:
      return { content: 'Opening the application.', toolCalls: [{ name: 'browser_navigate', arguments: { url: `${c.appUrl}/` } }] };
    case 1:
      return { toolCalls: [{ name: 'browser_type', arguments: { element: 'Email', target: refIn(c.last, 'textbox', 'Email') ?? '', text: 'reader@example.com' } }] };
    case 2:
      // The most recent page data that shows the button (older results are reduced to their headers).
      return { toolCalls: [{ name: 'browser_click', arguments: { element: 'Subscribe', target: [...c.tools].reverse().map((t) => refIn(t.content, 'button', 'Subscribe')).find(Boolean) ?? '' } }] };
    case 3:
      return { toolCalls: [{ name: 'browser_wait_for', arguments: { time: 1 } }] };
    case 4:
      return { toolCalls: [{ name: 'accessibility_scan', arguments: {} }] };
    case 5: {
      const click = actionOf(2);
      const http = c.evidence.find((e) => e.type === 'http_error');
      const consoleErr = c.evidence.find((e) => e.type === 'console' && /Subscription failed/.test(e.summary));
      const shot = c.evidence.find((e) => e.type === 'screenshot' && e.action === click);
      return {
        toolCalls: [
          {
            name: 'record_finding',
            arguments: {
              title: 'Subscribing fails with HTTP 500 and the page tells the user nothing',
              page: 'home - subscribe form',
              observed: [
                { statement: 'POST /api/subscribe answered 500 after the click on Subscribe', evidence_ids: [http?.id] },
                { statement: 'The console logged the failed subscription', evidence_ids: [consoleErr?.id] },
                { statement: 'No message is visible on the page after submitting', evidence_ids: [shot?.id] },
              ],
              ai_interpretation: interpretation('major', 'error-handling', 'The subscription succeeds or the page explains the error.', 'The request fails and nothing is shown.'),
              reproduction_steps: [
                { step: 'Open the home page', action_log_ref: actionOf(0) },
                { step: 'Type an email address', action_log_ref: actionOf(1) },
                { step: 'Click Subscribe', action_log_ref: click },
              ],
            },
          },
        ],
      };
    }
    case 6: {
      const axe = c.evidence.find((e) => e.type === 'axe_violations');
      return {
        toolCalls: [
          {
            name: 'record_finding',
            arguments: {
              title: 'The logo image has no text alternative for screen readers',
              page: 'home - header',
              observed: [{ statement: 'axe-core reports image-alt on the logo', evidence_ids: [axe?.id] }],
              ai_interpretation: interpretation('minor', 'accessibility', 'Images have a text alternative.', 'The logo has none.'),
              reproduction_steps: [{ step: 'Run an accessibility scan on the home page', action_log_ref: actionOf(4) }],
            },
          },
        ],
      };
    }
    default:
      return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'Covered the subscribe form and the header. Scripted policy, no language model.' } }] };
  }
}

export const DEMO_CHARTER = `DEMO-01: Explore the newsletter page of the demo application. Check that subscribing works and that the
page is usable with assistive technology. Time box: 10 actions.`;

export async function runAgentDemo(runsDir = resolve(__dirname, '..', 'demo-runs'), runId = 'agent-demo-001'): Promise<{ runDir: string; summary: AgentSummary; report: GateReport }> {
  const app = await startDemoApp();
  const runDir = join(runsDir, runId);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const session = new McpSession({ runId, runDir, charterId: 'DEMO-01', appUrl: app.url, allowedOrigins: [], stepBudget: 10 });
  const model = new ScriptedModel(demoPolicy, 'scripted/demo-policy');
  let summary: AgentSummary;
  try {
    await session.start();
    summary = await runAgent({ runId, charterId: 'DEMO-01', charter: DEMO_CHARTER, appUrl: app.url, runDir, model, session, stepBudget: 10, budgets: { maxTurns: 12 } });
  } finally {
    await session.finish({ agent: `autonomous loop ${AGENT_VERSION}`, model: model.id, prompt_version: PROMPT_VERSION, temperature: 0.2, demo: true, app: 'demo/app (this repository)' });
    await app.close();
  }
  const report = runGate(runDir);
  buildReviewSheet(runDir);
  return { runDir, summary: summary!, report };
}

if (require.main === module) {
  runAgentDemo()
    .then(({ runDir, summary, report }) => {
      console.log(`run: ${runDir}`);
      console.log(`stop: ${summary.stop_reason}, turns ${summary.turns}, tool calls ${summary.tool_calls}, findings ${summary.findings}`);
      console.log(`gate: ${report.findings_passed}/${report.findings_total} findings passed`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
