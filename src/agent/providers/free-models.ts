/**
 * Chat-capable NVIDIA NIM models that appear both in GET /v1/models and as "Free Endpoint" on build.nvidia.com
 * (checked 2026-12-17). The probes and the agent runner refuse any other model, so the authorized budget of
 * USD 0 cannot be exceeded by a typo or a default.
 */
export const FREE_NIM_MODELS = [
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
] as const;

/** The three models chosen after the first probe (2026-12-17) for the focused second probe. */
export const SHORTLIST = ['nvidia/nemotron-3.5-bolt-e4b', 'poolside/laguna-xs-2.1', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'] as const;

/** Provisional model for the first real pilot. */
export const PILOT_MODEL = 'nvidia/nemotron-3.5-bolt-e4b';

export function assertFreeModel(model: string): void {
  if (!(FREE_NIM_MODELS as readonly string[]).includes(model)) {
    throw new Error(`"${model}" is not on the list of free NVIDIA NIM endpoints; the authorized budget is USD 0`);
  }
}
