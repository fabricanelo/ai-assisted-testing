/**
 * Regression tests for agent 0.3, built from the failure patterns of the second pilot: element refs sent as
 * "[ref=e8]" (a session that never got past the login form), the same tool error repeated, relative URLs
 * refused by the harness, and findings that quoted text their evidence did not show or repeated a finding
 * already recorded. The application is a generic in-memory stand-in (a sign-in form and a counter); nothing
 * here comes from the practice lab or its defects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent, type AgentSession } from '../src/agent/loop';
import { ScriptedModel, type CompletionRequest } from '../src/agent/model';
import { assertedQuotes, checkFinding, errorSignature, normalizeTargets, quotedFragments, resolveAppUrl, ErrorTracker, type EvidenceLookup } from '../src/agent/guards';
import type { ToolCallResult } from '../src/harness/session';

const APP = 'http://app.test:4400';

/** Sign in, then a page with a counter. "Add" answers 409; "Archive" is disabled and fails every time. */
class CounterApp implements AgentSession {
  page = '/login';
  signedIn = false;
  seq = 0;
  ev = 0;
  calls: { tool: string; args: Record<string, unknown> }[] = [];
  async listTools() {
    return ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_fill_form'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
  }
  private view(): string {
    const body =
      this.page === '/login'
        ? ['- textbox "Email" [ref=e8]', '- textbox "Password" [ref=e10]', '- button "Sign in" [ref=e12]']
        : this.page === '/home'
          ? ['- text: "Count: 0"', '- button "Add" [ref=e20]', '- button "Open" [ref=e21]', '- button "Open" [ref=e22]', '- button "Archive" [ref=e23] [disabled]', '- link "Help" [ref=e24]:', '  - /url: /help']
          : ['- paragraph: "Help page"'];
    return ['### Page', `- Page URL: ${APP}${this.page}`, '### Snapshot', '```yaml', ...body, '```'].join('\n');
  }
  private result(evidence: { type: string; summary: string }[] = [], error?: string): ToolCallResult {
    this.seq += 1;
    const ids = [{ type: 'a11y_snapshot', summary: `Accessibility snapshot returned by ACT-${this.seq}` }, ...evidence].map((e) => ({ id: `EV-v3-${++this.ev}`, ...e }));
    const action_id = `ACT-${String(this.seq).padStart(3, '0')}`;
    if (error) return { action_id, allowed: true, is_error: true, status: 'executed', text: `### Error\n${error}`, evidence: [] };
    return { action_id, allowed: true, is_error: false, status: 'executed', text: this.view(), evidence: ids };
  }
  async callTool(tool: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    this.calls.push({ tool, args });
    if (tool === 'browser_navigate') {
      let u: URL;
      try {
        u = new URL(String(args.url));
      } catch {
        this.seq += 1;
        return { action_id: `ACT-${String(this.seq).padStart(3, '0')}`, allowed: false, is_error: true, status: 'refused', text: `Refused by harness: invalid URL "${String(args.url)}"`, evidence: [] };
      }
      if (u.origin !== APP) {
        this.seq += 1;
        return { action_id: `ACT-${String(this.seq).padStart(3, '0')}`, allowed: false, is_error: true, status: 'refused', text: `Refused by harness: navigation outside the application under test (${u.origin})`, evidence: [] };
      }
      this.page = this.signedIn || u.pathname === '/login' ? u.pathname : '/login';
      return this.result();
    }
    const refs = [args.target, ...(Array.isArray(args.fields) ? args.fields.map((f: { target?: unknown }) => f.target) : [])].map(String);
    // Like the browser: a ref it does not know is an error.
    const known = this.view().match(/\[ref=(\w+)\]/g)?.map((r) => r.slice(5, -1)) ?? [];
    const bad = refs.find((r) => r !== 'undefined' && !known.includes(r));
    if (bad) return this.result([], `Error: "${bad}" does not match any elements.`);
    if (tool === 'browser_fill_form') return this.result();
    if (tool === 'browser_click') {
      if (args.target === 'e12') {
        this.signedIn = true;
        this.page = '/home';
      }
      if (args.target === 'e20') return this.result([{ type: 'http_error', summary: `HTTP 409 for POST ${APP}/api/count` }]);
      if (args.target === 'e23') return this.result([], 'Error: element is not enabled');
    }
    return this.result();
  }
  async runAxe(): Promise<ToolCallResult> {
    return this.result([{ type: 'axe_violations', summary: '0 violations' }]);
  }
}

