/**
 * Regression tests for agent 0.2, built from what the first pilot showed: a model that describes problems but
 * never records them, a model that repeats the same sequence, a context that grows every turn, and budgets that
 * run out before anything is recorded. The application is a generic in-memory stand-in (items to take and give
 * back); nothing here comes from the practice lab or its defects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent, systemPrompt, DEFAULT_BUDGETS, type AgentSession } from '../src/agent/loop';
import { ScriptedModel, type CompletionRequest, type ScriptedTurn } from '../src/agent/model';
import { SessionMemory, describesProblem, stateSignature } from '../src/agent/memory';
import type { ToolCallResult } from '../src/harness/session';

const APP = 'http://app.test';

/** A small stateful application behind the harness interface. Giving an item back answers HTTP 500. */
class ItemsApp implements AgentSession {
  page = '/items';
  taken = new Set<string>();
  seq = 0;
  ev = 0;
  calls: string[] = [];
  constructor(private readonly items = ['A', 'B', 'C', 'D', 'E', 'F']) {}
  async listTools() {
    return [
      { name: 'browser_navigate', description: 'Navigate', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
      { name: 'browser_snapshot', description: 'Snapshot', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_click', description: 'Click', inputSchema: { type: 'object', properties: { element: { type: 'string' }, target: { type: 'string' } } } },
    ];
  }
  private view(): string {
    const rows =
      this.page === '/mine'
        ? [...this.taken].map((i) => `  - button "Give back ${i}" [ref=g${i}]`)
        : this.page === '/help'
          ? ['  - paragraph: "Take items and give them back."']
          : this.items.map((i) => `  - button "Take ${i}" [ref=t${i}]${this.taken.has(i) ? ' [disabled]' : ''}`);
    return [
      '### Page',
      `- Page URL: ${APP}${this.page}`,
      '### Snapshot',
      '```yaml',
      '- link "Items" [ref=e1]:',
      '  - /url: /items',
      '- link "Mine" [ref=e2]:',
      '  - /url: /mine',
      '- link "Help" [ref=e3]:',
      '  - /url: /help',
      `- text: "Taken: ${this.taken.size}"`,
      '- list:',
      ...rows,
      '```',
    ].join('\n');
  }
  private result(evidence: { type: string; summary: string }[] = []): ToolCallResult {
    this.seq += 1;
    const ids = [{ type: 'screenshot', summary: 'after the action' }, ...evidence].map((e) => ({ id: `EV-v2-${++this.ev}`, ...e }));
    return { action_id: `ACT-${String(this.seq).padStart(3, '0')}`, allowed: true, is_error: false, status: 'executed', text: this.view(), evidence: ids };
  }
  async callTool(tool: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    this.calls.push(`${tool} ${String(args.element ?? args.url ?? '')}`);
    if (tool === 'browser_navigate') this.page = new URL(String(args.url), APP).pathname;
    if (tool === 'browser_click') {
      // Like a real page, a click may name the element or give only its ref.
      const byRef: Record<string, string> = { e1: 'Items', e2: 'Mine', e3: 'Help' };
      const ref = String(args.target ?? '');
      const el = String(args.element ?? byRef[ref] ?? (ref.startsWith('t') ? `Take ${ref.slice(1)}` : ref.startsWith('g') ? `Give back ${ref.slice(1)}` : '')).replace(/"/g, '');
      if (el === 'Items') this.page = '/items';
      if (el === 'Mine') this.page = '/mine';
      if (el === 'Help') this.page = '/help';
      const take = el.match(/^Take (\w)$/);
      if (take) this.taken.add(take[1]);
      const back = el.match(/^Give back (\w)$/);
      if (back) {
        this.taken.delete(back[1]);
        return this.result([{ type: 'http_error', summary: `HTTP 500 for DELETE ${APP}/api/items/${back[1]}` }]);
      }
    }
    return this.result();
  }
  async runAxe(): Promise<ToolCallResult> {
    return this.result([{ type: 'axe_violations', summary: '0 violations' }]);
  }
}

const dir = () => mkdtempSync(join(tmpdir(), 'agent-v2-'));
const memoryOf = (req: CompletionRequest) => (req.messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('SESSION MEMORY')) as { content: string }).content;
const lastNotice = (req: CompletionRequest) => req.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('Harness')).map((m) => m.content as string);
const run = (model: ScriptedModel, app: ItemsApp, over: Record<string, unknown> = {}) =>
  runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore taking and giving back items.', appUrl: APP, runDir: dir(), model, session: app, maxOutputTokens: 512, ...over });
const logOf = (runDir: string) => readFileSync(join(runDir, 'model-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/** The pilot's loop: take, go to Mine, give back, go to Items — again and again. */
const takeBackLoop: ScriptedTurn[] = [
  { toolCalls: [{ name: 'browser_click', arguments: { element: 'Take A', target: 'tA' } }] },
  { toolCalls: [{ name: 'browser_click', arguments: { element: 'Mine', target: 'e2' } }] },
  { toolCalls: [{ name: 'browser_click', arguments: { element: 'Give back A', target: 'gA' } }], content: 'I found another problem! The give back failed but the item is gone.' },
  { toolCalls: [{ name: 'browser_click', arguments: { element: 'Items', target: 'e1' } }] },
];

test('pilot-01 pattern: a model that only describes problems gets reminders, and nothing is recorded for it', async () => {
  const app = new ItemsApp();
  const seen: string[][] = [];
  const model = new ScriptedModel((req, n) => {
    seen.push(lastNotice(req));
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    if (n >= 14) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
    const pages = ['Items', 'Mine', 'Help'];
    return { content: 'This confirms the bug! The counter is wrong.', toolCalls: [{ name: 'browser_click', arguments: { element: pages[n % 3], target: 'e1' } }] };
  });
  const runDir = dir();
  const s = await runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore.', appUrl: APP, runDir, model, session: app, maxOutputTokens: 512 });
  assert.equal(s.findings, 0, 'the loop never records a finding on its own');
  assert.ok(s.reminders >= 2 && s.reminders <= 4, `reminders: ${s.reminders} (at most one every four turns)`);
  assert.ok(seen.flat().some((t) => /Harness reminder: you wrote: "This confirms the bug!/.test(t) && /Recording is never required/.test(t)));
  assert.equal(JSON.parse(readFileSync(join(runDir, 'agent-output.json'), 'utf8')).findings.length, 0);
});

test('after a reminder, a model that records cites evidence from an action no longer in its recent steps', async () => {
  const app = new ItemsApp();
  let recordedFrom = '';
  const model = new ScriptedModel((req, n) => {
    const notice = lastNotice(req).join(' ');
    if (/Harness reminder/.test(notice) && !recordedFrom) {
      // The HTTP 500 was captured several actions ago; the memory still lists it with its action.
      const m = memoryOf(req).match(/^- (EV-v2-\d+) \(http_error\) .* \[(ACT-\d+)\]$/m)!;
      recordedFrom = m[1];
      return {
        toolCalls: [
          {
            name: 'record_finding',
            arguments: {
              title: 'Giving an item back answers HTTP 500',
              page: 'mine - give back',
              observed: [{ statement: 'DELETE answered 500 after Give back A', evidence_ids: [m[1]] }],
              ai_interpretation: { expected_behavior: 'The item is given back', actual_behavior: 'Server error', proposed_severity: 'major', confidence: 'medium' },
              reproduction_steps: [{ step: 'Click Give back A', action_log_ref: m[2] }],
            },
          },
        ],
      };
    }
    if (recordedFrom) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'recorded the give-back error' } }] };
    const script: ScriptedTurn[] = [
      { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] },
      ...takeBackLoop.slice(0, 3),
      { toolCalls: [{ name: 'browser_click', arguments: { element: 'Help', target: 'e3' } }] },
      { toolCalls: [{ name: 'browser_click', arguments: { element: 'Items', target: 'e1' } }] },
      { toolCalls: [{ name: 'browser_click', arguments: { element: 'Take B', target: 'tB' } }] },
      { toolCalls: [{ name: 'browser_click', arguments: { element: 'Take C', target: 'tC' } }] },
    ];
    return script[Math.min(n, script.length - 1)];
  });
  const runDir = dir();
  const s = await runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore.', appUrl: APP, runDir, model, session: app, maxOutputTokens: 512, budgets: { recentTurns: 2 } });
  assert.equal(s.stop_reason, 'finished');
  assert.equal(s.findings, 1);
  assert.equal(JSON.parse(readFileSync(join(runDir, 'agent-output.json'), 'utf8')).findings[0].observed[0].evidence_ids[0], recordedFrom);
});

