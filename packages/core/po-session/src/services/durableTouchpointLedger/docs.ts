import { defineDoc, type JsonObject } from '@agimon-ai/po-agent';

/** One bounded map of touchpoint retry records per session, keyed by stable request id in insertion order. */
export const TouchpointLedgerDoc = defineDoc<{ records: JsonObject }>({
  kind: 'po.touchpoint.ledger',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ records: {} }),
});
