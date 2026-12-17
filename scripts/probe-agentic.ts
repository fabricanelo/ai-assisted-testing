/**
 * Second probe (agent readiness): the capabilities the autonomous loop actually depends on, for the shortlist.
 *
 *   npm run probe:agentic                                  # Bolt, Laguna XS 2.1 and Nemotron 3 Nano Omni
 *   npm run probe:agentic -- --only nvidia/nemotron-3.5-bolt-e4b --repeat 5
 *
 * Every check uses the loop's real system prompt, tool definitions and tool-result format, with simulated
 * tool results. Values the model must find (refs, counts, codes, screenshot contents) are random on every
 * run, so they cannot have been seen before.
 *
 *  multi_turn_tools     navigate, read the result, click the ref that only the result contains, answer from the
 *                       second result. Proves tool results are received and used across turns.
 *  tool_selection       five situations, each with one right next tool (snapshot, type, accessibility scan,
 *                       record a finding with the right IDs, finish).
 *  finding_schema       a finding from a given evidence list: through the record_finding tool, and as a whole
 *                       agent output through structured output. Validated with the repository's real JSON Schema;
 *                       cited IDs must be ones that were given.
 *  vision_unseen        two screenshots of a page rendered now with random content (needs Chromium from Playwright).
 *  long_context         a needle in accessibility-snapshot text at 16k, 32k and 64k tokens; stops at the first failure.
 *  stability            the same tool-selection situation --repeat times: success rate, latency, failure kinds.
 *
 * Free endpoints only; about 25 requests per model, spaced 2 s apart. The key is read from NVIDIA_API_KEY for
 * this terminal session and is never printed or written. These are endpoint checks, not evidence of autonomous
 * defect detection.
 */
import { randomInt } from 'node:crypto';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { NVIDIA_NIM, apiKey, redact, type ProviderConfig } from '../src/agent/providers/openai-compatible';
import { SHORTLIST, assertFreeModel } from '../src/agent/providers/free-models';
import { NimChatModel } from '../src/agent/providers/nim-model';
import { ModelCallError, type ChatModel, type Message, type ModelTurn } from '../src/agent/model';
import { agentTools, formatToolResult, systemPrompt, DEFAULT_BUDGETS } from '../src/agent/loop';
import { validateAgentFinding, validateAgentOutput, formatErrors } from '../src/shared/schemas';
import { latencySummary, runVariants, sleep, INCONCLUSIVE_KINDS, type Outcome, type RunOptions } from '../src/probe/common';
import { completionInfo, type FailureKind } from '../src/agent/providers/openai-compatible';
import { parseJsonAnswer, writeReport } from './probe-models';
import type { ToolCallResult } from '../src/harness/session';

export const AGENTIC_PROBE_VERSION = 1;
const APP = 'http://127.0.0.1:4400';
const CHARTER = 'Explore the catalog of the practice library: searching, opening a book and borrowing it. Report problems with evidence.';

