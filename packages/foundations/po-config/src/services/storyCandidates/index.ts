import { isModelTierName, type ModelChoiceTier } from '@agimon-ai/po-core/modelTiers';

import type { PoReviewFeatureConfig } from '../../types/config';
import { isReviewModelId } from '../configPolicy';
import type { StoryModel, StoryReviewConsent } from './type';

/** Only pass connected, host-authorized models, in host preference order. Never consult repository policy. */
export function resolveStoryCandidates(
  feature: Pick<Readonly<PoReviewFeatureConfig>, 'fallbackModels'> & { readonly models?: readonly string[] },
  authorized: readonly StoryModel[],
  expandTier?: (tier: ModelChoiceTier) => readonly string[],
): readonly string[] {
  const vision = new Set(
    authorized
      .filter((model) => isReviewModelId(model.value) && model.input?.includes('image'))
      .map((model) => model.value),
  );
  const fallbacks = feature.fallbackModels ?? [];
  const expand = (entry: string): readonly string[] => {
    if (!isModelTierName(entry)) return vision.has(entry) ? [entry] : [];
    if (!expandTier) return [entry];
    return expandTier(entry).filter((id) => vision.has(id));
  };
  const primaryEntries = feature.models?.length
    ? expand(feature.models[0]!)
    : (() => {
        const auto = [...vision].find((id) => !fallbacks.includes(id));
        return auto ? [auto] : [];
      })();
  if (!primaryEntries.length) return [];
  const fallbackEntries = fallbacks.slice(0, 2).flatMap(expand);
  return [...new Set([...primaryEntries, ...fallbackEntries])].slice(0, 3);
}

/** Never silently promote a fallback or authorize a reconnected destination. */
export function storyConsentMatches(
  consent: StoryReviewConsent | undefined,
  feature: {
    enabled: boolean;
    models: readonly string[];
    fallbackModels?: readonly string[];
    trigger?: 'artifact' | 'on-demand';
  },
  destinations: readonly string[],
): boolean {
  if (!consent || !feature.enabled || consent.trigger !== (feature.trigger ?? 'artifact')) return false;
  const primary = feature.models[0] ?? consent.automaticResolvedPrimary;
  if (
    !primary ||
    primary !== consent.authorizedPrimary ||
    (feature.models.length === 0) !== !!consent.automaticResolvedPrimary
  )
    return false;
  const expected = [primary, ...(feature.fallbackModels ?? [])];
  return (
    expected.length === destinations.length &&
    expected.length === consent.authorizedFallbacks.length + 1 &&
    expected.every((id, i) => destinations[i] === id && (i === 0 || consent.authorizedFallbacks[i - 1] === id))
  );
}
