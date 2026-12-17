/**
 * First probe (capabilities), version 2. Six small checks per model on free endpoints only.
 *
 *   npm run probe:models                                   # all free candidates
 *   npm run probe:models -- --only nvidia/nemotron-3.5-bolt-e4b --repeat 5
 *
 * Changes from version 1 (2026-12-17 review of the first report):
 *  1. Output limits are large enough for reasoning models (512–2048), and an answer cut by the limit
 *     (finish_reason "length") is retried once with four times the limit; if it is still cut, the check is
 *     "inconclusive", not failed.
 *  2. Structured output tries response_format json_schema, then json_object with the schema in the prompt,
 *     then nvext guided_json. A variant the endpoint rejects is recorded as param_unsupported and the next one runs.
 *  3. Reasoning: the verdict is the correctness of the answer; whether a separate trace was returned is
 *     recorded apart (reasoning_field, think_tags or none). No trace does not mean no reasoning.
 *  4. Every attempt records finish_reason and the token counts the provider reports (prompt, completion,
 *     reasoning), and nothing that it does not report.
 *  5. Failures are classified: unavailable, timeout, network, rate_limited, auth, param_unsupported,
 *     http_error, truncated, empty_output, wrong_answer.
 *  6. Long context records the target and the effective prompt tokens reported by the provider.
 *  7. Latency is summarized from --repeat samples of the basic check; fewer than 3 samples are flagged.
 *
 * The key is read from NVIDIA_API_KEY for this terminal session only and is never printed or written.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { NVIDIA_NIM, apiKey, completionInfo, redact, type ChatRequest, type ChatResult, type ProviderConfig } from '../src/agent/providers/openai-compatible';
import { FREE_NIM_MODELS, assertFreeModel } from '../src/agent/providers/free-models';
import { latencySummary, runVariants, type CheckResult, type Outcome, type RunOptions, type Variant } from '../src/probe/common';

export const PROBE_VERSION = 2;
/** Kept for compatibility with version 1 callers. */
export const CANDIDATES: readonly string[] = FREE_NIM_MODELS;

export type ProbeName = 'basic' | 'tools' | 'structured' | 'reasoning' | 'vision' | 'long_context';

const FINDING_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' }, severity: { type: 'string', enum: ['minor', 'major', 'critical'] }, evidence_ids: { type: 'array', items: { type: 'string' } } },
  required: ['title', 'severity', 'evidence_ids'],
  additionalProperties: false,
};

/** Calibrated on the first run: 1,700 repetitions of the filler sentence gave 23.8k–25.6k prompt tokens. */
export const TOKENS_PER_FILLER = 14.5;
const FILLER = 'The practice library lends books to readers and keeps track of every loan. ';
export const NEEDLE = 'ZEBRA-7139';

export function longContextPrompt(targetTokens: number): string {
  const reps = Math.ceil(targetTokens / TOKENS_PER_FILLER);
  const half = FILLER.repeat(Math.floor(reps / 2));
  return `${half}\nThe access code is ${NEEDLE}.\n${FILLER.repeat(reps - Math.floor(reps / 2))}\nWhat is the access code? Answer with the code only.`;
}

