/**
 * Free capability probe for the candidate models of a provider (phase 14 preparation).
 *
 *   npm run probe:models                       # all candidates
 *   npm run probe:models -- --only nvidia/nemotron-3.5-bolt-e4b
 *
 * For each model it runs six small requests: basic reply, tool calling, structured output, reasoning
 * trace, image understanding and a long-context recall check (about 30k tokens). Requests are spaced to
 * stay under the free tier's rate limit and use small max_tokens. It only calls models that the official
 * catalog lists as "Free Endpoint" (see CANDIDATES below).
 *
 * The key is read from NVIDIA_API_KEY for this terminal session only. It is never printed or written:
 * the report keeps statuses, latencies, token counts and short redacted excerpts.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { NVIDIA_NIM, apiKey, chat, redact, type ChatRequest, type ChatResult, type Fetch, type ProviderConfig } from '../src/agent/providers/openai-compatible';

/** Chat-capable models that appear both in GET /v1/models and as "Free Endpoint" on build.nvidia.com (checked 2026-12-17). */
export const CANDIDATES = [
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'z-ai/glm-5.3-flash',
  'stepfun-ai/step-5-preview',
  'minimaxai/minimax-m3.1-flash',
  'moonshotai/kimi-k3.1-pro',
  'thinkingmachines/inkling-2-small',
  'thinkingmachines/inkling-2-mini',
  'poolside/laguna-xs-2.1',
];

export type ProbeName = 'basic' | 'tools' | 'structured' | 'reasoning' | 'vision' | 'long_context';
export type ProbeOutcome = { probe: ProbeName; passed: boolean; status: number; latencyMs: number; detail: string; tokens?: { prompt?: number; completion?: number } };

const FINDING_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' }, severity: { type: 'string', enum: ['minor', 'major', 'critical'] }, evidence_ids: { type: 'array', items: { type: 'string' } } },
  required: ['title', 'severity', 'evidence_ids'],
  additionalProperties: false,
};

const text = (r: ChatResult): string => String(r.body?.choices?.[0]?.message?.content ?? '');
const usage = (r: ChatResult) => ({ prompt: r.body?.usage?.prompt_tokens, completion: r.body?.usage?.completion_tokens });
const outcome = (probe: ProbeName, r: ChatResult, passed: boolean, detail: string): ProbeOutcome => ({
  probe,
  passed,
  status: r.status,
  latencyMs: r.latencyMs,
  detail: r.ok ? detail : `HTTP ${r.status}: ${r.error ?? ''}`.slice(0, 300),
  tokens: usage(r),
});

export function probeRequests(model: string, image: Buffer): Record<ProbeName, ChatRequest[]> {
  const base = { model, temperature: 0 };
  const needle = 'ZEBRA-7139';
  const filler = 'The practice library lends books to readers and keeps track of every loan. '.repeat(1700);
  return {
    basic: [{ ...base, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }],
    tools: [
      {
        ...base,
        max_tokens: 200,
        messages: [{ role: 'user', content: 'Use the tool to read the title of http://127.0.0.1:4400/books. Do not answer in text.' }],
        tools: [{ type: 'function', function: { name: 'get_page_title', description: 'Returns the title of a web page', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } }],
        tool_choice: 'auto',
      },
    ],
    structured: [
      // First the OpenAI-style json_schema; if the endpoint rejects it, NIM's guided_json.
      { ...base, max_tokens: 200, messages: [{ role: 'user', content: 'Report one finding: the search field has no label. Cite evidence EV-1.' }], response_format: { type: 'json_schema', json_schema: { name: 'finding', schema: FINDING_SCHEMA, strict: true } } },
      { ...base, max_tokens: 200, messages: [{ role: 'user', content: 'Report one finding as JSON: the search field has no label. Cite evidence EV-1.' }], nvext: { guided_json: FINDING_SCHEMA } },
    ],
    reasoning: [{ ...base, max_tokens: 1024, messages: [{ role: 'user', content: 'A reader may borrow at most 3 books. They have 2 and borrow 2 more, one is refused. How many do they have? Think it through, then answer with the number.' }] }],
    vision: [
      {
        ...base,
        max_tokens: 32,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'What text is written in the image? Answer with the text only.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` } }] }],
      },
    ],
    long_context: [
      {
        ...base,
        max_tokens: 32,
        messages: [{ role: 'user', content: `${filler.slice(0, filler.length / 2)}\nThe access code is ${needle}.\n${filler.slice(filler.length / 2)}\nWhat is the access code? Answer with the code only.` }],
      },
    ],
  };
}

