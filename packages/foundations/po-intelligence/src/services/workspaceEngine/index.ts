import type {
  IntelligenceDirection,
  IntelligenceGuidance,
  IntelligenceOpportunity,
  IntelligenceSignal,
  IntelligenceSuppression,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { correlateIntelligenceItemsWithDetails } from '../correlation';
import { resolveOpportunityCanonicalKey } from '../ranking';
import { evaluateSuppressions, filterSuppressedItems, type SuppressionEvaluationOptions } from '../suppression';
export function prepare(
  items: readonly ProvenancedIntelligenceItem[],
  collectedAt: string,
  policy?: SuppressionEvaluationOptions,
) {
  // 1. Authoritative domain-scoped suppressions run BEFORE correlation and ranking.
  const suppressionEval = evaluateSuppressions(items, collectedAt, policy);
  const activeItems = filterSuppressedItems(items, suppressionEval);

  const suppressions = items.filter(
    (item): item is ProvenancedIntelligenceItem<IntelligenceSuppression> => item.kind === 'suppression',
  );

  // 2. Cross-plugin correlation intersects destinations, propagates most restrictive
  //    audience, and discards any group with an empty destination intersection.
  const correlation = correlateIntelligenceItemsWithDetails(activeItems);

  const directions: ProvenancedIntelligenceItem<IntelligenceDirection>[] = [];
  const signals: ProvenancedIntelligenceItem<IntelligenceSignal>[] = [];
  const guidance: ProvenancedIntelligenceItem<IntelligenceGuidance>[] = [];
  const opportunities: ProvenancedIntelligenceItem<IntelligenceOpportunity>[] = [];
  const canonicalKeyByItem = new WeakMap<ProvenancedIntelligenceItem<IntelligenceOpportunity>, string>();
  const corroborationByKey: Record<string, number> = {};

  for (const group of correlation.groups) {
    const contributorCount = group.contributorIds?.length ?? 1;
    for (const item of group.items) {
      const restrictedItem: ProvenancedIntelligenceItem = {
        ...item,
        ...(group.audience !== undefined ? { audience: group.audience } : {}),
        provenance: {
          ...item.provenance,
          permittedDestinations: [...group.permittedDestinations],
        },
      };
      switch (restrictedItem.kind) {
        case 'direction': {
          directions.push(restrictedItem as ProvenancedIntelligenceItem<IntelligenceDirection>);
          break;
        }
        case 'signal': {
          signals.push(restrictedItem as ProvenancedIntelligenceItem<IntelligenceSignal>);
          break;
        }
        case 'guidance': {
          guidance.push(restrictedItem as ProvenancedIntelligenceItem<IntelligenceGuidance>);
          break;
        }
        case 'opportunity': {
          const opportunityItem = restrictedItem as ProvenancedIntelligenceItem<IntelligenceOpportunity>;
          const canonicalKey =
            group.canonicalKey.length > 0 ? group.canonicalKey : resolveOpportunityCanonicalKey(opportunityItem);
          canonicalKeyByItem.set(opportunityItem, canonicalKey);
          corroborationByKey[canonicalKey] = Math.max(corroborationByKey[canonicalKey] ?? 0, contributorCount);
          opportunities.push(opportunityItem);
          break;
        }
        case 'suppression': {
          break;
        }
      }
    }
  }

  return {
    suppressionEval,
    suppressions,
    directions,
    signals,
    guidance,
    opportunities,
    canonicalKeyByItem,
    corroborationByKey,
  };
}
type Engine = { readonly prepare: typeof prepare };
export const WorkspaceEngine = defineServiceContract<Engine>()('po/intelligence-preparation', {
  scope: 'workspace',
  description: 'Prepare suppressed and correlated intelligence items for ranking.',
});
export const makeWorkspaceEngine = Effect.sync((): Engine => ({ prepare }));
