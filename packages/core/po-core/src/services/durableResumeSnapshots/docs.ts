import { defineDoc, defineDocFamily } from '@agimon-ai/po-agent';

import type { ResumeCustom, ResumeStatistics } from './type';

// Private to the storage projection: Session's tracked-document cache must not own this document.
export const ResumeStatisticsDoc = defineDoc({
  kind: 'po.resume.statistics',
  version: 1,
  checkpointWhen: () => false,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: (): ResumeStatistics => ({
    complete: false,
    firstEntryId: null,
    latestEntryId: null,
    firstPiEntry: null,
    hasContextBoundary: false,
    messageCount: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    distinctToolCalls: 0,
    toolResults: 0,
    contextTokens: null,
    assistantTokens: 0,
    customUsageTokens: {},
    toolCallIds: {},
    changes: [],
  }),
});

export const ResumeCustomDoc = defineDocFamily({
  kind: 'po.resume.custom',
  version: 1,
  checkpointWhen: () => false,
  family: true,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  // A null seed keeps the declared type from naming the transport JsonValue, which po-core cannot reference.
  initial: (_seed: null): ResumeCustom => ({
    latest: null,
    accepted: null,
    acceptedKnown: false,
    acceptedSchema: null,
    changes: [],
  }),
});
