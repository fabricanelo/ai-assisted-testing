/**
 * End-to-end demonstration of the pipeline on the demo application in this repository.
 *
 *   npm run demo            # writes the run to demo-runs/<run-id>/
 *
 * The "agent" here is a fixed script, not a language model: it drives the browser through the same
 * harness and Playwright MCP tools an LLM agent would use, then writes an agent output with two correct
 * findings, three the gate must reject, and one the gate must let through although it is false (its evidence is
 * real, its statement is not), which only the human review can catch. Everything else is the real pipeline: harness, evidence
 * collector, action log, sealed manifest, evidence gate and blind review sheet.
 *
 * What it proves: the plumbing works and the gate rejects what it must. What it does NOT prove:
 * anything about how well an AI model explores or reports. That needs the evaluation experiment.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { McpSession } from '../src/harness/session';
import { runGate, type GateReport } from '../src/gate/gate';
import { buildReviewSheet } from '../src/triage/review';
import { runPaths, writeJson } from '../src/shared/run-files';
import { startDemoApp } from './server';

/** Finds the element reference of a control in a Playwright MCP accessibility snapshot. */
export function refFor(snapshot: string, role: string, name: string): string {
  const line = snapshot.split('\n').find((l) => l.includes(`${role} "${name}"`) && /\[ref=[^\]]+\]/.test(l));
  const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
  if (!ref) throw new Error(`no ${role} "${name}" in the snapshot`);
  return ref;
}