export function variantsFor(probe: ProbeName, model: string, image: Buffer, contextTokens = 30_000): Variant[] {
  const base = { model, temperature: 0 };
  const findingPrompt = 'Report one finding: the search field has no label. Cite evidence EV-1.';
  switch (probe) {
    case 'basic':
      return [{ name: 'plain', request: { ...base, max_tokens: 512, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] } }];
    case 'tools':
      return [
        {
          name: 'tools_auto',
          request: {
            ...base,
            max_tokens: 1024,
            messages: [{ role: 'user', content: 'Use the tool to read the title of http://127.0.0.1:4400/books. Do not answer in text.' }],
            tools: [{ type: 'function', function: { name: 'get_page_title', description: 'Returns the title of a web page', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } }],
            tool_choice: 'auto',
          },
        },
      ];
    case 'structured':
      return [
        { name: 'response_format_json_schema', request: { ...base, max_tokens: 1024, messages: [{ role: 'user', content: findingPrompt }], response_format: { type: 'json_schema', json_schema: { name: 'finding', schema: FINDING_SCHEMA, strict: true } } } },
        {
          name: 'response_format_json_object',
          request: {
            ...base,
            max_tokens: 1024,
            messages: [{ role: 'user', content: `${findingPrompt}\nAnswer with one JSON object that follows this JSON Schema, and nothing else:\n${JSON.stringify(FINDING_SCHEMA)}` }],
            response_format: { type: 'json_object' },
          },
        },
        { name: 'nvext_guided_json', request: { ...base, max_tokens: 1024, messages: [{ role: 'user', content: `${findingPrompt} Answer as JSON.` }], nvext: { guided_json: FINDING_SCHEMA } } },
      ];
    case 'reasoning':
      return [{ name: 'plain', request: { ...base, max_tokens: 2048, messages: [{ role: 'user', content: 'A reader may borrow at most 3 books. They have 2 and borrow 2 more, one is refused. How many do they have? Think it through, then answer with the number.' }] } }];
    case 'vision':
      return [
        {
          name: 'image_url_data',
          request: {
            ...base,
            max_tokens: 512,
            messages: [{ role: 'user', content: [{ type: 'text', text: 'What text is written in the image? Answer with the text only.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` } }] }],
          },
        },
      ];
    case 'long_context':
      return [{ name: `target_${contextTokens}`, request: { ...base, max_tokens: 512, messages: [{ role: 'user', content: longContextPrompt(contextTokens) }] } }];
  }
}

export function parseJsonAnswer(text: string): any {
  const cleaned = text.replace(/^```(json)?\s*|\s*```$/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

export function judgeProbe(probe: ProbeName, r: ChatResult, contextTokens = 30_000): CheckResult {
  const info = completionInfo(r);
  switch (probe) {
    case 'basic':
      return { ok: /\bok\b/i.test(info.answer), detail: `answer: ${info.answer.slice(0, 40)}` };
    case 'tools': {
      const call = info.tool_calls[0]?.function;
      const args = parseJsonAnswer(call?.arguments ?? '');
      return { ok: call?.name === 'get_page_title' && typeof args?.url === 'string', detail: call ? `called ${call.name}(${String(call.arguments).slice(0, 80)})` : 'no tool call' };
    }
    case 'structured': {
      const p = parseJsonAnswer(info.answer);
      const valid = p && typeof p.title === 'string' && ['minor', 'major', 'critical'].includes(p.severity) && Array.isArray(p.evidence_ids) && Object.keys(p).length === 3;
      return { ok: Boolean(valid), detail: valid ? 'valid against the schema' : `not valid against the schema: ${info.answer.slice(0, 80)}` };
    }
    case 'reasoning': {
      // The last number in the answer (after any inline <think> block) is taken as the model's answer.
      const correct = (info.answer.match(/\d+/g) ?? []).at(-1) === '3';
      return {
        ok: correct,
        detail: `answer ${correct ? 'correct' : 'incorrect'}; reasoning trace: ${info.reasoning_trace}`,
        extra: { answer_correct: correct, reasoning_trace: info.reasoning_trace, reasoning_tokens: info.tokens.reasoning },
      };
    }
    case 'vision':
      return { ok: /QA-?42/i.test(info.answer), detail: `read: ${info.answer.slice(0, 40)}` };
    case 'long_context': {
      const effective = info.tokens.prompt;
      return {
        ok: info.answer.includes(NEEDLE),
        detail: `answer: ${info.answer.slice(0, 40)}; effective prompt tokens: ${effective ?? 'not reported'}`,
        extra: { target_tokens: contextTokens, effective_prompt_tokens: effective, below_target: effective !== undefined ? effective < contextTokens * 0.9 : undefined },
      };
    }
  }
}

export const PROBES: ProbeName[] = ['basic', 'tools', 'structured', 'reasoning', 'vision', 'long_context'];

export async function probeModel(
  config: ProviderConfig,
  model: string,
  image: Buffer,
  opts: RunOptions & { repeat?: number; contextTokens?: number } = {},
): Promise<{ model: string; checks: Outcome[]; latency: ReturnType<typeof latencySummary> }> {
  const checks: Outcome[] = [];
  const latencies: number[] = [];
  for (const probe of PROBES) {
    const variants = variantsFor(probe, model, image, opts.contextTokens);
    const runs = probe === 'basic' ? Math.max(1, opts.repeat ?? 1) : 1;
    let outcome!: Outcome;
    for (let i = 0; i < runs; i++) {
      outcome = await runVariants(config, probe, variants, (r) => judgeProbe(probe, r, opts.contextTokens), opts);
      for (const a of outcome.attempts) if (a.status === 200) latencies.push(a.latency_ms);
      if (i === 0) checks.push(outcome);
      else checks[0].extra = { ...(checks[0].extra ?? {}), [`repeat_${i + 1}`]: outcome.verdict };
    }
    // The endpoint is not serving: the remaining checks would only measure the same outage.
    if (probe === 'basic' && checks[0].verdict === 'inconclusive' && ['unavailable', 'timeout', 'network', 'auth'].includes(checks[0].failure_kind ?? '')) break;
  }
  return { model, checks, latency: latencySummary(latencies) };
}

export function writeReport(dir: string, prefix: string, report: { started_at: string }, key: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${prefix}-${report.started_at.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, redact(JSON.stringify(report, null, 2), key) + '\n');
  return file;
}

async function main() {
  const { values } = parseArgs({
    options: {
      only: { type: 'string' },
      out: { type: 'string', default: 'probe-results' },
      repeat: { type: 'string', default: '3' },
      'context-tokens': { type: 'string', default: '30000' },
    },
  });
  const config = NVIDIA_NIM;
  const key = apiKey(config); // fails early, without printing anything secret, if the variable is missing
  const models = values.only ? values.only.split(',') : [...FREE_NIM_MODELS];
  models.forEach(assertFreeModel);
  const image = readFileSync(resolve(__dirname, '..', 'fixtures', 'probe-image.png'));
  const repeat = Number(values.repeat);
  const contextTokens = Number(values['context-tokens']);

  const report = {
    probe: 'capabilities',
    probe_version: PROBE_VERSION,
    provider: config.name,
    base_url: config.baseUrl,
    started_at: new Date().toISOString(),
    settings: { repeat, context_tokens: contextTokens, spacing_ms: 2000, timeout_ms: 120_000 },
    caveat: 'Endpoint capability checks from one session. Not a measure of testing effectiveness and not evidence of defect detection.',
    models: [] as Awaited<ReturnType<typeof probeModel>>[],
  };
  for (const model of models) {
    process.stdout.write(`${model} ... `);
    const result = await probeModel(config, model, image, { repeat, contextTokens });
    report.models.push(result);
    console.log(result.checks.map((c) => `${c.check}:${c.verdict}${c.failure_kind ? `(${c.failure_kind})` : ''}`).join(' '));
  }
  const file = writeReport(resolve(values.out!), 'nim-probe-v2', report, key);
  console.log(`\nreport: ${file}\nThe key is not in it.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
