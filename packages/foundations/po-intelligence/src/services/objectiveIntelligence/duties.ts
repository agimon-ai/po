import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceContribution,
} from '@agimon-ai/po-core/intelligence';
import { WAKE_OWNER_REQUEST, type WakeProvider } from '@agimon-ai/po-wake/wakeRecords';

import { deriveAudience } from '.';
import { createWakeRecordAdapter } from '../recordAdapter';

const HOUR = 3_600_000;

/** Work the position owes now. The wording is fixed, so it is safe in every lane. */
export interface ObjectiveDuty {
  readonly provider: WakeProvider;
  readonly action: string;
  readonly benefit: string;
  /** The owner asked for this and is waiting, so it does not wait for the gap between unasked actions. */
  readonly ownerRequested?: boolean;
}

/**
 * A wake decides from its evidence packet, not from wake records, so due work that is only a record is never acted on.
 * This offers the same due records as evidence the decision can cite.
 */
export function createObjectiveDutyContributor(duties: readonly ObjectiveDuty[]) {
  return defineIntelligenceContributor({
    id: 'po-objective-duties',
    label: 'Position duties',
    version: '1.0.0',
    description: 'Owner corrections and daily reviews this position must handle now.',
    families: ['signal', 'opportunity'] as const,
    async collect({ authority, now, signal }) {
      const at = Date.parse(now);
      const audience = deriveAudience(authority);
      const items: IntelligenceContribution[] = [];
      for (const { provider, action, benefit, ownerRequested } of duties) {
        const records = (await provider.records(at, HOUR)).filter(({ due }) => due);
        signal.throwIfAborted();
        const { items: signals } = createWakeRecordAdapter().adapt({
          source: provider.source,
          records,
          audience,
          lane: authority.lane,
          observedAt: at,
          // On the hour, so evidence read twice during one decision is the same evidence.
          defaultTtlMs: (Math.floor(at / HOUR) + 2) * HOUR - at,
        });
        for (const item of signals) {
          const references = ownerRequested
            ? [
                ...item.references,
                {
                  namespace: provider.source,
                  resourceType: WAKE_OWNER_REQUEST,
                  resourceId: item.id,
                  revision: item.revision,
                },
              ]
            : item.references;
          items.push(
            { ...item, references },
            {
              version: PO_INTELLIGENCE_SCHEMA_VERSION,
              id: 'opportunity:' + item.id,
              revision: item.revision,
              observedAt: item.observedAt,
              expiresAt: item.expiresAt,
              audience,
              references,
              kind: 'opportunity',
              intent: 'act',
              summary: action,
              evidenceRefs: [item.id],
              expectedBenefit: benefit,
            },
          );
        }
      }
      return { items };
    },
  });
}
