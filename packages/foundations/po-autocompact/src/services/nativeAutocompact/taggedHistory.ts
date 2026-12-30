import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { buildCompactedTaggedDigest } from '@agimon-ai/po-session/historyQuery';

import { AUTOCOMPACT_EVENT, type AutocompactTelemetry } from '../autocompactTelemetry';

/**
 * The bounded `<recoverable-tagged-history>` digest (at most 12 items and 2,000 characters) of subagent and Plan
 * results at or before `beforeEntryId`, read through the metadata index and at most 12 entry rows. Returns an empty
 * string when the host has no indexed history, nothing is tagged, or the read fails: a digest never blocks compaction.
 */
export async function loadTaggedHistoryDigest(
  execution: PoHeadlessExecutionContext,
  beforeEntryId: string | undefined,
  telemetry: Pick<AutocompactTelemetry, 'recordWarning'>,
): Promise<string> {
  const session = execution.session;
  if (
    !session.readMetadataIndex ||
    !session.readEntriesById ||
    !session.findLatestCompactionBoundary ||
    !session.scanHistory
  )
    return '';
  try {
    return await buildCompactedTaggedDigest(
      {
        ...(session.conversationId === undefined ? {} : { conversationId: session.conversationId }),
        readMetadataIndex: (filter) => session.readMetadataIndex!(filter),
        readEntriesById: (ids) => session.readEntriesById!(ids),
        findLatestCompactionBoundary: (at) => session.findLatestCompactionBoundary!(at),
        scanHistory: (query) => session.scanHistory!(query),
      },
      beforeEntryId === undefined ? {} : { beforeEntryId },
    );
  } catch (error) {
    await telemetry.recordWarning(AUTOCOMPACT_EVENT.taggedHistoryFailed, error).catch(() => undefined);
    return '';
  }
}
