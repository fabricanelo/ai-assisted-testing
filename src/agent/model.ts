/**
 * The interface between the agent loop and a language model. The loop never talks to a provider directly:
 * a real endpoint (NimChatModel) and a scripted stand-in (ScriptedModel, used in CI) look the same to it.
 */
import type { FailureKind } from './providers/openai-compatible';

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

export type ModelToolCall = {
  id: string;
  name: string;
  /** Parsed arguments, or null when the model sent text that is not a JSON object. */
  arguments: Record<string, unknown> | null;
  rawArguments: string;
};

export type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export type Usage = { prompt?: number; completion?: number; reasoning?: number };

export type ModelTurn = {
  content: string;
  toolCalls: ModelToolCall[];
  finishReason?: string;
  /** Only what the provider reported. */
  usage: Usage;
  latencyMs: number;
  reasoningTrace: 'reasoning_field' | 'think_tags' | 'none';
  /** Requests sent to the provider for this turn, retries included (1 when there was no retry). */
  attempts?: number;
  /** Kinds of the failed requests that a retry recovered from. */
  recoveredFailures?: FailureKind[];
};

export type CompletionRequest = { messages: Message[]; tools: ToolSpec[]; maxTokens: number; temperature: number };

export interface ChatModel {
  /** Provider and model name, recorded in the run manifest and the model log. */
  readonly id: string;
  complete(request: CompletionRequest): Promise<ModelTurn>;
}

export class ModelCallError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    /** Requests sent before giving up, retries included. */
    readonly attempts = 1,
  ) {
    super(message);
    this.name = 'ModelCallError';
  }
}

export function parseToolArguments(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw === '') return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** What a scripted policy returns: a turn whose tool calls need only a name and arguments. */
export type ScriptedTurn = Partial<Omit<ModelTurn, 'toolCalls'>> & { toolCalls?: { name: string; arguments: Record<string, unknown> | string }[] };

/**
 * A model that follows a fixed policy instead of calling a provider. Deterministic, offline and free:
 * it is what CI runs the loop with. A policy sees exactly what a real model would see.
 */
export class ScriptedModel implements ChatModel {
  readonly id: string;
  private calls = 0;
  constructor(
    private readonly policy: (request: CompletionRequest, call: number) => ScriptedTurn,
    id = 'scripted/mock',
  ) {
    this.id = id;
  }

  async complete(request: CompletionRequest): Promise<ModelTurn> {
    const n = this.calls++;
    const out = this.policy(request, n);
    return {
      content: out.content ?? '',
      toolCalls: (out.toolCalls ?? []).map((c, i) => {
        const raw = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments);
        return { id: `call_${n}_${i}`, name: c.name, rawArguments: raw, arguments: parseToolArguments(raw) };
      }),
      finishReason: out.finishReason ?? ((out.toolCalls ?? []).length ? 'tool_calls' : 'stop'),
      usage: out.usage ?? {},
      latencyMs: out.latencyMs ?? 0,
      reasoningTrace: out.reasoningTrace ?? 'none',
      ...(out.attempts ? { attempts: out.attempts } : {}),
      ...(out.recoveredFailures ? { recoveredFailures: out.recoveredFailures } : {}),
    };
  }
}
