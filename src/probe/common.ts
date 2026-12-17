/**
 * Shared machinery of the model probes: request variants, failure classification, verdicts and latency.
 *
 * A probe answers "did this endpoint, today, do X?". It does not measure how well a model tests software,
 * and its results are never evidence of autonomous defect detection.
 */
import { chat, classifyHttpFailure, completionInfo, type ChatRequest, type ChatResult, type FailureKind, type Fetch, type ProviderConfig } from '../agent/providers/openai-compatible';

/**
 * pass: the check succeeded. fail: the endpoint answered and the check did not succeed (wrong answer, empty output,
 * or a parameter or input type the endpoint rejects). inconclusive: the run says nothing about the capability
 * (unavailable, timeout, rate limit, auth, output cut by the token limit even after a retry with a larger one).
 */
export type Verdict = 'pass' | 'fail' | 'inconclusive';

export const INCONCLUSIVE_KINDS: FailureKind[] = ['unavailable', 'timeout', 'network', 'rate_limited', 'auth', 'http_error', 'truncated'];

export type Attempt = {
  variant: string;
  status: number;
  latency_ms: number;
  finish_reason?: string;
  failure_kind?: FailureKind;
  tokens: ReturnType<typeof completionInfo>['tokens'];
  detail: string;
};

export type Outcome = {
  check: string;
  verdict: Verdict;
  failure_kind?: FailureKind;
  /** The variant that produced the verdict (for example which structured-output mechanism worked). */
  variant?: string;
  detail: string;
  attempts: Attempt[];
  extra?: Record<string, unknown>;
};

export type CheckResult = { ok: boolean; detail: string; extra?: Record<string, unknown> };
export type Variant = { name: string; request: ChatRequest };
export type RunOptions = { fetchImpl?: Fetch; env?: NodeJS.ProcessEnv; spacingMs?: number; timeoutMs?: number; maxTokensCap?: number };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request, with one wait-and-retry on 429 (free tier rate limit). */
export async function send(config: ProviderConfig, request: ChatRequest, opts: RunOptions): Promise<ChatResult> {
  let r = await chat(config, request, { fetchImpl: opts.fetchImpl, env: opts.env, timeoutMs: opts.timeoutMs });
  if (r.status === 429) {
    await sleep((opts.spacingMs ?? 2000) * 10);
    r = await chat(config, request, { fetchImpl: opts.fetchImpl, env: opts.env, timeoutMs: opts.timeoutMs });
  }
  await sleep(opts.spacingMs ?? 2000);
  return r;
}

/** Classifies a 200 response that the check did not accept. */
export function classifyAnswer(r: ChatResult): FailureKind {
  const info = completionInfo(r);
  const produced = info.answer.length > 0 || info.tool_calls.length > 0;
  if (info.finish_reason === 'length') return 'truncated';
  return produced ? 'wrong_answer' : 'empty_output';
}

export function attemptOf(variant: string, r: ChatResult, failure: FailureKind | undefined, detail: string): Attempt {
  const info = completionInfo(r);
  return { variant, status: r.status, latency_ms: r.latencyMs, finish_reason: info.finish_reason, failure_kind: failure, tokens: info.tokens, detail: detail.slice(0, 300) };
}

/**
 * Tries the variants in order. Moves to the next variant only when the endpoint rejected the parameters
 * (param_unsupported). An answer cut by the token limit is retried once with four times the limit
 * (capped), so a model that reasons before answering is not counted as unable.
 */
export async function runVariants(config: ProviderConfig, check: string, variants: Variant[], judge: (r: ChatResult) => CheckResult, opts: RunOptions = {}): Promise<Outcome> {
  const attempts: Attempt[] = [];
  let last: Outcome | null = null;
  for (const variant of variants) {
    let request = variant.request;
    for (let retry = 0; retry < 2; retry++) {
      const r = await send(config, request, opts);
      const http = classifyHttpFailure(r);
      if (http) {
        attempts.push(attemptOf(variant.name, r, http, r.error ?? ''));
        last = { check, verdict: INCONCLUSIVE_KINDS.includes(http) ? 'inconclusive' : 'fail', failure_kind: http, variant: variant.name, detail: `HTTP ${r.status}: ${(r.error ?? '').slice(0, 200)}`, attempts };
        break;
      }
      const verdict = judge(r);
      if (verdict.ok) {
        attempts.push(attemptOf(variant.name, r, undefined, verdict.detail));
        return { check, verdict: 'pass', variant: variant.name, detail: verdict.detail, attempts, extra: verdict.extra };
      }
      const kind = classifyAnswer(r);
      attempts.push(attemptOf(variant.name, r, kind, verdict.detail));
      last = { check, verdict: kind === 'truncated' ? 'inconclusive' : 'fail', failure_kind: kind, variant: variant.name, detail: verdict.detail, attempts, extra: verdict.extra };
      const limit = request.max_tokens ?? 1024;
      const cap = opts.maxTokensCap ?? 8192;
      if (kind === 'truncated' && retry === 0 && limit < cap) {
        request = { ...request, max_tokens: Math.min(limit * 4, cap) };
        continue;
      }
      break;
    }
    if (last?.failure_kind !== 'param_unsupported') break;
  }
  return last!;
}

/** Latency of the successful requests. Percentiles only with enough samples; one run is not stability. */
export function latencySummary(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  if (!s.length) return { samples: 0 };
  const pct = (p: number) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  return {
    samples: s.length,
    min_ms: s[0],
    median_ms: pct(50),
    ...(s.length >= 5 ? { p90_ms: pct(90) } : {}),
    max_ms: s[s.length - 1],
    ...(s.length < 3 ? { note: 'fewer than 3 samples: not a measure of stable performance' } : {}),
  };
}