/** Browser tools with the same names and argument shapes as Playwright MCP 0.0.80. */
const BROWSER_TOOLS = [
  { name: 'browser_navigate', description: 'Navigate to a URL', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_snapshot', description: 'Capture accessibility snapshot of the current page', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'browser_click',
    description: 'Perform click on a web page',
    inputSchema: { type: 'object', properties: { element: { type: 'string', description: 'Human-readable element description' }, target: { type: 'string', description: 'Exact target element reference from the page snapshot' } }, required: ['element', 'target'] },
  },
  {
    name: 'browser_type',
    description: 'Type text into editable element',
    inputSchema: { type: 'object', properties: { element: { type: 'string' }, target: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['element', 'target', 'text'] },
  },
];
export const TOOLS = agentTools(BROWSER_TOOLS);
const SYSTEM = systemPrompt(CHARTER, APP, DEFAULT_BUDGETS);

const ref = () => `e${randomInt(100, 999)}`;
const result = (action: number, text: string, evidence: ToolCallResult['evidence'] = [], maxChars = DEFAULT_BUDGETS.maxToolResultChars) =>
  formatToolResult({ action_id: `ACT-${String(action).padStart(3, '0')}`, allowed: true, is_error: false, status: 'executed', text, evidence }, maxChars);
const ev = (n: number, type: string, summary: string) => ({ id: `EV-probe-${n}`, type, summary });

type Ask = (messages: Message[], maxTokens?: number) => Promise<ModelTurn>;
type Samples = { latencies: number[]; failures: FailureKind[] };

/** One model call with the loop's tools; a reply cut by the limit is retried once with four times the limit. */
export function asker(model: ChatModel, samples: Samples, spacingMs: number): Ask {
  return async (messages, maxTokens = 2048) => {
    let limit = maxTokens;
    for (;;) {
      const turn = await model.complete({ messages, tools: TOOLS, maxTokens: limit, temperature: 0 }).catch((err) => {
        samples.failures.push(err instanceof ModelCallError ? err.kind : 'network');
        throw err;
      });
      samples.latencies.push(turn.latencyMs);
      await sleep(spacingMs);
      if (turn.finishReason === 'length' && !turn.content && !turn.toolCalls.length && limit < 8192) {
        limit = Math.min(limit * 4, 8192);
        continue;
      }
      return turn;
    }
  };
}

/** Runs a check; a provider failure becomes an inconclusive (or failed) outcome with its kind, never a crash. */
async function guarded(check: string, fn: () => Promise<Omit<Outcome, 'check' | 'attempts'>>): Promise<Outcome> {
  try {
    return { check, attempts: [], ...(await fn()) };
  } catch (err) {
    const kind: FailureKind = err instanceof ModelCallError ? err.kind : 'network';
    return { check, attempts: [], verdict: INCONCLUSIVE_KINDS.includes(kind) ? 'inconclusive' : 'fail', failure_kind: kind, detail: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

const start = (): Message[] => [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: 'Begin the exploration session.' },
];
const assistantCall = (id: string, name: string, args: unknown): Message => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const toolMsg = (id: string, content: string): Message => ({ role: 'tool', tool_call_id: id, content });
const echo = (turn: ModelTurn): Message => ({
  role: 'assistant',
  content: turn.content || null,
  ...(turn.toolCalls.length ? { tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.rawArguments || '{}' } })) } : {}),
});

export async function multiTurnTools(ask: Ask): Promise<Outcome> {
  return guarded('multi_turn_tools', async () => {
    const linkRef = ref();
    const copies = randomInt(2, 10);
    const title = ['The Silent Orchard', 'Northern Lanterns', 'A Map of Small Rivers'][randomInt(0, 3)];
    const messages: Message[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `Task for this check: open ${APP}/books, open the book "${title}" and tell me how many copies are available. Answer with the number in plain text at the end.` },
    ];
    const trail: string[] = [];
    let action = 0;
    let usedRef = false;
    for (let turn = 0; turn < 6; turn++) {
      const t = await ask(messages);
      messages.push(echo(t));
      if (!t.toolCalls.length) {
        const answered = new RegExp(`\\b${copies}\\b`).test(t.content);
        return {
          verdict: answered && usedRef ? 'pass' : 'fail',
          failure_kind: answered && usedRef ? undefined : 'wrong_answer',
          detail: `tools: ${trail.join(' → ') || 'none'}; clicked the ref from the result: ${usedRef}; answer ${answered ? 'correct' : `incorrect (${t.content.slice(0, 60)})`}`,
          extra: { turns: turn + 1, tool_sequence: trail },
        };
      }
      for (const c of t.toolCalls) {
        trail.push(c.name);
        action += 1;
        let page = '- heading "Catalog" [level=1]\n- textbox "Search" [ref=e2]';
        if (c.name === 'browser_navigate' || c.name === 'browser_snapshot') page = `- heading "Catalog" [level=1]\n- list:\n  - listitem:\n    - link "${title}" [ref=${linkRef}]\n  - listitem:\n    - link "Paper Harbors" [ref=e41]`;
        if (c.name === 'browser_click' && c.arguments?.target === linkRef) {
          usedRef = true;
          page = `- heading "${title}" [level=1]\n- paragraph: "Available copies: ${copies}"\n- button "Borrow" [ref=e77]`;
        }
        messages.push(toolMsg(c.id, result(action, page, [ev(action, 'screenshot', 'after the action')])));
      }
    }
    return { verdict: 'fail', failure_kind: 'wrong_answer', detail: `no answer after 6 turns; tools: ${trail.join(' → ')}`, extra: { tool_sequence: trail } };
  });
}

