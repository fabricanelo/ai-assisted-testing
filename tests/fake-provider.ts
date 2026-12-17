import type { Fetch } from '../src/agent/providers/openai-compatible';

// A fake key with the same shape as a real one. No real key is ever used in tests, and nothing here reaches the network.
export const FAKE_KEY = 'nvapi-TESTONLY0123456789abcdefghijklmnopqrstuvwxyz';
export const env = { NVIDIA_API_KEY: FAKE_KEY };

export type FakeReply = { status: number; body: unknown } | 'hang';
export type FakeCall = { url: string; headers: Record<string, string>; body: any };

/** A stand-in for fetch that answers from a function of the request body. 'hang' waits until the client aborts. */
export function fakeFetch(reply: (body: any, callIndex: number) => FakeReply): { fetchImpl: Fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    const body = JSON.parse(init.body ?? '{}');
    calls.push({ url, headers: init.headers, body });
    const r = reply(body, calls.length - 1);
    if (r === 'hang') {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
      });
    }
    return { status: r.status, ok: r.status < 400, text: async () => JSON.stringify(r.body) };
  };
  return { fetchImpl, calls };
}

/** A 200 chat completion. */
export function completion(message: Record<string, unknown>, opts: { finish_reason?: string; usage?: Record<string, unknown> } = {}) {
  return { status: 200, body: { choices: [{ message: { role: 'assistant', ...message }, finish_reason: opts.finish_reason ?? 'stop' }], usage: opts.usage } };
}

export function toolCall(name: string, args: unknown, id = 'call_1') {
  return completion({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, { finish_reason: 'tool_calls' });
}
