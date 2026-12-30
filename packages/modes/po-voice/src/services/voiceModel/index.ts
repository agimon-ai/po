import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { parseModelChoice, type ModelTierService } from '@agimon-ai/po-core/modelTiers';

type TextCompletion = NonNullable<PoHeadlessExecutionContext['textCompletion']>;
type CompletionRequest = Parameters<TextCompletion['complete']>[1];

export interface VoiceModelOptions {
  /** `voice.autoCapture.model`: a tier name or a custom `provider/model-id` tried before the fast tier. */
  readonly reference: string | undefined;
  readonly completion: TextCompletion | undefined;
  readonly tiers: ModelTierService | undefined;
  readonly assertActive: () => void;
}

/**
 * The model for transcript checks, correction and narration: Voice's own model (when custom), then the chosen
 * tier (default `fast`) and higher, then the session model. Undefined when no model can be called.
 */
export async function resolveVoiceModel({ reference, completion, tiers, assertActive }: VoiceModelOptions) {
  if (!completion) return undefined;
  const parsed = parseModelChoice(reference);
  const tier = parsed?.kind === 'tier' ? parsed.tier : 'fast';
  const own = parsed?.kind === 'custom' && completion.available(parsed.model) ? parsed.model : undefined;
  const request = {
    consumer: 'po-voice',
    tier,
    ...(own === undefined ? {} : { own: [own] }),
    accept: (model: string) => completion.available(model),
  } as const;
  if (own === undefined) {
    const found = await tiers?.resolve(request);
    // A model that is only cooling down can answer later, so it still counts.
    if (!found || found.choices.length + found.skipped.length === 0) return undefined;
  }
  return {
    async complete(input: CompletionRequest): Promise<string> {
      assertActive();
      if (!tiers) return completion.complete(own!, input);
      const { value } = await tiers.run({ ...request, ...(input.signal ? { signal: input.signal } : {}) }, (choice) => {
        assertActive();
        return completion.complete(choice.model, input);
      });
      return value;
    },
  };
}
