import { type EntryMetadata, normalizeEntryMetadata } from '@agimon-ai/po-agent';

import type { PoHeadlessHistoryReads, PoEntryWriteOptions } from '../../../schemas/headlessHistory';
import { assertPackageEntryType } from '../../../services/contextProjection';
import type {
  AgentMessage,
  CheckpointMessageOptions,
  DirectHarnessRuntime,
} from '../../../types/server/directHarnessRuntime';
import { type AnyRecord, boundedJsonCopy } from './headlessSessionHostSupport';

/** Metadata travels beside a message, never inside it, so the model never sees it. Validated before any write. */
export function entryWriteOptions(
  metadata: unknown,
  peerQueued?: boolean,
): { metadata?: EntryMetadata; peerQueued?: boolean } | undefined {
  if (metadata === undefined && !peerQueued) return undefined;
  return {
    ...(metadata === undefined ? {} : { metadata: normalizeEntryMetadata(metadata) }),
    ...(peerQueued ? { peerQueued: true } : {}),
  };
}

/** Checkpoint options with a detached retained tail and validated metadata from the options or the message. */
export function checkpointMessageOptions(
  options?: {
    resetContext?: { compactionTokensBefore?: number; retainedMessages: readonly Record<string, unknown>[] };
    metadata?: EntryMetadata;
  },
  message?: { metadata?: EntryMetadata },
): CheckpointMessageOptions | undefined {
  const metadata = normalizeEntryMetadata(options?.metadata ?? message?.metadata);
  if (!options?.resetContext && metadata === undefined) return undefined;
  return {
    ...(options?.resetContext
      ? {
          resetContext: {
            compactionTokensBefore: options.resetContext.compactionTokensBefore,
            retainedMessages: boundedJsonCopy(options.resetContext.retainedMessages) as unknown as AgentMessage[],
          },
        }
      : {}),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/**
 * Internal-message arguments in their historical shape: always value, mode and request ID; the guard and the entry
 * options only when present.
 */
export function internalArgs(
  args: Parameters<DirectHarnessRuntime['submitInternalMessage']>,
): Parameters<DirectHarnessRuntime['submitInternalMessage']> {
  const [value, mode, id, guard, input] = args;
  if (input !== undefined) return [value, mode, id, guard, input];
  return guard === undefined ? [value, mode, id] : [value, mode, id, guard];
}

/** Append an informational message, passing metadata only when present so existing call shapes are unchanged. */
export function appendInformational(
  runtime: DirectHarnessRuntime,
  message: AgentMessage,
  metadata: unknown,
  requestId?: string,
): Promise<string> {
  const write = entryWriteOptions(metadata);
  if (write) return runtime.appendMessage(message, requestId, write);
  return requestId === undefined ? runtime.appendMessage(message) : runtime.appendMessage(message, requestId);
}

/** Package custom-entry writes, with validated metadata stored on the entry. */
export function customEntryWrites(runtime: DirectHarnessRuntime, disposed: () => boolean) {
  return {
    async appendCustomEntryOnce(
      type: string,
      data: unknown,
      requestId: string,
      conversationId?: string,
      options?: PoEntryWriteOptions,
    ): Promise<string> {
      if (disposed()) throw new Error('The session is closed.');
      assertPackageEntryType(type);
      const write = entryWriteOptions(options?.metadata);
      return write === undefined
        ? runtime.appendCustomEntryOnce(type, data, requestId, conversationId)
        : runtime.appendCustomEntryOnce(type, data, requestId, conversationId, write);
    },
    async appendCustomEntry(type: string, data: unknown, options?: PoEntryWriteOptions): Promise<void> {
      assertPackageEntryType(type);
      const write = entryWriteOptions(options?.metadata);
      await (write === undefined
        ? runtime.appendCustomEntry(type, data)
        : runtime.appendCustomEntry(type, data, write));
    },
  };
}

/** Detached history reads for packages: every result is copied so callers cannot reach runtime state. */
export function historyReads(runtime: DirectHarnessRuntime): Required<PoHeadlessHistoryReads> {
  return {
    readMetadataIndex: async (filter) => structuredClone(await runtime.readMetadataIndex(filter)),
    readEntriesById: async (entryIds) => boundedJsonCopy(await runtime.readEntriesById(entryIds)) as AnyRecord[],
    readBranchEdits: async () => boundedJsonCopy(await runtime.readBranchEdits()) as AnyRecord[],
    findLatestCompactionBoundary: (atOrBeforeEntryId) => runtime.findLatestCompactionBoundary(atOrBeforeEntryId),
    scanHistory: async (query) => {
      const page = await runtime.scanHistory(query);
      return { ...page, entries: boundedJsonCopy(page.entries) as AnyRecord[] };
    },
  };
}
