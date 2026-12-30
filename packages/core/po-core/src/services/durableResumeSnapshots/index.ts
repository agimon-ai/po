import type {
  ConversationId,
  Cursor,
  DocumentAddress,
  DocumentCreate,
  JsonObject,
  Storage,
  StorageWrite,
} from '@agimon-ai/po-agent';
import { piEntryRepresentation, projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import type { Context } from '@agimon-ai/po-contract/context';
import { track, type Change, type Draft } from '@agimon-ai/po-contract/delta';

import { contextTokensOf, servedWindowOf } from '../contextUsage';
import { ResumeCustomDoc, ResumeStatisticsDoc } from './docs';
import type { ResumeCounters, ResumeCustom, ResumeSnapshots, ResumeStatistics } from './type';

const STATISTICS_KIND = ResumeStatisticsDoc.definition.kind;
const CUSTOM_KIND = ResumeCustomDoc.definition.kind;
const CHECKPOINT_DELTAS = 100;
type Snapshot = ResumeStatistics | ResumeCustom;
type SnapshotAddress = DocumentAddress & { scope: { kind: 'conversation'; conversationId: ConversationId } };
type Pending = {
  record: DocumentCreate;
  created: boolean;
  deltas: number;
  change: Change<Snapshot>;
};

function counters(value: ResumeStatistics): ResumeCounters {
  const { complete: _complete, changes: _changes, toolCallIds: _ids, ...result } = value;
  return result;
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function privateKind(kind: string): boolean {
  return kind === STATISTICS_KIND || kind === CUSTOM_KIND;
}

function usageTokens(value: unknown, provider?: string): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const usage = value as Record<string, unknown>;
  const measured = (part: unknown): part is number => typeof part === 'number' && Number.isFinite(part) && part >= 0;
  // ACP occupancy is a point-in-time measurement, not additive token spend.
  if (provider !== 'antigravity-bridge' && measured(usage.totalTokens))
    return Math.min(Number.MAX_SAFE_INTEGER, usage.totalTokens);
  const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  return parts.every(measured)
    ? Math.min(
        Number.MAX_SAFE_INTEGER,
        parts.reduce((total, part) => total + part, 0),
      )
    : null;
}
function addTokens(total: number | null, added: number | null): number | null {
  return total === null || added === null ? null : Math.min(Number.MAX_SAFE_INTEGER, total + added);
}
/**
 * Adds private native documents to the same atomic Storage batch as every SDK entry write.
 * Reads bypass Session's tracked-document cache because that cache does not adopt added writes.
 * No opening scan or backfill: pre-projection conversations retain incomplete counters.
 */
export function createResumeSnapshots(backend: Storage): { storage: Storage; snapshots: ResumeSnapshots } {
  const validators = new Map<string, { schemaId: string; accepts: (data: unknown) => boolean; owners: Set<object> }>();
  const address = (conversationId: ConversationId, kind: string, key?: string): SnapshotAddress => ({
    kind,
    scope: { kind: 'conversation', conversationId },
    ...(key === undefined ? {} : { key }),
  });
  const read = async (identity: DocumentAddress, context: Context) => {
    const record = await backend.findDocument(identity, 'current', context);
    if (!record) return;
    const stored = await backend.document(record.id, 'current', context);
    if (!stored || stored.version !== 1) throw new Error('Unsupported resume snapshot document');
    return stored;
  };
  const accepts = (customType: string, data: unknown): boolean => {
    try {
      return validators.get(customType)?.accepts(data) === true;
    } catch {
      // A throwing predicate rejects this value, not the SDK's otherwise valid durable write.
      return false;
    }
  };
  const snapshots: ResumeSnapshots = {
    async statistics(conversationId, context) {
      const stored = await read(address(conversationId, STATISTICS_KIND), context);
      if (!stored) return;
      const value = stored.value as ResumeStatistics;
      return { ...counters(value), complete: value.complete };
    },
    async tokens(conversationId, customTypes, context) {
      if (!Array.isArray(customTypes) || customTypes.some((type) => typeof type !== 'string'))
        throw new TypeError('Token snapshot custom types must be strings');
      const state = await snapshots.statistics(conversationId, context);
      if (!state?.complete) return { available: false };
      let total = state.assistantTokens;
      for (const type of new Set(customTypes))
        total = addTokens(
          total,
          state.customUsageTokens[`custom:${type}`] === undefined ? 0 : state.customUsageTokens[`custom:${type}`]!,
        );
      return total === null ? { available: false } : { available: true, totalTokens: total };
    },
    async custom(conversationId, customType, context) {
      const stored = await read(address(conversationId, CUSTOM_KIND, `custom:${customType}`), context);
      if (!stored) return { available: (await snapshots.statistics(conversationId, context))?.complete === true };
      const value = stored.value as ResumeCustom;
      const validator = validators.get(customType);
      if (!validator || (value.latest && accepts(customType, value.latest.data)))
        return { available: true, ...(value.latest ? { entry: value.latest } : {}) };
      if (!value.acceptedKnown || value.acceptedSchema !== validator.schemaId) return { available: false };
      if (value.accepted && !accepts(customType, value.accepted.data)) return { available: false };
      return { available: true, ...(value.accepted ? { entry: value.accepted } : {}) };
    },
    async customEntries(conversationId, context) {
      const found: JsonObject[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await backend.scanDocuments(
          { scope: { kind: 'conversation', conversationId }, kind: CUSTOM_KIND, at: 'current' },
          100,
          cursor,
          context,
        );
        for (const record of page.items) {
          const stored = await backend.document(record.id, 'current', context);
          if (!stored || stored.version !== 1) throw new Error('Unsupported resume snapshot document');
          const value = stored.value as ResumeCustom;
          if (value.latest) found.push(value.latest);
        }
        cursor = page.next;
      } while (cursor);
      return found.sort((a, b) => Number(a.seq) - Number(b.seq));
    },
    registerValidator(customType, schemaId, predicate) {
      if (
        typeof customType !== 'string' ||
        !customType ||
        typeof schemaId !== 'string' ||
        !schemaId ||
        typeof predicate !== 'function'
      )
        throw new Error('Snapshot validators require a custom type, stable schema id, and predicate');
      let registered = validators.get(customType);
      if (registered?.owners.size && registered.schemaId !== schemaId)
        throw new Error(`Conflicting snapshot schemas for ${customType}`);
      if (!registered || registered.schemaId !== schemaId) {
        registered = { schemaId, accepts: predicate, owners: new Set() };
        validators.set(customType, registered);
      }
      const owner = {};
      registered.owners.add(owner);
      // Keep this pure policy for writes while its feature is inactive. Disposal releases only its registration.
      return () => {
        registered.owners.delete(owner);
      };
    },
  };
  type Carried = { record: DocumentCreate; value: Snapshot; deltas: number };
  // One call stores several batches, each checked against what the batches before it left, so a batch reads the
  // snapshots, conversations and entry predecessors the earlier batches of the same call wrote but did not store yet.
  const augment = async (
    writes: readonly StorageWrite[],
    carried: Map<string, Carried>,
    conversations: Map<ConversationId, Extract<StorageWrite, { type: 'conversation' }>['value']>,
    predecessors: Map<ConversationId, string | null>,
    context: Context,
  ): Promise<StorageWrite[]> => {
    const pending = new Map<string, Pending>();
    const identityKey = (identity: DocumentAddress) =>
      JSON.stringify([identity.kind, identity.scope, identity.key ?? null]);
    const staged = async (identity: SnapshotAddress, initial: () => Snapshot): Promise<Pending> => {
      const key = identityKey(identity);
      const existing = pending.get(key);
      if (existing) return existing;
      const earlier = carried.get(key);
      if (earlier) {
        const value: Pending = {
          record: earlier.record,
          created: false,
          deltas: earlier.deltas,
          change: track(clone(earlier.value)).beginChange(),
        };
        value.change.state.changes = [];
        pending.set(key, value);
        return value;
      }
      const stored = await read(identity, context);
      const record: DocumentCreate = stored?.record ?? {
        ...identity,
        id: await backend.mintId(),
        history: 'rewindable',
        fork: 'asOf',
      };
      const value: Pending = {
        record,
        created: !stored,
        deltas: stored?.deltasSinceBase ?? 0,
        change: track(stored ? (stored.value as Snapshot) : initial()).beginChange(),
      };
      value.change.state.changes = [];
      pending.set(key, value);
      return value;
    };
    const batchConversations = writes.flatMap((write) => (write.type === 'conversation' ? [write.value] : []));
    for (const conversation of batchConversations) conversations.set(conversation.id, conversation);
    const original: StorageWrite[] = [];
    for (const write of writes) {
      if (write.type !== 'document.copy' || !privateKind(write.record.kind)) {
        original.push(write);
        continue;
      }
      // ponytail: reads the stored source, so a copy of a snapshot an earlier batch of this call changed misses that
      // change. Durable forks in their own commit today; read `carried` here if forks start sharing a call.
      const stored = await backend.document(write.source.id, write.source.at, context);
      const scope = write.record.scope;
      const cutoff = scope.kind === 'conversation' ? conversations.get(scope.conversationId)?.parent?.at : undefined;
      if (!stored || stored.version !== 1 || cutoff === undefined) throw new Error('Invalid resume snapshot fork');
      const value = stored.value as Snapshot;
      // Native asOf is commit-relative. Undo only the suffix beyond this exact entry in that commit.
      while (value.changes.length && value.changes.at(-1)!.entryId > cutoff) {
        if (write.record.kind === STATISTICS_KIND) {
          const statistics = value as ResumeStatistics;
          const change = statistics.changes.pop()!;
          Object.assign(statistics, change.before);
          for (const id of change.addedToolCallIds) delete statistics.toolCallIds[id];
        } else Object.assign(value, (value as ResumeCustom).changes.pop()!.before);
      }
      if (write.record.kind === STATISTICS_KIND) (value as ResumeStatistics).servedWindow = null;
      value.changes = [];
      pending.set(identityKey(write.record), {
        record: write.record,
        created: true,
        deltas: 0,
        change: track(value).beginChange(),
      });
    }
    for (const conversation of batchConversations) {
      const statistics = (
        await staged(address(conversation.id, STATISTICS_KIND), () => ResumeStatisticsDoc.definition.initial())
      ).change.state as Draft<ResumeStatistics>;
      if (!conversation.parent) statistics.complete = true;
    }
    const entries = writes
      .flatMap((write) => (write.type === 'entry' ? [write.value] : []))
      .sort((a, b) => Number(a.id) - Number(b.id));
    for (const raw of entries) {
      if (!predecessors.has(raw.conversationId)) {
        const conversation = conversations.get(raw.conversationId);
        const previous = conversation
          ? conversation.parent?.at
          : (await backend.scanEntries({ conversationId: raw.conversationId }, 1, undefined, context)).items[0]?.id;
        predecessors.set(raw.conversationId, previous === undefined ? null : String(previous));
      }
      let entryProjections: ReturnType<typeof projectDurableEntries>;
      let projectionComplete = true;
      try {
        entryProjections = projectDurableEntries([raw], predecessors.get(raw.conversationId)!);
      } catch {
        // Malformed application payloads make measurements unavailable, never fail the owning Session.
        entryProjections = [];
        projectionComplete = false;
      }
      predecessors.set(raw.conversationId, String(raw.id));
      const statistics = (
        await staged(address(raw.conversationId, STATISTICS_KIND), () => ResumeStatisticsDoc.definition.initial())
      ).change.state as Draft<ResumeStatistics>;
      const before = clone({ ...counters(statistics), complete: statistics.complete });
      if (raw.kind === 'pi.reset') statistics.servedWindow = null;
      statistics.complete &&= projectionComplete;
      const addedToolCallIds: string[] = [];
      statistics.firstEntryId ??= Number(raw.id);
      statistics.latestEntryId = Number(raw.id);
      for (const entry of entryProjections) {
        if (!statistics.firstPiEntry) {
          try {
            if (piEntryRepresentation(entry, entry.type === 'compaction' ? entry.firstKeptEntryId : undefined))
              statistics.firstPiEntry = { id: entry.id, seq: entry.seq };
          } catch {
            // Unsupported application payloads cannot poison the durable writer.
            statistics.complete = false;
          }
        }
        if (
          entry.type === 'compaction' ||
          (entry.type === 'message' && raw.kind === 'po.entry' && raw.head === raw.id)
        ) {
          statistics.hasContextBoundary = true;
          // The prior window no longer describes the checkpoint. Wait for a fresh measurement.
          statistics.contextTokens = null;
          statistics.servedWindow = null;
        }
        if (entry.type === 'custom') {
          if (typeof entry.customType !== 'string') {
            statistics.complete = false;
            continue;
          }
          const usage =
            entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data) ? entry.data.usage : undefined;
          const key = `custom:${entry.customType}`;
          const previous = statistics.customUsageTokens[key];
          statistics.customUsageTokens[key] = addTokens(previous === undefined ? 0 : previous, usageTokens(usage));
          const custom = (
            await staged(address(raw.conversationId, CUSTOM_KIND, `custom:${entry.customType}`), () => ({
              ...ResumeCustomDoc.definition.initial(null),
              acceptedKnown: statistics.complete,
              acceptedSchema: validators.get(entry.customType)?.schemaId ?? null,
            }))
          ).change.state as Draft<ResumeCustom>;
          custom.changes.push({
            entryId: Number(raw.id),
            before: clone({
              latest: custom.latest,
              accepted: custom.accepted,
              acceptedKnown: custom.acceptedKnown,
              acceptedSchema: custom.acceptedSchema,
            }),
          });
          const validator = validators.get(entry.customType);
          if (custom.acceptedSchema !== (validator?.schemaId ?? null)) {
            custom.accepted = null;
            custom.acceptedKnown = custom.latest === null && statistics.complete;
            custom.acceptedSchema = validator?.schemaId ?? null;
          }
          if (validator && custom.latest && accepts(entry.customType, custom.latest.data)) {
            custom.accepted = clone(custom.latest);
            custom.acceptedKnown = true;
          }
          custom.latest = clone(entry) as unknown as JsonObject;
          if (validator && accepts(entry.customType, entry.data)) {
            custom.accepted = clone(entry) as unknown as JsonObject;
            custom.acceptedKnown = true;
          } else if (!validator) {
            custom.accepted = null;
            custom.acceptedKnown = false;
          }
        }
        if (entry.type !== 'message') continue;
        const message = entry.message;
        if (!message || typeof message !== 'object' || typeof message.role !== 'string') {
          statistics.complete = false;
          statistics.contextTokens = null;
          statistics.servedWindow = null;
          continue;
        }
        statistics.messageCount++;
        if (message.role === 'user') statistics.userMessages++;
        if (message.role === 'toolResult') statistics.toolResults++;
        if (message.role === 'assistant') {
          statistics.assistantMessages++;
          const usage = message.usage;
          const provider = typeof message.provider === 'string' ? message.provider : undefined;
          statistics.assistantTokens = addTokens(statistics.assistantTokens, usageTokens(usage, provider));
          statistics.contextTokens = contextTokensOf(usage, provider);
          statistics.servedWindow = servedWindowOf(message);
          statistics.windowEntry = Number(raw.id);
          if (!Array.isArray(message.content)) {
            statistics.complete = false;
            continue;
          }
          for (const part of message.content) {
            if (!part || typeof part !== 'object') {
              statistics.complete = false;
              continue;
            }
            if (part.type !== 'toolCall') continue;
            if (typeof part.id !== 'string') {
              statistics.complete = false;
              continue;
            }
            statistics.toolCalls++;
            const id = `id:${part.id}`;
            if (statistics.toolCallIds[id]) continue;
            statistics.toolCallIds[id] = true;
            statistics.distinctToolCalls++;
            addedToolCallIds.push(id);
          }
        }
      }
      statistics.changes.push({ entryId: Number(raw.id), before, addedToolCallIds });
    }
    for (const [key, value] of pending) {
      const prepared = value.change.prepare();
      const base = value.created || value.deltas >= CHECKPOINT_DELTAS;
      if (value.created)
        original.push({
          type: 'document.create',
          record: value.record,
          content: { kind: 'base', version: 1, value: prepared.value },
        });
      else if (prepared.ops.length)
        original.push({
          type: 'document.change',
          id: value.record.id,
          content: base
            ? { kind: 'base', version: 1, value: prepared.value }
            : { kind: 'delta', version: 1, ops: prepared.ops },
        });
      else continue;
      carried.set(key, { record: value.record, value: clone(prepared.value), deltas: base ? 0 : value.deltas + 1 });
    }
    return original;
  };
  const commit: Storage['commit'] = async (batches, receive, context) => {
    const carried = new Map<string, Carried>();
    const conversations = new Map<ConversationId, Extract<StorageWrite, { type: 'conversation' }>['value']>();
    const predecessors = new Map<ConversationId, string | null>();
    const augmented: StorageWrite[][] = [];
    for (const writes of batches) augmented.push(await augment(writes, carried, conversations, predecessors, context));
    return backend.commit(augmented, receive, context);
  };
  // Adapt only the public persistence boundary; bind all other methods to their original backend.
  const storage = new Proxy(backend, {
    get(target, key) {
      if (key === 'commit') return commit;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { storage, snapshots };
}