test('pilot-01 pattern: the same take/give-back sequence is detected, warned twice, and then ends the session', async () => {
  const app = new ItemsApp();
  const model = new ScriptedModel((_req, n) => (n === 0 ? { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] } : takeBackLoop[(n - 1) % 4]));
  const runDir = dir();
  const s = await runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore.', appUrl: APP, runDir, model, session: app, maxOutputTokens: 512, budgets: { maxTurns: 60 } });
  assert.equal(s.stop_reason, 'cycle');
  assert.equal(s.cycles.warnings, 2);
  assert.equal(s.cycles.detected, 3);
  assert.ok(s.tool_calls < 50, `stopped after ${s.tool_calls} actions instead of running to the budget`);
  assert.match(s.stop_detail ?? '', /click "Take A" → click "Mine" → click "Give back A" → click "Items"/);
  const notices = logOf(runDir).filter((e) => e.notice === 'cycle');
  assert.equal(notices.length, 2);
});

test('a justified retest is allowed once, and exploring new states is never flagged', async () => {
  const app = new ItemsApp();
  let warned = false;
  const model = new ScriptedModel((req, n) => {
    if (lastNotice(req).some((t) => /repeat the same/.test(t)) && !warned) {
      warned = true;
      return { toolCalls: [{ name: 'note', arguments: { kind: 'retest', text: 'Checking whether the give-back error happens every time' } }] };
    }
    if (n > 80) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    return takeBackLoop[(n - 1) % 4];
  });
  const s = await run(model, app, { budgets: { maxTurns: 90, maxModelRequests: 200 } });
  assert.equal(s.cycles.justified_retests, 1);
  assert.equal(s.stop_reason, 'cycle', 'a retest that never ends is still a cycle');
  assert.equal(s.cycles.warnings, 2);

  // A model that takes a different item each time reaches new states: no cycle.
  const explorer = new ItemsApp();
  const items = ['A', 'B', 'C', 'D', 'E', 'F'];
  const varied = new ScriptedModel((_r, n) => {
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    if (n > 24) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
    const i = items[Math.floor((n - 1) / 4) % items.length];
    const step = (n - 1) % 4;
    return { toolCalls: [{ name: 'browser_click', arguments: { element: ['Take ' + i, 'Mine', 'Give back ' + i, 'Items'][step], target: 'x' } }] };
  });
  const v = await run(varied, explorer, { budgets: { maxTurns: 60 } });
  assert.equal(v.cycles.detected, 0);
  assert.equal(v.stop_reason, 'finished');
});