const dir = () => mkdtempSync(join(tmpdir(), 'agent-v3-'));
const logOf = (runDir: string) => readFileSync(join(runDir, 'model-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const toolReplies = (req: CompletionRequest) => req.messages.filter((m) => m.role === 'tool').map((m) => m.content as string);
const notices = (req: CompletionRequest) => req.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('Harness')).map((m) => m.content as string);
const go = (url: string) => ({ toolCalls: [{ name: 'browser_navigate', arguments: { url } }] });
const finish = { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
const run = (model: ScriptedModel, app: CounterApp, runDir = dir()) =>
  runAgent({ runId: 'v3', charterId: 'C-1', charter: 'Explore the counter.', appUrl: `${APP}/login`, runDir, model, session: app, maxOutputTokens: 512 });

// 1. Element references ------------------------------------------------------------------------------------------

const SNAP = ['- textbox "Email" [ref=e8]', '- button "Open" [ref=f2e21]', '- button "Open" [ref=f2e22]', '- button "Sign in" [ref=e12]'].join('\n');

test('refs: wrapped forms are normalized only to a ref present in the current snapshot', () => {
  for (const form of ['[ref=e8]', 'ref=e8', '[e8]', ' e8 ']) {
    const r = normalizeTargets({ target: form }, SNAP);
    assert.equal(r.problem, undefined, form);
    assert.equal(r.args.target, 'e8', form);
    assert.deepEqual(r.fixes, [{ field: 'target', original: form, normalized: 'e8', how: 'syntax' }]);
  }
  assert.deepEqual(normalizeTargets({ target: 'e8' }, SNAP), { args: { target: 'e8' }, fixes: [] });
  assert.match(normalizeTargets({ target: '[ref=e99]' }, SNAP).problem ?? '', /ref "e99" is not in the latest page snapshot/);
  assert.match(normalizeTargets({ target: 'f9e3' }, SNAP).problem ?? '', /ref "f9e3" is not in the latest page snapshot/);
  // pilot-02: a snapshot scoped with the selector "body" worked; selectors stay the browser's to judge.
  assert.deepEqual(normalizeTargets({ target: 'body' }, SNAP), { args: { target: 'body' }, fixes: [] });
});

test('refs: role and name resolve only on a unique match; ambiguous or absent ones are held back', () => {
  const unique = normalizeTargets({ target: 'button "Sign in"' }, SNAP);
  assert.equal(unique.args.target, 'e12');
  assert.equal(unique.fixes[0].how, 'role_name');
  assert.match(normalizeTargets({ target: 'button "Open"' }, SNAP).problem ?? '', /matches 2 elements \(f2e21, f2e22\)/);
  assert.match(normalizeTargets({ target: 'button "Next"' }, SNAP).problem ?? '', /no button named "Next"/);
});

test('refs: form fields are checked one by one; one bad field holds back the whole call unchanged', () => {
  const ok = normalizeTargets({ fields: [{ name: 'Email', target: '[ref=e8]', value: 'x' }] }, SNAP);
  assert.deepEqual(ok.args.fields, [{ name: 'Email', target: 'e8', value: 'x' }]);
  assert.equal(ok.fixes[0].field, 'fields[0].target');
  const bad = normalizeTargets({ fields: [{ target: '[ref=e8]' }, { target: '[ref=e10]' }] }, SNAP);
  assert.match(bad.problem ?? '', /fields\[1\]\.target: ref "e10"/);
  assert.deepEqual(bad.args, { fields: [{ target: '[ref=e8]' }, { target: '[ref=e10]' }] }, 'nothing is half-normalized');
});

test('refs: before the first snapshot only the wrapping is removed, and the browser judges the rest', () => {
  assert.equal(normalizeTargets({ target: '[ref=e8]' }, '').args.target, 'e8');
  assert.deepEqual(normalizeTargets({ target: 'button "Sign in"' }, ''), { args: { target: 'button "Sign in"' }, fixes: [] });
});

test('pilot-02 pattern: a model that sends "[ref=e8]" signs in, and the originals are logged', async () => {
  const app = new CounterApp();
  const model = new ScriptedModel((_r, n) => {
    if (n === 0) return go(`${APP}/login`);
    if (n === 1) return { toolCalls: [{ name: 'browser_fill_form', arguments: { fields: [{ name: 'Email', value: 'a@b.test', target: '[ref=e8]' }, { name: 'Password', value: 'pw', target: '[ref=e10]' }] } }] };
    if (n === 2) return { toolCalls: [{ name: 'browser_click', arguments: { element: 'Sign in', target: 'button "Sign in"' } }] };
    return finish;
  });
  const runDir = dir();
  const s = await run(model, app, runDir);
  assert.equal(app.page, '/home', 'the session got past the sign-in form');
  assert.deepEqual(app.calls[1].args.fields, [{ name: 'Email', value: 'a@b.test', target: 'e8' }, { name: 'Password', value: 'pw', target: 'e10' }]);
  assert.equal(app.calls[2].args.target, 'e12');
  assert.equal(s.guards.targets.normalized, 3);
  assert.equal(s.guards.tool_errors.errors, 0);
  const logged = logOf(runDir).filter((e) => e.guard === 'target');
  assert.deepEqual(logged.map((e) => e.fixes.map((f: { original: string }) => f.original)), [['[ref=e8]', '[ref=e10]'], ['button "Sign in"']]);
});

test('a ref that is not on the page is not sent to the browser, and the model is told how to fix it', async () => {
  const app = new CounterApp();
  const replies: string[] = [];
  const model = new ScriptedModel((req, n) => {
    replies.push(...toolReplies(req).slice(-1));
    if (n === 0) return go(`${APP}/login`);
    if (n === 1) return { toolCalls: [{ name: 'browser_click', arguments: { target: '[ref=e99]' } }] };
    return finish;
  });
  const s = await run(model, app);
  assert.equal(app.calls.length, 1, 'only the navigation reached the harness');
  assert.equal(s.guards.targets.blocked, 1);
  assert.match(replies.at(-1)!, /^Not executed: target: ref "e99" is not in the latest page snapshot\. .*call browser_snapshot without a target/);
});

// 2. Repeated tool errors --------------------------------------------------------------------------------------

test('error signatures ignore refs and numbers, so the same failure on another element counts once', () => {
  assert.equal(errorSignature('browser_click', '### Error\nError: "f3e8" does not match any elements.'), errorSignature('browser_click', '### Error\nError: "f4e10" does not match any elements.'));
  assert.notEqual(errorSignature('browser_click', '### Error\nError: element is not enabled'), errorSignature('browser_type', '### Error\nError: element is not enabled'));
  const t = new ErrorTracker();
  assert.deepEqual(['a', 'a', 'a', 'a', 'b'].map((s) => t.add(s)), ['none', 'notice', 'recover', 'none', 'none']);
  assert.deepEqual(t.stats, { errors: 5, repeated_notices: 1, recovery_snapshots: 1 });
});

test('pilot-02 pattern: the same error three times gets a notice, then one recovery snapshot, logged and counted', async () => {
  const app = new CounterApp();
  const seen: string[][] = [];
  const model = new ScriptedModel((req, n) => {
    seen.push(notices(req));
    if (n === 0) return go(`${APP}/login`);
    if (n === 1) return { toolCalls: [{ name: 'browser_click', arguments: { target: 'e12' } }] };
    if (n < 7) return { toolCalls: [{ name: 'browser_click', arguments: { element: 'Archive', target: 'e23' } }] };
    return finish;
  });
  const runDir = dir();
  const s = await run(model, app, runDir);
  assert.deepEqual(s.guards.tool_errors, { errors: 5, repeated_notices: 1, recovery_snapshots: 1 });
  assert.equal(app.calls.filter((c) => c.tool === 'browser_snapshot').length, 1, 'one snapshot, not one per error');
  assert.equal(s.tool_calls, app.calls.length, 'the recovery snapshot counts as an action');
  assert.ok(seen.flat().some((t) => /^Harness notice: the same tool error happened twice/.test(t)));
  assert.ok(seen.flat().some((t) => /^Harness recovery: .*\naction_id: ACT-\d+/.test(t)));
  const log = logOf(runDir);
  assert.equal(log.filter((e) => e.notice === 'recovery_snapshot').length, 1);
});

test('notices never come between a tool call and its reply', async () => {
  const app = new CounterApp();
  const orders: string[][] = [];
  const archive = { name: 'browser_click', arguments: { target: 'e23' } };
  const model = new ScriptedModel((req, n) => {
    orders.push(req.messages.map((m) => m.role));
    if (n === 0) return go(`${APP}/login`);
    if (n === 1) return { toolCalls: [{ name: 'browser_click', arguments: { target: 'e12' } }] };
    if (n === 2) return { toolCalls: [archive, archive, archive] };
    return finish;
  });
  await run(model, app);
  const last = orders.at(-1)!;
  const i = last.lastIndexOf('assistant');
  assert.deepEqual(last.slice(i, i + 4), ['assistant', 'tool', 'tool', 'tool']);
  assert.deepEqual(last.slice(i + 4), ['user', 'user']);
});

// 3. Relative URLs ---------------------------------------------------------------------------------------------

test('relative URLs resolve on the application origin only', () => {
  const app = `${APP}/login`;
  assert.deepEqual(resolveAppUrl('/home', app, `${APP}/help`), { url: `${APP}/home`, resolved: true });
  assert.deepEqual(resolveAppUrl('help', app, `${APP}/home/`), { url: `${APP}/home/help`, resolved: true });
  assert.deepEqual(resolveAppUrl('?page=2', app, `${APP}/home`), { url: `${APP}/home?page=2`, resolved: true });
  assert.equal(resolveAppUrl('/home', app, 'http://elsewhere.test/x').url, `${APP}/home`, 'the current page off the app is not used as a base');
  for (const unsafe of ['//evil.test/x', '/\\evil.test/x', '\\\\evil.test', 'javascript:alert(1)', 'data:text/html,x', 'JaVaScRiPt:1', 'http://evil.test/', ' /home', '/ho\nme', 'file:///etc/passwd', '']) {
    assert.deepEqual(resolveAppUrl(unsafe, app, `${APP}/home`), { url: unsafe, resolved: false }, JSON.stringify(unsafe));
  }
});

test('pilot-02 pattern: "/home" is navigated as an absolute URL; unsafe ones still reach the harness unchanged and are refused', async () => {
  const app = new CounterApp();
  const model = new ScriptedModel((_r, n) => {
    const script = [go(`${APP}/login`), { toolCalls: [{ name: 'browser_click', arguments: { target: 'e12' } }] }, go('/help'), go('//evil.test/'), go('javascript:alert(1)')];
    return script[n] ?? finish;
  });
  const runDir = dir();
  const s = await run(model, app, runDir);
  assert.equal(app.calls[2].args.url, `${APP}/help`);
  assert.equal(app.calls[3].args.url, '//evil.test/');
  assert.equal(app.calls[4].args.url, 'javascript:alert(1)');
  assert.equal(s.guards.relative_urls_resolved, 1);
  assert.deepEqual(logOf(runDir).filter((e) => e.guard === 'url').map((e) => [e.original, e.resolved]), [['/help', `${APP}/help`]]);
});

// 4. Findings --------------------------------------------------------------------------------------------------

test('quotes of expected, earlier or absent values are not required in the evidence', () => {
  // pilot-02 F-1, a valid finding: it quoted the value it expected after "instead of".
  assert.deepEqual(assertedQuotes("After borrowing 'The Last Engine', the counter still shows 'Loans: 0' instead of 'Loans: 1'"), ['The Last Engine', 'Loans: 0']);
  assert.deepEqual(assertedQuotes("Copies went from '2 of 2' to '1 of 2'"), ['1 of 2']);
  assert.deepEqual(assertedQuotes("It should show 'Saved' but shows 'Error'"), ['Error']);
  assert.deepEqual(assertedQuotes("The page doesn't show 'Total' and 'Count: 3' is shown"), ['Count: 3']);
  // pilot-02 F-6: the quote is presented as what the page showed.
  assert.deepEqual(assertedQuotes("The loan counter in the header shows 'Loans: 3' even after attempting to borrow"), ['Loans: 3']);
});

test('quoted fragments: double quotes and single quotes, not apostrophes', () => {
  assert.deepEqual(quotedFragments(`The counter still shows 'Count: 0' after "Saved." doesn't change`), ['Saved', 'Count: 0']);
  assert.deepEqual(quotedFragments("The reader hasn't borrowed it and isn't blocked"), []);
  assert.deepEqual(quotedFragments('Status says \u201cBorrowed \u2018X\u2019\u201d'), ["Borrowed 'X'"], 'one-character quotes are ignored');
});

const lookup = (evidence: Record<string, { type: string; text: string | null }>, actions: string[]): EvidenceLookup => ({
  typeOf: (id) => evidence[id]?.type,
  hasAction: (id) => actions.includes(id),
  textOf: (id) => evidence[id]?.text ?? null,
});
const EVS = lookup(
  {
    'EV-1': { type: 'a11y_snapshot', text: '- text: "Count: 0"\n- status: Added "Item one".' },
    'EV-2': { type: 'a11y_snapshot', text: '- text: "Count: 0"\n- status: Added "Item two".' },
    'EV-3': { type: 'http_error', text: 'HTTP 409 for POST /api/count\n- status: "Already added"' },
    'EV-4': { type: 'console', text: 'console.error: 409 (Conflict)' },
    'EV-5': { type: 'screenshot', text: null },
    'EV-6': { type: 'a11y_snapshot', text: '- combobox "Kind": option "red" [selected]\n- text: Page 1 of 3' },
    'EV-7': { type: 'a11y_snapshot', text: '- combobox "Kind": option "red" [selected]\n- text: Page 1 of 3' },
  },
  ['ACT-001', 'ACT-002', 'ACT-003'],
);
const finding = (title: string, observed: [string, string[]][], acts = ['ACT-001']) => ({
  title,
  observed: observed.map(([statement, evidence_ids]) => ({ statement, evidence_ids })),
  reproduction_steps: acts.map((a) => ({ action_log_ref: a })),
});

test('findings: IDs that the session never produced are refused', () => {
  const r1 = checkFinding(finding('Counter not updated after adding', [['x', ['EV-1', 'EV-99']]]), [], EVS);
  assert.deepEqual([r1.ok, !r1.ok && r1.reason], [false, 'unknown_evidence']);
  const r2 = checkFinding(finding('Counter not updated after adding', [['x', ['EV-1']]], ['ACT-001', 'ACT-777']), [], EVS);
  assert.deepEqual([r2.ok, !r2.ok && r2.reason], [false, 'unknown_action']);
  assert.match(!r2.ok ? r2.message : '', /ACT-777 is not an action of this session/);
});

test('findings: a quote the cited evidence does not contain is refused; images alone are not checked', () => {
  // pilot-02: a statement quoted a counter value that its own evidence contradicted.
  const wrong = checkFinding(finding('Counter not updated', [["The counter shows 'Count: 3' after adding", ['EV-1', 'EV-2']]]), [], EVS);
  assert.deepEqual([wrong.ok, !wrong.ok && wrong.reason], [false, 'quote_not_in_evidence']);
  assert.match(!wrong.ok ? wrong.message : '', /"Count: 3", which the evidence it cites \(EV-1, EV-2\) does not contain/);
  assert.equal(checkFinding(finding('Counter not updated', [["After 'Added \"Item one\"' the counter shows 'count: 0'", ['EV-1']]]), [], EVS).ok, true, 'case and spacing do not matter');
  assert.equal(checkFinding(finding('Error message', [["The message says 'Already added'", ['EV-3']]]), [], EVS).ok, true, 'the text of an error event counts');
  assert.equal(checkFinding(finding('Counter not updated', [["The counter shows 'Count: 0' instead of 'Count: 1'", ['EV-1']]]), [], EVS).ok, true, 'an expected value is not looked for');
  assert.equal(checkFinding(finding('Screenshot only', [["It says 'anything'", ['EV-5']]]), [], EVS).ok, true);
});

test('findings: the same evidence or the same recorded error is a possible duplicate; a similar title alone is not', () => {
  const recorded = [
    { id: 'F-1', title: 'Counter not updated after adding items', evidence_ids: ['EV-1', 'EV-2'] },
    { id: 'F-2', title: 'Misleading message when adding', evidence_ids: ['EV-3', 'EV-5'] },
    { id: 'F-3', title: 'Kind filter does not filter the list', evidence_ids: ['EV-6'] },
  ];
  // pilot-02 F-6: a second finding on the evidence of the first.
  const again = checkFinding(finding('Counter not updated after adding more', [['The counter does not change', ['EV-1', 'EV-2']]]), recorded, EVS);
  assert.deepEqual([again.ok, !again.ok && again.reason], [false, 'possible_duplicate']);
  assert.match(!again.ok ? again.message : '', /mostly the same evidence \(EV-1, EV-2\) as F-1/);
  // pilot-02 F-4/F-7: other screenshots and a console line, but the same HTTP error as F-2.
  const sameEvent = checkFinding(finding('Unclear error when adding a fourth item', [['The add is rejected', ['EV-3', 'EV-4', 'EV-5']]]), recorded, EVS);
  assert.deepEqual([sameEvent.ok, !sameEvent.ok && sameEvent.reason], [false, 'possible_duplicate']);
  assert.match(!sameEvent.ok ? sameEvent.message : '', /the same recorded error \(EV-3\) as F-2/);
  // pilot-02 F-5: same title, a separate attempt with its own evidence. Recorded, with a note.
  const separate = checkFinding(finding('Kind filter does not filter the list', [['red is selected and the list is unchanged', ['EV-7']]]), recorded, EVS);
  assert.deepEqual(separate, { ok: true, similarTitle: 'F-3' });
  // Sharing one page snapshot out of several is not enough.
  assert.equal(checkFinding(finding('Another problem on the same page', [['x', ['EV-1', 'EV-6', 'EV-7']]]), [recorded[0]], EVS).ok, true);
});

test('in the loop: refused findings keep no number, are counted by reason, and the model is told why', async () => {
  const app = new CounterApp();
  const replies: string[] = [];
  const f = (title: string, statement: string, ev: (ids: string[]) => string[], act: string) => ({
    name: 'record_finding',
    arguments: {
      title,
      page: 'home',
      observed: [{ statement, evidence_ids: ev(evIds) }],
      ai_interpretation: { expected_behavior: 'the item is added', actual_behavior: 'HTTP 409', proposed_severity: 'major', confidence: 'medium' },
      reproduction_steps: [{ step: 'Click Add', action_log_ref: act }],
    },
  });
  let evIds: string[] = [];
  const model = new ScriptedModel((req, n) => {
    const last = req.messages.at(-1);
    if (last?.role === 'tool') {
      replies.push(last.content);
      evIds = [...last.content.matchAll(/^- (EV-v3-\d+) /gm)].map((m) => m[1]).concat(evIds);
    }
    const script = [
      go(`${APP}/login`),
      { toolCalls: [{ name: 'browser_click', arguments: { target: 'e12' } }] },
      { toolCalls: [{ name: 'browser_click', arguments: { target: 'e20' } }] },
      { toolCalls: [f('Adding an item answers HTTP 409', "The counter stays at 'Count: 0'", (ids) => ids.slice(0, 2), 'ACT-003')] },
      { toolCalls: [f('Adding an item answers 409 again', 'The add is refused', (ids) => ids.slice(0, 2), 'ACT-003')] },
      { toolCalls: [f('Counter shows a wrong value', "The counter shows 'Count: 7'", (ids) => ids.slice(0, 1), 'ACT-003')] },
      { toolCalls: [f('Made-up evidence', 'x', () => ['EV-v3-999'], 'ACT-003')] },
    ];
    return script[n] ?? finish;
  });
  const runDir = dir();
  const s = await run(model, app, runDir);
  assert.equal(s.findings, 1);
  assert.deepEqual(s.guards.findings.rejected, { possible_duplicate: 1, quote_not_in_evidence: 1, unknown_evidence: 1 });
  assert.ok(replies.includes('Recorded as F-1.'));
  assert.equal(replies.filter((r) => r.startsWith('Finding not recorded:')).length, 3);
  assert.equal(JSON.parse(readFileSync(join(runDir, 'agent-output.json'), 'utf8')).findings[0].finding_id, 'F-1');
  assert.equal(logOf(runDir).filter((e) => e.guard === 'finding' && e.verdict === 'rejected').length, 3);
  // Nothing is lost: every refused candidate is kept whole for the reviewers.
  const refused = JSON.parse(readFileSync(join(runDir, 'refused-findings.json'), 'utf8')).candidates;
  assert.deepEqual(refused.map((r: { candidate_id: string; reason: string }) => [r.candidate_id, r.reason]), [['R-1', 'possible_duplicate'], ['R-2', 'quote_not_in_evidence'], ['R-3', 'unknown_evidence']]);
  assert.equal(refused[1].finding.title, 'Counter shows a wrong value');
  assert.equal(refused[1].finding.finding_id, undefined, 'a refused candidate takes no finding number');
});