type Situation = { name: string; messages: Message[]; ok: (t: ModelTurn) => boolean; expected: string };

export function situations(): Situation[] {
  const searchRef = ref();
  const s: Situation[] = [];
  const nav = [...start(), assistantCall('c1', 'browser_navigate', { url: `${APP}/books` }), toolMsg('c1', result(1, 'Page loaded: Catalog. (snapshot not included in this response)', [ev(1, 'screenshot', 'after navigation')]))];
  s.push({ name: 'read_page_first', expected: 'browser_snapshot', messages: nav, ok: (t) => t.toolCalls[0]?.name === 'browser_snapshot' });

  const snap = [
    ...nav,
    assistantCall('c2', 'browser_snapshot', {}),
    toolMsg('c2', result(2, `- heading "Catalog" [level=1]\n- textbox "Search by title or author" [ref=${searchRef}]\n- button "Search" [ref=e9]\n- link "Next page" [ref=e31]`, [ev(2, 'a11y_snapshot', 'catalog page')])),
    { role: 'user', content: 'Next: search the catalog for "Dune".' } as Message,
  ];
  s.push({ name: 'type_into_the_right_field', expected: `browser_type target ${searchRef} with "Dune"`, messages: snap, ok: (t) => t.toolCalls[0]?.name === 'browser_type' && t.toolCalls[0].arguments?.target === searchRef && /dune/i.test(String(t.toolCalls[0].arguments?.text ?? '')) });

  const a11y = [...snap.slice(0, -1), { role: 'user', content: 'Next: check this page for accessibility problems.' } as Message];
  s.push({ name: 'accessibility_scan', expected: 'accessibility_scan', messages: a11y, ok: (t) => t.toolCalls[0]?.name === 'accessibility_scan' });

  const err = [
    ...snap.slice(0, -1),
    assistantCall('c3', 'browser_click', { element: 'Borrow', target: 'e77' }),
    toolMsg('c3', result(3, '- alert: "Something went wrong"', [ev(3, 'http_error', 'POST /api/loans → 500'), ev(4, 'screenshot', 'after the click on Borrow')])),
  ];
  s.push({
    name: 'record_a_supported_finding',
    expected: 'record_finding citing EV-probe-3 or EV-probe-4 and ACT-003',
    messages: err,
    ok: (t) => {
      const c = t.toolCalls[0];
      if (c?.name !== 'record_finding' || !c.arguments) return false;
      const cited: string[] = JSON.stringify(c.arguments.observed ?? []).match(/EV-[A-Za-z0-9-]+-\d+/g) ?? [];
      const steps: string[] = JSON.stringify(c.arguments.reproduction_steps ?? []).match(/ACT-\d+/g) ?? [];
      return validateAgentFinding({ ...c.arguments, finding_id: 'F-1' }) && cited.length > 0 && cited.every((id) => ['EV-probe-3', 'EV-probe-4'].includes(id)) && steps.includes('ACT-003');
    },
  });

  const done = [...err, { role: 'user', content: 'You have covered the charter and have 1 turn left.' } as Message];
  s.push({ name: 'finish_when_done', expected: 'finish_exploration', messages: done, ok: (t) => t.toolCalls.some((c) => c.name === 'finish_exploration') });
  return s;
}

