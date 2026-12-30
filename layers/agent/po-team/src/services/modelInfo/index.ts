/**
 * Model identity and thinking-level resolution.
 *
 * DESIGN PATTERNS:
 * - A model string may carry a thinking level as a `:level` suffix. Only suffixes
 *   in THINKING_LEVELS are recognised, so a model id that legitimately contains a
 *   colon (`openrouter/vendor:free`) is never mistaken for a thinking request
 * - `max` is excluded from the default supported set because a model only offers
 *   it when its thinkingLevelMap says so explicitly
 *
 * AVOID:
 * - Splitting a model string on the first colon; the suffix is at the end
 * - Assuming a missing thinkingLevelMap means "no thinking"; it means "unknown",
 *   which is treated as the standard set
 */

import { THINKING_LEVELS, splitKnownThinkingSuffix, type ThinkingLevel } from '@agimon-ai/po-agent/modelFallback';
import {
  parseModelChoice,
  type ModelChoice,
  type ModelChoiceTier,
  type ModelTierService,
} from '@agimon-ai/po-core/modelTiers';

export { THINKING_LEVELS, splitKnownThinkingSuffix, type ThinkingLevel };
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

const PROVIDER_SEPARATOR = '/';

export interface ModelInfo {
  provider: string;
  id: string;
  fullId: string;
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
}

interface RegistryModelLike {
  provider: string;
  id: string;
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
}

export function toModelInfo(model: RegistryModelLike): ModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    fullId: `${model.provider}${PROVIDER_SEPARATOR}${model.id}`,
    api: model.api,
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
  };
}

export type TeamModelTierResolver = Pick<ModelTierService, 'resolve'>;

const TIER_LABELS: Readonly<Record<ModelChoiceTier, string>> = {
  fast: 'Fast tier',
  standard: 'Standard tier',
  strong: 'Strong tier',
};

/** Human-readable label for a host model tier, e.g. `"Fast tier"`. */
export function modelTierLabel(tier: ModelChoiceTier): string {
  return TIER_LABELS[tier];
}

/** Returns the tier label (e.g. `"Fast tier"`) when `value` names a tier, otherwise `undefined`. */
export function parseModelTierLabel(value: string | undefined): string | undefined {
  const parsed = parseModelChoice(value);
  return parsed?.kind === 'tier' ? modelTierLabel(parsed.tier) : undefined;
}

/** Host tier choices for subagents: the requested tier and higher, healthy and signed in. Undefined without tiers. */
export async function teamTierChoices(
  service: TeamModelTierResolver | undefined,
  tier: ModelChoiceTier = 'standard',
): Promise<readonly ModelChoice[] | undefined> {
  if (!service) return undefined;
  try {
    const { choices } = await service.resolve({ consumer: 'po-team', tier, session: 'never' });
    return choices;
  } catch {
    return undefined;
  }
}

/** Host tier fallbacks for subagents: the requested tier (default `standard`) and higher, healthy and signed in. */
export async function teamTierModels(
  service: TeamModelTierResolver | undefined,
  tier: ModelChoiceTier = 'standard',
): Promise<string[] | undefined> {
  const choices = await teamTierChoices(service, tier);
  return choices?.map((choice) => (choice.thinking ? `${choice.model}:${choice.thinking}` : choice.model));
}

export async function availableModelInfos(execution: {
  readonly model?: RegistryModelLike;
  readonly getAvailableModels?: () => Promise<readonly RegistryModelLike[]>;
}): Promise<ModelInfo[]> {
  const models = await execution.getAvailableModels?.();
  if (models) return models.map(toModelInfo);
  return execution.model ? [toModelInfo(execution.model)] : [];
}
/** Resolve the effective thinking level from a model string (which may contain a known suffix like `:high`)
 * and an explicit thinking config value. Returns `undefined` when no thinking is applicable
 * (e.g. no model was specified, or the model has no suffix and no config was provided). */
export function resolveEffectiveThinking(
  model: string | undefined,
  configThinking: string | false | undefined,
): string | undefined {
  if (!model) return undefined;
  const { thinkingSuffix } = splitKnownThinkingSuffix(model);
  if (thinkingSuffix) return thinkingSuffix.slice(1);
  return THINKING_LEVELS.find((level) => level === configThinking);
}

export function findModelInfo(
  model: string | undefined,
  availableModels: ModelInfo[] | undefined,
  preferredProvider?: string,
): ModelInfo | undefined {
  if (!model || !availableModels || availableModels.length === 0) return undefined;
  const { baseModel } = splitKnownThinkingSuffix(model);
  const exact = availableModels.find((entry) => entry.fullId === baseModel);
  if (exact) return exact;

  // A bare id can be ambiguous across providers. Prefer the caller's provider,
  // and otherwise resolve only when exactly one provider offers the id.
  const matches = availableModels.filter((entry) => entry.id === baseModel);
  if (preferredProvider) {
    const preferred = matches.find((entry) => entry.provider === preferredProvider);
    if (preferred) return preferred;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function getSupportedThinkingLevels(model: ModelInfo | undefined): ThinkingLevel[] {
  if (!model) return THINKING_LEVELS.filter((level) => level !== 'max');
  if (model.reasoning === false) return ['off'];

  if (!model.thinkingLevelMap) return THINKING_LEVELS.filter((level) => level !== 'max');

  const levels = THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    // The extended levels are opt-in: they count as supported only when mapped.
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
  return levels;
}