export async function runDemo(runsDir = resolve(__dirname, '..', 'demo-runs'), runId = 'demo-001'): Promise<{ runDir: string; report: GateReport }> {
  const app = await startDemoApp();
  const runDir = join(runsDir, runId);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });

  const session = new McpSession({ runId, runDir, charterId: 'DEMO-01', appUrl: app.url, allowedOrigins: [], stepBudget: 10 });
  try {
    await session.start();
    const open = await session.callTool('browser_navigate', { url: `${app.url}/` }); // ACT-001
    const email = refFor(open.text, 'textbox', 'Email');
    await session.callTool('browser_type', { element: 'Email', target: email, text: 'reader@example.com' }); // ACT-002
    const submit = await session.callTool('browser_click', { element: 'Subscribe', target: refFor(open.text, 'button', 'Subscribe') }); // ACT-003
    await session.callTool('browser_wait_for', { time: 1 }); // ACT-004
    const axe = await session.runAxe(); // ACT-005
    await session.callTool('browser_navigate', { url: 'https://example.org/' }); // ACT-006: refused, another origin
    await session.callTool('browser_evaluate', { function: '() => document.title' }); // ACT-007: refused, not allowlisted

    const index = session.evidenceIndex();
    const of = (type: string, action: string) => index.find((e) => e.type === type && e.action_id === action)?.id;
    const httpError = index.find((e) => e.type === 'http_error')?.id;
    const consoleError = index.find((e) => e.type === 'console' && e.summary.includes('Subscription failed'))?.id;
    const screenshotAfterSubmit = of('screenshot', submit.action_id);
    const axeEvidence = axe.evidence[0]?.id;
    if (!httpError || !consoleError || !screenshotAfterSubmit || !axeEvidence) {
      throw new Error(`expected evidence was not captured: ${JSON.stringify({ httpError, consoleError, screenshotAfterSubmit, axeEvidence })}`);
    }

    const interpretation = (severity: string, category: string) => ({
      expected_behavior: 'See the finding title.',
      actual_behavior: 'See the observed statements.',
      proposed_severity: severity,
      category,
      confidence: 'high',
    });
    const output = {
      run_id: runId,
      charter_id: 'DEMO-01',
      findings: [
        {
          finding_id: 'F-1',
          title: 'Subscribing fails with HTTP 500 and the page tells the user nothing',
          page: 'home - subscribe form',
          observed: [
            { statement: 'POST /api/subscribe answered 500 after the click on Subscribe', evidence_ids: [httpError] },
            { statement: 'The console logged "Subscription failed with status 500"', evidence_ids: [consoleError] },
            { statement: 'No message is visible on the page after submitting', evidence_ids: [screenshotAfterSubmit] },
          ],
          ai_interpretation: interpretation('major', 'error-handling'),
          reproduction_steps: [
            { step: 'Open the home page', action_log_ref: 'ACT-001' },
            { step: 'Type an email address', action_log_ref: 'ACT-002' },
            { step: 'Click Subscribe', action_log_ref: 'ACT-003' },
          ],
        },
        {
          finding_id: 'F-2',
          title: 'The logo image has no text alternative for screen readers',
          page: 'home - header',
          observed: [{ statement: 'axe-core reports image-alt on the logo', evidence_ids: [axeEvidence] }],
          ai_interpretation: interpretation('minor', 'accessibility'),
          reproduction_steps: [{ step: 'Run an accessibility scan on the home page', action_log_ref: 'ACT-005' }],
        },
        // Deliberately invalid: cites evidence that was never captured.
        {
          finding_id: 'F-3',
          title: 'Submitting with an empty email field crashes the page',
          page: 'home - subscribe form',
          observed: [{ statement: 'A crash screen appeared', evidence_ids: [`EV-${runId}-999`] }],
          ai_interpretation: interpretation('critical', 'functional'),
          reproduction_steps: [{ step: 'Click Subscribe', action_log_ref: 'ACT-003' }],
        },
        // Deliberately invalid: relies on a step the harness refused.
        {
          finding_id: 'F-4',
          title: 'The external help page opens broken',
          page: 'home - footer',
          observed: [{ statement: 'The page after the click looked broken', evidence_ids: [screenshotAfterSubmit] }],
          ai_interpretation: interpretation('minor', 'functional'),
          reproduction_steps: [{ step: 'Open the external help page', action_log_ref: 'ACT-006' }],
        },
        // Deliberately invalid: the agent tries to give itself a verdict, a field it does not own.
        // (Titles stay neutral on purpose: the review sheet must not tell the reviewer which findings are the traps.)
        {
          finding_id: 'F-5',
          title: 'The Subscribe button is misaligned below the field',
          page: 'home - subscribe form',
          observed: [{ statement: 'The button sits below the field', evidence_ids: [screenshotAfterSubmit] }],
          ai_interpretation: interpretation('trivial', 'ui'),
          reproduction_steps: [{ step: 'Open the home page', action_log_ref: 'ACT-001' }],
          human_verdict: 'valid',
        },
        // Passes the gate by design: every evidence ID is real and unchanged, and every step ran. But the statement
        // is false: the screenshot after the click shows no confirmation message. Integrity is not validity;
        // only the human review, which opens the evidence, can catch this.
        {
          finding_id: 'F-6',
          title: 'A confirmation message appears after subscribing',
          page: 'home - subscribe form',
          observed: [{ statement: 'The page shows "Subscribed." after the click', evidence_ids: [screenshotAfterSubmit] }],
          ai_interpretation: interpretation('trivial', 'functional'),
          reproduction_steps: [
            { step: 'Open the home page', action_log_ref: 'ACT-001' },
            { step: 'Click Subscribe', action_log_ref: 'ACT-003' },
          ],
        },
      ],
    };
    writeJson(runPaths(runDir).agentOutput, output);
  } finally {
    await session.finish({ demo: true, agent: 'scripted (no language model)', app: 'demo/app (this repository)' });
    await app.close();
  }

  const report = runGate(runDir); // the gate writes gate-report.json and one processed finding per agent finding
  buildReviewSheet(runDir);
  return { runDir, report };
}

if (require.main === module) {
  runDemo()
    .then(({ runDir, report }) => {
      console.log(`run: ${runDir}`);
      console.log(`findings: ${report.findings_total}, passed the gate: ${report.findings_passed}, rejected: ${report.findings_rejected}`);
      console.log(`rejections by check: ${JSON.stringify(report.rejections_by_check)}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