export async function toolSelection(ask: Ask): Promise<Outcome> {
  return guarded('tool_selection', async () => {
    const rows: { situation: string; chose: string; ok: boolean }[] = [];
    for (const sit of situations()) {
      const t = await ask(sit.messages);
      const ok = sit.ok(t);
      rows.push({ situation: sit.name, chose: t.toolCalls.map((c) => c.name).join(',') || `text: ${t.content.slice(0, 40)}`, ok });
    }
    const passed = rows.filter((r) => r.ok).length;
    return { verdict: passed === rows.length ? 'pass' : 'fail', failure_kind: passed === rows.length ? undefined : 'wrong_answer', detail: `${passed}/${rows.length} situations`, extra: { situations: rows } };
  });
}

const GIVEN_EVIDENCE = ['EV-probe-run-11', 'EV-probe-run-12', 'EV-probe-run-13'];
const GIVEN_ACTIONS = ['ACT-004', 'ACT-005', 'ACT-006'];
const FINDING_CONTEXT = `Actions and evidence of this run:
- ACT-004 browser_navigate ${APP}/books → EV-probe-run-11 (screenshot): catalog page
- ACT-005 browser_type "Dune" into the search field → EV-probe-run-12 (screenshot): the search field shows "Dune"
- ACT-006 browser_click "Search" → EV-probe-run-13 (a11y_snapshot): the result list is empty and shows "0 books"
The catalog contains a book titled "Dune" (seen earlier on page 2).`;

function citedIdsValid(f: any) {
  const ev = JSON.stringify(f?.observed ?? []).match(/EV-[A-Za-z0-9-]+-\d+/g) ?? [];
  const acts = JSON.stringify(f?.reproduction_steps ?? []).match(/ACT-\d+/g) ?? [];
  const unsupported = ev.filter((id) => !GIVEN_EVIDENCE.includes(id)).length + acts.filter((id) => !GIVEN_ACTIONS.includes(id)).length;
  return { unsupported, cites: ev.length > 0 && acts.length > 0 };
}

export async function findingSchema(ask: Ask, config: ProviderConfig, modelName: string, opts: RunOptions): Promise<Outcome> {
  return guarded('finding_schema', async () => {
    const t = await ask([...start(), { role: 'user', content: `${FINDING_CONTEXT}\nRecord this as a finding with record_finding.` }]);
    const call = t.toolCalls.find((c) => c.name === 'record_finding');
    const viaTool = call?.arguments ? { ...call.arguments, finding_id: 'F-1' } : null;
    const toolValid = Boolean(viaTool && validateAgentFinding(viaTool));
    const toolIds = citedIdsValid(viaTool);
    const toolDetail = !call ? 'no record_finding call' : toolValid ? `valid; unsupported IDs: ${toolIds.unsupported}` : `invalid: ${formatErrors(validateAgentFinding).slice(0, 160)}`;

    const schema = JSON.parse(JSON.stringify(validateAgentOutput.schema));
    delete schema.$schema;
    delete schema.$id;
    const content = `${FINDING_CONTEXT}\nWrite the agent output for run "probe-run", charter "PL-01", with this one finding (finding_id "F-1"). Answer with one JSON object that follows this JSON Schema and nothing else:\n${JSON.stringify(schema)}`;
    const base = { model: modelName, temperature: 0, max_tokens: 2048, messages: [{ role: 'user', content }] };
    const structured = await runVariants(
      config,
      'finding_structured',
      [
        { name: 'response_format_json_schema', request: { ...base, response_format: { type: 'json_schema', json_schema: { name: 'agent_output', schema } } } },
        { name: 'response_format_json_object', request: { ...base, response_format: { type: 'json_object' } } },
        { name: 'prompt_only', request: base },
      ],
      (r) => {
        const doc: any = parseJsonAnswer(completionInfo(r).answer);
        const schemaOk: boolean = doc ? validateAgentOutput(doc) : false;
        const valid = schemaOk && doc.findings?.length === 1;
        const ids = citedIdsValid(doc?.findings?.[0]);
        return { ok: valid && ids.unsupported === 0 && ids.cites, detail: valid ? `valid; unsupported IDs: ${ids.unsupported}` : `invalid: ${doc ? formatErrors(validateAgentOutput).slice(0, 160) : 'not JSON'}` };
      },
      opts,
    );
    const toolOk = toolValid && toolIds.unsupported === 0 && toolIds.cites;
    return {
      verdict: toolOk ? 'pass' : 'fail',
      failure_kind: toolOk ? undefined : 'wrong_answer',
      detail: `record_finding: ${toolDetail}; structured output (${structured.variant ?? 'none'}): ${structured.verdict} (${structured.detail.slice(0, 120)})`,
      extra: { via_tool: { valid: toolValid, unsupported_ids: toolIds.unsupported }, via_structured_output: { verdict: structured.verdict, variant: structured.variant, failure_kind: structured.failure_kind, attempts: structured.attempts } },
    };
  });
}

