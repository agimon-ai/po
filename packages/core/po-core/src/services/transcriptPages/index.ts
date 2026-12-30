import type { Context } from '@agimon-ai/po-contract/context';

import type { JsonValue, TranscriptPage, TranscriptPageRequest } from '../../exports/sessionProtocol';
import type { Entry } from '../../types/server/directHarnessRuntime';
import { recordTranscriptProjection } from '../platformFiles/diagnostics';
import { entryPosition } from './durable';
import {
  PAGE_BYTES,
  parseTranscriptRequest,
  projectTranscriptEntry,
  readTranscriptEntry,
  resolveIdentityContext,
  transcriptCursor,
  utf8Bytes,
  type IdentityCache,
  type TranscriptPageRuntime,
} from './shared';

export {
  durableEntriesNewestFirst,
  durableTranscriptLane,
  entryPosition,
  findNewestDurableEntry,
  type DurableEntryScan,
  type TranscriptEntryQuery,
  type TranscriptLane,
} from './durable';
export { readGroupedTranscriptPage } from './grouped';
export { MAX_ITEM_SCAN_RECORDS, MAX_RUN_INLINE_BYTES, readActivityRun, readTranscriptItems } from './items';
export { INTERNAL_CUSTOM_ENTRY_TYPES, referenceEntryImages, referenceMessageImages, transcriptCursor } from './shared';

export async function readTranscriptPage(
  runtime: TranscriptPageRuntime,
  request: TranscriptPageRequest,
  generation: number,
  context: Context,
  maxBytes = PAGE_BYTES,
): Promise<Omit<TranscriptPage, 'revision'>> {
  if (request.entryId !== undefined)
    return readTranscriptEntry(runtime.lane, request.entryId, generation, context, runtime.onPageBytes);
  const { limit, newer, seq, position } = parseTranscriptRequest(runtime, request, generation);
  const rows = await runtime.lane.findEntries(
    {
      order: newer ? 'oldestFirst' : 'newestFirst',
      limit: limit + 1,
      ...(seq === undefined ? {} : { cursor: { seq, ...(position === undefined ? {} : { position }) } }),
    },
    context,
  );
  const history = rows.length ? await runtime.lane.readIdentities(context) : undefined;
  const encode = (entry: Entry): string =>
    transcriptCursor(runtime.sessionId, runtime.laneName, generation, entry.seq, entryPosition(entry));
  const selected: { entry: Entry; value: JsonValue }[] = [];
  let entryBytes = 0;
  const identityCache: IdentityCache = { seq: -1, value: undefined, bytes: 0 };
  let acceptedContext: JsonValue[] = [];
  let acceptedStartCursor: string | null = null;
  let acceptedEndCursor: string | null = null;
  let acceptedOlderCursor: string | null = null;
  let acceptedNewerCursor: string | null = null;
  const pageLimit = Math.min(rows.length, limit);
  for (let index = 0; index < pageLimit; index++) {
    const entry = rows[index]!;
    let projected = projectTranscriptEntry(entry);
    recordTranscriptProjection(projected.bytes);
    selected.push({ entry, value: projected.value });
    const first = newer ? selected[0]!.entry : entry;
    const last = newer ? entry : selected[0]!.entry;
    const identity = resolveIdentityContext(history, first.seq, identityCache);
    const more = rows.length > selected.length;
    const startCursor = encode(first);
    const endCursor = encode(last);
    const olderCursor = newer || more ? startCursor : null;
    const newerCursor = newer ? (more ? endCursor : null) : seq !== undefined ? endCursor : null;
    // Count the exact envelope and context, plus the revision added by main and child readers.
    const overhead =
      utf8Bytes(
        JSON.stringify({
          entries: [],
          context: [],
          startCursor,
          endCursor,
          olderCursor,
          newerCursor,
          generation,
          revision: Number.MAX_SAFE_INTEGER,
        }),
      ) + identity.bytes;
    if (overhead + entryBytes + projected.bytes + selected.length - 1 > maxBytes) {
      if (selected.length > 1) {
        selected.pop();
        break;
      }
      // ponytail: an entry still over budget after its images went by reference uses a placeholder.
      projected = projectTranscriptEntry(entry, true);
      selected[0]!.value = projected.value;
      if (overhead + projected.bytes > maxBytes) {
        throw new Error('Transcript entry identity exceeds the page byte budget');
      }
    }
    entryBytes += projected.bytes;
    acceptedContext = identity.value ? [identity.value] : [];
    acceptedStartCursor = startCursor;
    acceptedEndCursor = endCursor;
    acceptedOlderCursor = olderCursor;
    acceptedNewerCursor = newerCursor;
  }
  const ordered = newer ? selected : selected.toReversed();
  const page: Omit<TranscriptPage, 'revision'> = {
    entries: ordered.map((item) => item.value),
    context: acceptedContext,
    startCursor: acceptedStartCursor,
    endCursor: acceptedEndCursor,
    olderCursor: acceptedOlderCursor,
    newerCursor: acceptedNewerCursor,
    generation,
  };
  runtime.onPageBytes?.(entryBytes);
  return page;
}
