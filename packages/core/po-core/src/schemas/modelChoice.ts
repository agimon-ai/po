/**
 * The value a "Model choice" setting saves: a background tier name, or a custom `provider/model-id`.
 *
 * DESIGN PATTERNS:
 * - Pure and dependency free, so web, native and server code share one parser.
 * - A tier value follows the host's tier settings; a custom value is the plugin's own soft pin.
 *
 * AVOID:
 * - Treating an unknown bare word as a model: only `provider/id` is custom.
 */

/** Background tier names a model setting may hold, lowest first. */
export const MODEL_CHOICE_TIERS = ['fast', 'standard', 'strong'] as const;
export type ModelChoiceTier = (typeof MODEL_CHOICE_TIERS)[number];

/** Thinking levels a custom model choice offers, in display order. */
export const MODEL_CHOICE_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ModelChoiceThinkingLevel = (typeof MODEL_CHOICE_THINKING_LEVELS)[number];

/** A parsed model setting: a tier the host resolves, or the plugin's own model. */
export type ParsedModelChoice =
  | { readonly kind: 'tier'; readonly tier: ModelChoiceTier }
  | { readonly kind: 'custom'; readonly model: string };

/** True for `fast`, `standard` or `strong`. */
export function isModelTierName(value: unknown): value is ModelChoiceTier {
  return typeof value === 'string' && (MODEL_CHOICE_TIERS as readonly string[]).includes(value);
}

/** True for a known thinking level. */
export function isModelChoiceThinkingLevel(value: unknown): value is ModelChoiceThinkingLevel {
  return typeof value === 'string' && (MODEL_CHOICE_THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Reads a saved model setting. A tier name (any case, trimmed) is a tier; a `provider/id` (optionally
 * suffixed `:level`) is custom and kept as written; anything else, including empty, is undefined.
 */
export function parseModelChoice(value: unknown): ParsedModelChoice | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (isModelTierName(lower)) return { kind: 'tier', tier: lower };
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1 || /\s/.test(trimmed)) return undefined;
  return { kind: 'custom', model: trimmed };
}
