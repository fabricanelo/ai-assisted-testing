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
};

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
    return { ok: false, status: 0, latencyMs: Date.now() - started, body: null, error: redact(err instanceof Error ? err.message : String(err), key) };
  } finally {
    clearTimeout(timer);
  }
}
