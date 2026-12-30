import { defineDoc, type JsonObject } from '@agimon-ai/po-agent';

export const ReceiptsDoc = defineDoc<{ receipts: JsonObject }>({
  kind: 'po.request-receipts',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ receipts: {} }),
});