test('pilot-01 pattern: the prompt stays bounded instead of growing with every action', async () => {
  const app = new ItemsApp(Array.from({ length: 40 }, (_, i) => String.fromCharCode(65 + (i % 26)) + i));
  const model = new ScriptedModel((_r, n) => {
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    if (n >= 45) return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
    return { content: 'Looking at the page.', toolCalls: [{ name: 'browser_click', arguments: { element: ['Items', 'Help', 'Mine'][n % 3] + (n % 7 === 0 ? '' : ''), target: 'e1' } }, { name: 'browser_snapshot', arguments: {} }].slice(0, 1 + (n % 2)) };
  });
  const runDir = dir();
  await runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore.', appUrl: APP, runDir, model, session: app, maxOutputTokens: 512, budgets: { maxTurns: 60 } });
  const sizes = logOf(runDir).filter((e) => e.prompt_chars).map((e) => e.prompt_chars as number);
  const at10 = sizes[10];
  const last = sizes[sizes.length - 1];
  assert.ok(sizes.length >= 40);
  // The memory lists at most 30 actions, so the prompt levels off: from turn 10 to turn 45 it may grow, but boundedly.
  assert.ok(last < at10 * 1.8, `turn 10: ${at10} characters, last: ${last}`);
  assert.ok(Math.max(...sizes.slice(30)) - Math.min(...sizes.slice(30)) < 6_000, 'flat once the memory window is full');
});

test('the step budget reserve: browser tools are withdrawn before the harness runs out, so findings can still be recorded', async () => {
  const app = new ItemsApp();
  const offered: string[][] = [];
  const model = new ScriptedModel((req, n) => {
    offered.push([]);
    const notice = lastNotice(req).join(' ');
    if (/Browser tools are no longer available/.test(notice)) {
      const m = memoryOf(req).match(/^- (EV-v2-\d+) \(http_error\) .* \[(ACT-\d+)\]$/m)!;
      return n % 2
        ? { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'out of actions' } }] }
        : {
            toolCalls: [
              {
                name: 'record_finding',
                arguments: {
                  title: 'Giving an item back answers HTTP 500',
                  page: 'mine',
                  observed: [{ statement: 'DELETE answered 500', evidence_ids: [m[1]] }],
                  ai_interpretation: { expected_behavior: 'success', actual_behavior: 'HTTP 500', proposed_severity: 'major', confidence: 'medium' },
                  reproduction_steps: [{ step: 'Give back A', action_log_ref: m[2] }],
                },
              },
              { name: 'browser_click', arguments: { element: 'Items', target: 'e1' } },
            ],
          };
    }
    return n === 0 ? { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] } : takeBackLoop[(n - 1) % 4];
  });
  const s = await run(model, app, { stepBudget: 5 });
  assert.deepEqual(s.wrap_up.entered, true);
  assert.equal(s.wrap_up.reason, 'step_budget');
  assert.equal(s.stop_reason, 'finished');
  assert.equal(s.findings, 1);
  assert.equal(s.tool_calls, 4, 'the browser click asked for during wrap-up was not executed');
});

