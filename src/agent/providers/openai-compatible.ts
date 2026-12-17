/**
 * Minimal client for OpenAI-compatible chat completion endpoints (NVIDIA NIM uses this format).
 *
 * The API key is read from an environment variable at call time and is never stored, returned, logged
 * or written anywhere. Every text that leaves this module goes through redact() first.
 */

export type ProviderConfig = {
  name: string;
  baseUrl: string;
  /** Name of the environment variable that holds the key. Never the key itself. */
  apiKeyEnv: string;
};

export const NVIDIA_NIM: ProviderConfig = {
  name: 'nvidia-nim',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  apiKeyEnv: 'NVIDIA_API_KEY',
};

export type ChatRequest = {
  model: string;
  messages: unknown[];
  max_tokens?: number;
  temperature?: number;
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  nvext?: unknown;
  [extra: string]: unknown;
};

export type ChatResult = {
  ok: boolean;
  status: number;
  latencyMs: number;
  body: any;
  /** Present when the request failed; already redacted. */
  error?: string;
  /** True when the client gave up waiting (the request may still have been processed by the provider). */
  timedOut?: boolean;
};

/**
 * Why a request did not produce a usable answer. Kept apart on purpose: an unavailable endpoint or a
 * rejected parameter says nothing about what the model can do, and a cut-off answer is not a wrong one.
 */
export type FailureKind =
  | 'unavailable' // 404 model not found, 502/503/504: the endpoint was not serving
  | 'timeout' // the client stopped waiting
  | 'network' // no HTTP response at all
  | 'rate_limited' // 429
  | 'auth' // 401/403: key missing, invalid or not entitled
  | 'param_unsupported' // 400/422: the endpoint rejected a parameter or input type (tools, schema, image...)
  | 'http_error' // any other non-2xx status
  | 'truncated' // the token limit cut the output before an answer (finish_reason "length")
  | 'empty_output' // 200 with no content and no tool call, not caused by the limit
  | 'wrong_answer'; // a complete answer that does not satisfy the check

export function classifyHttpFailure(r: ChatResult): FailureKind | null {
  if (r.ok) return null;
  if (r.timedOut) return 'timeout';
  if (r.status === 0) return 'network';
  if (r.status === 429) return 'rate_limited';
  if (r.status === 401 || r.status === 403) return 'auth';
  if (r.status === 404 || r.status === 502 || r.status === 503 || r.status === 504) return 'unavailable';
  if (r.status === 400 || r.status === 422) return 'param_unsupported';
  return 'http_error';
}

/** What the provider reported about one completion. Missing fields stay undefined: nothing is estimated. */
export function completionInfo(r: ChatResult) {
  const choice = r.body?.choices?.[0];
  const msg = choice?.message ?? {};
  const u = r.body?.usage ?? {};
  const reasoningText = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : '';
  const content = String(msg.content ?? '');
  return {
    finish_reason: choice?.finish_reason as string | undefined,
    content,
    /** The answer without an inline <think>…</think> block. */
    answer: content.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim(),
    tool_calls: (msg.tool_calls ?? []) as { id?: string; function?: { name?: string; arguments?: string } }[],
    reasoning_trace: reasoningText ? 'reasoning_field' : /<think>[\s\S]*?<\/think>/.test(content) ? 'think_tags' : 'none',
    tokens: {
      prompt: u.prompt_tokens as number | undefined,
      completion: u.completion_tokens as number | undefined,
      reasoning: (u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens) as number | undefined,
      total: u.total_tokens as number | undefined,
    },
  };
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  ok: boolean;
  text: () => Promise<string>;
}>;

export class MissingApiKeyError extends Error {}

/** Reads the key only when needed. */
export function apiKey(config: ProviderConfig, env: NodeJS.ProcessEnv = process.env): string {
  const key = env[config.apiKeyEnv];
  if (!key || !key.trim()) {
    throw new MissingApiKeyError(`set the ${config.apiKeyEnv} environment variable for this terminal session (see docs/providers.md); it is never read from a file in this repository`);
  }
  return key.trim();
}

/** Removes the key, and anything that looks like a bearer token, from a text. */
export function redact(text: string, key?: string): string {
  let out = text;
  if (key && key.length >= 8) out = out.split(key).join('[REDACTED]');
  return out.replace(/(Bearer\s+)[A-Za-z0-9._\-]{8,}/g, '$1[REDACTED]').replace(/nvapi-[A-Za-z0-9._\-]{8,}/g, '[REDACTED]');
}

export async function chat(
  config: ProviderConfig,
  request: ChatRequest,
  options: { fetchImpl?: Fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ChatResult> {
  const key = apiKey(config, options.env);
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as Fetch);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000);
  const started = Date.now();
  try {
    const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    const raw = redact(await res.text(), key);
    let body: any = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw: raw.slice(0, 2000) };
    }
    const latencyMs = Date.now() - started;
    if (!res.ok) return { ok: false, status: res.status, latencyMs, body, error: redact(JSON.stringify(body).slice(0, 500), key) };
    return { ok: true, status: res.status, latencyMs, body };
  } catch (err) {
    const timedOut = controller.signal.aborted;
    const message = timedOut ? `no response within ${options.timeoutMs ?? 120_000} ms` : err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, latencyMs: Date.now() - started, body: null, error: redact(message, key), timedOut };
  } finally {
    clearTimeout(timer);
  }
}
