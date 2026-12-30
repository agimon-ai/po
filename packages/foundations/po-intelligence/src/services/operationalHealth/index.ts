import type { PoOperationalGraphPage } from '@agimon-ai/po-core/intelligence';
export const owners = ['po-network', 'po-profile', 'po-intelligence', 'po-routine', 'po-task', 'po-blocker', 'po-wake'];
export function unavailable(
  sourceId: string,
  state: 'missingSource' | 'unavailable' = 'unavailable',
): PoOperationalGraphPage {
  return { coverage: { sourceId, state, sourceRevision: null }, records: [] };
}
