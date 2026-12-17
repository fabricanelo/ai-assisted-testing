/**
 * NVIDIA NIM adapter for the agent loop. Only free endpoints are accepted (USD 0 budget). The key is read
 * from NVIDIA_API_KEY by the client at call time and never reaches the loop, the logs or the run files.
 */
import { NVIDIA_NIM, chat, classifyHttpFailure, completionInfo, type Fetch, type ProviderConfig } from './openai-compatible';
import { assertFreeModel } from './free-models';
import { ModelCallError, parseToolArguments, type ChatModel, type CompletionRequest, type ModelTurn } from '../model';

export type NimModelOptions = {
  model: string;
  config?: ProviderConfig;
  fetchImpl?: Fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Waits before the single retry of a rate-limited or unavailable call. */
  retryDelayMs?: number;
};

export class NimChatModel implements ChatModel {
  readonly id: string;
  private readonly config: ProviderConfig;

  constructor(private readonly options: NimModelOptions) {
    this.config = options.config ?? NVIDIA_NIM;
    if (this.config.baseUrl === NVIDIA_NIM.baseUrl) assertFreeModel(options.model);
    this.id = `${this.config.name}/${options.model}`;
  }

  async complete(request: CompletionRequest): Promise<ModelTurn> {
    const body = {
      model: this.options.model,
      messages: request.messages,
      ...(request.tools.length ? { tools: request.tools.map((t) => ({ type: 'function', function: t })), tool_choice: 'auto' } : {}),
      max_tokens: request.maxTokens,
      temperature: request.temperature,
    };
    const call = () => chat(this.config, body, { fetchImpl: this.options.fetchImpl, env: this.options.env, timeoutMs: this.options.timeoutMs ?? 120_000 });
    let r = await call();
    let attempts = 1;
    const first = classifyHttpFailure(r);
    if (first === 'rate_limited' || first === 'unavailable' || first === 'timeout') {
      await new Promise((ok) => setTimeout(ok, this.options.retryDelayMs ?? 20_000));
      r = await call();
      attempts = 2;
    }
    const failure = classifyHttpFailure(r);
    if (failure) throw new ModelCallError(failure, `HTTP ${r.status}: ${(r.error ?? '').slice(0, 300)}`, attempts);

    const info = completionInfo(r);
    return {
      content: info.answer,
      toolCalls: info.tool_calls.map((c, i) => ({
        id: c.id ?? `call_${i}`,
        name: c.function?.name ?? '',
        rawArguments: c.function?.arguments ?? '',
        arguments: parseToolArguments(c.function?.arguments),
      })),
      finishReason: info.finish_reason,
      usage: { prompt: info.tokens.prompt, completion: info.tokens.completion, reasoning: info.tokens.reasoning },
      latencyMs: r.latencyMs,
      reasoningTrace: info.reasoning_trace as ModelTurn['reasoningTrace'],
      attempts,
      ...(attempts > 1 && first ? { recoveredFailures: [first] } : {}),
    };
  }
}