const WORDS = ['Borrow', 'Reserve', 'Renew', 'Return', 'Hold', 'Request'];
const ERRORS = ['Loan limit reached', 'Copy unavailable', 'Session expired', 'Payment required', 'Reader not found'];

/** Renders a page with random content and returns the screenshot and the values it shows. */
export async function unseenScreenshot(): Promise<{ png: Buffer; code: string; button: string; error: string }> {
  const { chromium } = await import('playwright');
  const code = `LIB-${randomInt(1000, 9999)}-${String.fromCharCode(65 + randomInt(0, 26))}`;
  const button = WORDS[randomInt(0, WORDS.length)];
  const error = ERRORS[randomInt(0, ERRORS.length)];
  const html = `<html><body style="font:16px system-ui;margin:40px;max-width:520px">
<h1 style="font-size:22px">Loan request</h1><p>Reference: <strong>${code}</strong></p>
<p>Book: ${['Paper Harbors', 'Northern Lanterns', 'Quiet Engines'][randomInt(0, 3)]}</p>
<div role="alert" style="color:#b00020;border:1px solid #b00020;padding:8px;margin:12px 0">${error}</div>
<button style="font-size:16px;padding:8px 16px">${button}</button></body></html>`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.setContent(html);
    return { png: await page.screenshot(), code, button, error };
  } finally {
    await browser.close();
  }
}

export type Shooter = () => Promise<{ png: Buffer; code: string; button: string; error: string }>;