export function judge(probe: ProbeName, r: ChatResult, attempt: number): ProbeOutcome {
  if (!r.ok) return outcome(probe, r, false, '');
  const msg = r.body?.choices?.[0]?.message ?? {};
  switch (probe) {
    case 'basic':
      return outcome(probe, r, /\bok\b/i.test(text(r)), `answer: ${text(r).slice(0, 40)}`);
    case 'tools': {
      const call = msg.tool_calls?.[0]?.function;
      let args: any = null;
      try {
        args = JSON.parse(call?.arguments ?? 'null');
      } catch {
        /* not JSON */
      }
      return outcome(probe, r, call?.name === 'get_page_title' && typeof args?.url === 'string', call ? `called ${call.name}(${String(call.arguments).slice(0, 80)})` : 'no tool call');
    }
    case 'structured': {
      let parsed: any = null;
      try {
        parsed = JSON.parse(text(r).replace(/^```(json)?|```$/g, '').trim());
      } catch {
        /* not JSON */
      }
      const valid = parsed && typeof parsed.title === 'string' && ['minor', 'major', 'critical'].includes(parsed.severity) && Array.isArray(parsed.evidence_ids) && Object.keys(parsed).length === 3;
      return outcome(probe, r, Boolean(valid), `${attempt === 0 ? 'response_format json_schema' : 'nvext guided_json'}: ${valid ? 'valid against the schema' : 'not valid'}`);
    }
    case 'reasoning': {
      const trace = msg.reasoning_content ?? msg.reasoning ?? (/<think>[\s\S]+<\/think>/.test(text(r)) ? 'think-tags' : null);
      return outcome(probe, r, Boolean(trace) && /\b3\b/.test(text(r)), trace ? `reasoning trace returned; answer: ${text(r).replace(/<think>[\s\S]*<\/think>/, '').trim().slice(0, 30)}` : `no separate reasoning trace; answer: ${text(r).slice(0, 30)}`);
    }
    case 'vision':
      return outcome(probe, r, /QA-?42/i.test(text(r)), `read: ${text(r).slice(0, 40)}`);
    case 'long_context':
      return outcome(probe, r, text(r).includes('ZEBRA-7139'), `answer: ${text(r).slice(0, 40)}; prompt tokens: ${r.body?.usage?.prompt_tokens ?? 'n/a'}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function probeModel(config: ProviderConfig, model: string, image: Buffer, opts: { fetchImpl?: Fetch; env?: NodeJS.ProcessEnv; spacingMs?: number } = {}): Promise<ProbeOutcome[]> {
  const results: ProbeOutcome[] = [];
  const requests = probeRequests(model, image);
  for (const probe of Object.keys(requests) as ProbeName[]) {
    let last: ProbeOutcome | null = null;
    for (const [attempt, req] of requests[probe].entries()) {
      let r = await chat(config, req, { fetchImpl: opts.fetchImpl, env: opts.env });
      if (r.status === 429) {
        await sleep((opts.spacingMs ?? 2000) * 10); // free tier rate limit: wait once, then retry once
        r = await chat(config, req, { fetchImpl: opts.fetchImpl, env: opts.env });
      }
      last = judge(probe, r, attempt);
      await sleep(opts.spacingMs ?? 2000);
      if (last.passed || (r.ok && probe !== 'structured')) break;
      if (probe === 'basic' && !r.ok) break;
    }
    results.push(last!);
    if (probe === 'basic' && !last!.passed && last!.status !== 200) break; // model unavailable: skip the rest
  }
  return results;
}

async function main() {
  const { values } = parseArgs({ options: { only: { type: 'string' }, out: { type: 'string', default: 'probe-results' } } });
  const config = NVIDIA_NIM;
  const key = apiKey(config); // fails early, without printing anything secret, if the variable is missing
  const models = values.only ? values.only.split(',') : CANDIDATES;
  const unknown = models.filter((m) => !CANDIDATES.includes(m));
  if (unknown.length) throw new Error(`not a free-endpoint candidate: ${unknown.join(', ')}`);
  const image = readFileSync(resolve(__dirname, '..', 'fixtures', 'probe-image.png'));

  const report: { provider: string; base_url: string; started_at: string; models: { model: string; probes: ProbeOutcome[] }[] } = {
    provider: config.name,
    base_url: config.baseUrl,
    started_at: new Date().toISOString(),
    models: [],
  };
  for (const model of models) {
    process.stdout.write(`${model} ... `);
    const probes = await probeModel(config, model, image);
    report.models.push({ model, probes });
    console.log(probes.map((p) => `${p.probe}:${p.passed ? 'yes' : 'no'}`).join(' '));
  }
  const dir = resolve(values.out!);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `nim-probe-${report.started_at.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, redact(JSON.stringify(report, null, 2), key) + '\n');
  console.log(`\nreport: ${file}\nThe key is not in it. Send that file for the comparison.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err), process.env.NVIDIA_API_KEY));
    process.exit(1);
  });
}
