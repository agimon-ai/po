import { defineDoc, type JsonObject } from '@agimon-ai/po-agent';

// Private to the storage projection: Session's tracked-document cache must not own this document, so its value is
// read and written as plain JSON (see MetadataIndexValue).
// history 'latest' keeps at most one base and CHECKPOINT_DELTAS deltas; fork 'current' copies the parent's current
// value, which the projection trims to the fork point because items are appended in ascending entry ID order.
export const EntryMetadataIndexDoc = defineDoc({
  kind: 'po.entry.metadata.index',
  version: 1,
  checkpointWhen: () => false,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: (): JsonObject => ({ items: [], truncated: false }),
});