test('notes are validated and shown back in the memory; observations with evidence but no finding are flagged', async () => {
  const app = new ItemsApp();
  let memoryAfter = '';
  const replies: string[] = [];
  const model = new ScriptedModel((req, n) => {
    const last = req.messages.at(-1);
    if (last?.role === 'tool') replies.push(last.content);
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    if (n === 1) return { toolCalls: [{ name: 'note', arguments: { kind: 'opinion', text: 'x' } }] };
    if (n === 2) return { toolCalls: [{ name: 'note', arguments: { kind: 'observation', text: 'Counter shows 0 after taking', evidence_ids: ['EV-v2-1'] } }] };
    if (n === 3) return { toolCalls: [{ name: 'note', arguments: { kind: 'hypothesis', text: 'The counter may refresh late' } }] };
    memoryAfter = memoryOf(req);
    return { toolCalls: [{ name: 'finish_exploration', arguments: { notes: 'done' } }] };
  });
  const s = await run(model, app);
  assert.match(replies[1], /Note not kept: kind must be/);
  assert.equal(s.notes, 2);
  assert.match(memoryAfter, /\[observation, turn 3\] Counter shows 0 after taking \(EV-v2-1\) \[not in a finding yet\]/);
  assert.match(memoryAfter, /\[hypothesis, turn 4\] The counter may refresh late/);
});

test('the reminder heuristic and the state signature are generic', () => {
  assert.ok(describesProblem('The total does not update after saving.'));
  assert.ok(describesProblem('This looks like a bug in the form.'));
  assert.equal(describesProblem('I will open the next page.'), null);
  // Same page and structure with different numbers: the same state.
  const page = (n: number) => `### Snapshot\n\`\`\`yaml\n- text: "Taken: ${n}" [ref=e${n}]\n\`\`\``;
  assert.equal(stateSignature('/x', page(1)), stateSignature('/x', page(7)));
  assert.notEqual(stateSignature('/x', page(1)), stateSignature('/y', page(1)));
  // The prompt and the memory say nothing about any particular application.
  const text = systemPrompt('{charter}', '{app_url}', DEFAULT_BUDGETS) + new SessionMemory().render({ turnsLeft: 1, tokensLeft: 1, minutesLeft: 1 });
  assert.doesNotMatch(text, /book|loan|borrow|reader|library|subscribe/i);
});

test('pilot-01 patterns: the routine is recognized when the item rotates and when clicks carry only a ref', async () => {
  // Session 2 of the first pilot: borrow, my loans, return, catalog, each time with another item named in quotes.
  const rotating = new ItemsApp();
  const items = ['A', 'B', 'C'];
  const quoted = new ScriptedModel((_r, n) => {
    if (n === 0) return { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] };
    const i = items[Math.floor((n - 1) / 4) % items.length];
    const steps = [`Take button for "${i}"`, 'Mine', `Give back button for "${i}"`, 'Items'];
    const refs = [`t${i}`, 'e2', `g${i}`, 'e1'];
    return { toolCalls: [{ name: 'browser_click', arguments: { element: steps[(n - 1) % 4].replace(/ button for "(\w)"/, ' $1').replace(/^(Take|Give back) (\w)$/, '$1 "$2"'), target: refs[(n - 1) % 4] } }] };
  });
  const a = await run(quoted, rotating, { budgets: { maxTurns: 80, maxModelRequests: 200 } });
  assert.equal(a.stop_reason, 'cycle');
  assert.match(a.stop_detail ?? '', /click "Take "[ABC]"" → click "Mine" → click "Give back "[ABC]"" → click "Items"/);

  // Session 1: clicks with a ref and no element description. The label comes from the snapshot.
  const refsOnly = new ItemsApp();
  const refs = ['tA', 'e2', 'gA', 'e1'];
  const bare = new ScriptedModel((_r, n) => (n === 0 ? { toolCalls: [{ name: 'browser_navigate', arguments: { url: `${APP}/items` } }] } : { toolCalls: [{ name: 'browser_click', arguments: { target: refs[(n - 1) % 4] } }] }));
  const runDir = dir();
  const b = await runAgent({ runId: 'v2', charterId: 'C-1', charter: 'Explore.', appUrl: APP, runDir, model: bare, session: refsOnly, maxOutputTokens: 512, budgets: { maxTurns: 80, maxModelRequests: 200 } });
  assert.equal(b.stop_reason, 'cycle');
  assert.match(b.stop_detail ?? '', /click "button "Take A"" → click "link "Mine"" → click "button "Give back A"" → click "link "Items""/);
});