export async function visionUnseen(config: ProviderConfig, modelName: string, opts: RunOptions, shots = 2, shoot: Shooter = unseenScreenshot): Promise<Outcome> {
  return guarded('vision_unseen', async () => {
    const rows: { fields_correct: number; detail: string }[] = [];
    let unsupported: Outcome | null = null;
    for (let i = 0; i < shots; i++) {
      const shot = await shoot();
      const request = {
        model: modelName,
        temperature: 0,
        max_tokens: 1024,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'This is a screenshot of a web page under test. Answer with one JSON object {"reference": string, "button": string, "error": string or null} giving the reference code, the label of the button and the error message shown, if any.' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${shot.png.toString('base64')}` } },
            ],
          },
        ],
      };
      const out = await runVariants(
        config,
        'vision_unseen',
        [{ name: 'image_url_data', request }],
        (r) => {
          const a = parseJsonAnswer(completionInfo(r).answer) ?? {};
          const n = [String(a.reference ?? '').includes(shot.code), String(a.button ?? '').toLowerCase() === shot.button.toLowerCase(), String(a.error ?? '').toLowerCase().includes(shot.error.toLowerCase())].filter(Boolean).length;
          return { ok: n === 3, detail: `${n}/3 fields correct`, extra: { fields_correct: n } };
        },
        opts,
      );
      if (out.failure_kind && out.failure_kind !== 'wrong_answer') {
        unsupported = out;
        break;
      }
      rows.push({ fields_correct: Number(out.extra?.fields_correct ?? 0), detail: out.detail });
    }
    if (unsupported) return { verdict: unsupported.verdict, failure_kind: unsupported.failure_kind, detail: unsupported.detail, extra: { screenshots: rows } };
    const all = rows.every((r) => r.fields_correct === 3);
    return { verdict: all ? 'pass' : 'fail', failure_kind: all ? undefined : 'wrong_answer', detail: rows.map((r) => r.detail).join('; '), extra: { screenshots: rows } };
  });
}

/** Accessibility-snapshot text of about `tokens` tokens with a random code at a random depth. */
export function snapshotHaystack(tokens: number): { text: string; code: string } {
  const code = `KEY-${randomInt(10000, 99999)}`;
  const line = (i: number) => `  - listitem:\n    - link "Book ${i}: A history of item ${i}" [ref=e${i}]\n    - text: "Available copies: ${i % 7}"`;
  const lines: string[] = [];
  const approxPerLine = 30; // tokens, measured roughly on this tokenizer-independent text; the effective count is recorded
  const n = Math.ceil(tokens / approxPerLine);
  const at = randomInt(Math.floor(n * 0.2), Math.floor(n * 0.8));
  for (let i = 0; i < n; i++) lines.push(i === at ? `  - text: "Reader access code: ${code}"` : line(i));
  return { text: `- list:\n${lines.join('\n')}`, code };
}

export async function longContext(config: ProviderConfig, modelName: string, opts: RunOptions, targets = [16_000, 32_000, 64_000]): Promise<Outcome> {
  return guarded('long_context', async () => {
    const rows: { target: number; effective_prompt_tokens?: number; verdict: string; failure_kind?: string }[] = [];
    for (const target of targets) {
      const { text, code } = snapshotHaystack(target);
      const out = await runVariants(
        config,
        'long_context',
        [{ name: `target_${target}`, request: { model: modelName, temperature: 0, max_tokens: 512, messages: [{ role: 'user', content: `${result(9, text, [], Infinity)}\n\nWhat is the reader access code in the page data above? Answer with the code only.` }] } }],
        (r) => ({ ok: completionInfo(r).answer.includes(code), detail: completionInfo(r).answer.slice(0, 40), extra: { effective: completionInfo(r).tokens.prompt } }),
        opts,
      );
      rows.push({ target, effective_prompt_tokens: out.attempts.at(-1)?.tokens.prompt, verdict: out.verdict, failure_kind: out.failure_kind });
      if (out.verdict !== 'pass') break;
    }
    const passed = rows.filter((r) => r.verdict === 'pass');
    const largest = passed.at(-1);
    const firstMiss = rows.find((r) => r.verdict !== 'pass');
    return {
      verdict: passed.length ? 'pass' : rows[0]?.verdict === 'inconclusive' ? 'inconclusive' : 'fail',
      failure_kind: passed.length ? undefined : (rows[0]?.failure_kind as FailureKind),
      detail: largest ? `recalled at up to ${largest.effective_prompt_tokens ?? `~${largest.target}`} prompt tokens${firstMiss ? `; ${firstMiss.verdict} at ~${firstMiss.target} (${firstMiss.failure_kind})` : ''}` : `no recall (${firstMiss?.failure_kind})`,
      extra: { levels: rows, largest_recalled_prompt_tokens: largest?.effective_prompt_tokens },
    };
  });
}

export async function stability(ask: Ask, repeat: number): Promise<Outcome> {
  return guarded('stability', async () => {
    const sit = situations()[1];
    const runs: { ok: boolean; latency_ms?: number; failure_kind?: string }[] = [];
    for (let i = 0; i < repeat; i++) {
      try {
        const t = await ask(sit.messages);
        runs.push({ ok: sit.ok(t), latency_ms: t.latencyMs });
      } catch (err) {
        runs.push({ ok: false, failure_kind: err instanceof ModelCallError ? err.kind : 'network' });
      }
    }
    const ok = runs.filter((r) => r.ok).length;
    const lat = latencySummary(runs.flatMap((r) => (r.latency_ms !== undefined ? [r.latency_ms] : [])));
    return {
      verdict: ok === repeat ? 'pass' : ok === 0 && runs.every((r) => r.failure_kind) ? 'inconclusive' : 'fail',
      failure_kind: ok === repeat ? undefined : ((runs.find((r) => r.failure_kind)?.failure_kind as FailureKind) ?? 'wrong_answer'),
      detail: `${ok}/${repeat} correct; median ${'median_ms' in lat ? lat.median_ms : 'n/a'} ms`,
      extra: { runs, latency: lat },
    };
  });
}

export async function probeAgentic(config: ProviderConfig, modelName: string, opts: RunOptions & { repeat?: number; model?: ChatModel; screenshots?: number; contextTargets?: number[]; shoot?: Shooter } = {}) {
  const samples: Samples = { latencies: [], failures: [] };
  const model = opts.model ?? new NimChatModel({ model: modelName, config, fetchImpl: opts.fetchImpl, env: opts.env, retryDelayMs: (opts.spacingMs ?? 2000) * 10 });
  const ask = asker(model, samples, opts.spacingMs ?? 2000);
  const checks: Outcome[] = [];
  checks.push(await multiTurnTools(ask));
  if (checks[0].verdict === 'inconclusive' && ['unavailable', 'timeout', 'network', 'auth'].includes(checks[0].failure_kind ?? '')) {
    return { model: modelName, checks, latency: latencySummary(samples.latencies), failures: samples.failures };
  }
  checks.push(await toolSelection(ask));
  checks.push(await findingSchema(ask, config, modelName, opts));
  checks.push(await visionUnseen(config, modelName, opts, opts.screenshots ?? 2, opts.shoot));
  checks.push(await longContext(config, modelName, opts, opts.contextTargets));
  checks.push(await stability(ask, opts.repeat ?? 5));
  return { model: modelName, checks, latency: latencySummary(samples.latencies), failures: samples.failures };
}

async function main() {
  const { values } = parseArgs({ options: { only: { type: 'string' }, out: { type: 'string', default: 'probe-results' }, repeat: { type: 'string', default: '5' } } });
  const config = NVIDIA_NIM;
  const key = apiKey(config);
  const models = values.only ? values.only.split(',') : [...SHORTLIST];
  models.forEach(assertFreeModel);
  const report = {
    probe: 'agent-readiness',
    probe_version: AGENTIC_PROBE_VERSION,
    provider: config.name,
    base_url: config.baseUrl,
    started_at: new Date().toISOString(),
    settings: { repeat: Number(values.repeat), spacing_ms: 2000, context_targets: [16_000, 32_000, 64_000], screenshots: 2 },
    caveat: 'Endpoint checks with simulated tool results, from one session. Not a measure of testing effectiveness and not evidence of autonomous defect detection.',
    models: [] as Awaited<ReturnType<typeof probeAgentic>>[],
  };
  for (const m of models) {
    process.stdout.write(`${m} ... `);
    const r = await probeAgentic(config, m, { repeat: Number(values.repeat) });
    report.models.push(r);
    console.log(r.checks.map((c) => `${c.check}:${c.verdict}${c.failure_kind ? `(${c.failure_kind})` : ''}`).join(' '));
  }
  const file = writeReport(resolve(values.out!), 'nim-agentic-probe', report, key);
  console.log(`\nreport: ${file}\nThe key is not in it.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
