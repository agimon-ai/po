import {
  type ConversationId,
  type DocumentAddress,
  type DocumentCreate,
  type EntryMetadataFilter,
  type JsonObject,
  matchesEntryMetadata,
  type Storage,
  type StorageWrite,
} from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { track } from '@agimon-ai/po-contract/delta';

import { EntryMetadataIndexDoc } from './docs';
import type { MetadataIndexReader, MetadataIndexStoredItem, MetadataIndexValue } from './type';

const INDEX_KIND = EntryMetadataIndexDoc.definition.kind;
/** A fresh base after this many deltas keeps at most 1 + 16 revision rows under history 'latest'. */
export const CHECKPOINT_DELTAS = 16;
/** Half of Durable Object SQLite's 2,000,000-byte statement limit. */
export const MAX_INDEX_BYTES = 1_000_000;
export const MAX_INDEX_ITEMS = 4096;
/** Eviction trims to 75% of both caps so a full index does not rewrite its base on every write. */
const EVICT_BYTES = Math.floor(MAX_INDEX_BYTES * 0.75);
const EVICT_ITEMS = Math.floor(MAX_INDEX_ITEMS * 0.75);
/** Serialized bytes of \`{"items":[],"truncated":false}\`. */
const ENVELOPE_BYTES = 32;

const encoder = new TextEncoder();
const itemBytes = (item: MetadataIndexStoredItem): number => encoder.encode(JSON.stringify(item)).byteLength + 1;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const base = (value: MetadataIndexValue) =>
  ({ kind: 'base', version: 1, value: value as unknown as JsonObject }) as const;

type Conversation = Extract<StorageWrite, { type: 'conversation' }>['value'];
/** Committed state of one conversation's index; \`record\` is absent until the first tagged write. */
type Warm = {
  readonly record: DocumentCreate | undefined;
  readonly value: MetadataIndexValue;
  readonly deltas: number;
  readonly bytes: number;
  readonly ids: ReadonlySet<number>;
};

function warmOf(record: DocumentCreate | undefined, value: MetadataIndexValue, deltas: number): Warm {
  return {
    record,
    value,
    deltas,
    bytes: ENVELOPE_BYTES + value.items.reduce((total, item) => total + itemBytes(item), 0),
    ids: new Set(value.items.map((item) => item.id)),
  };
}

/** Evict the oldest items down to 75% of both caps when either cap is exceeded. Returns whether it evicted. */
function evict(value: MetadataIndexValue, bytes: { total: number }): boolean {
  if (bytes.total <= MAX_INDEX_BYTES && value.items.length <= MAX_INDEX_ITEMS) return false;
  let drop = 0;
  while (drop < value.items.length && (bytes.total > EVICT_BYTES || value.items.length - drop > EVICT_ITEMS)) {
    bytes.total -= itemBytes(value.items[drop]!);
    drop++;
  }
  value.items.splice(0, drop);
  value.truncated = true;
  return true;
}

/**
 * Write-maintained index of the entries that carry metadata, one private document per conversation, updated in the same
 * atomic Storage batch as the entry writes. Untagged writes add nothing. Reads use the warm cache (no rows) or one cold
 * document read (at most 1 address row, 1 record row, 1 base and 16 deltas); entry rows are never scanned.
 * No opening backfill: entries written before metadata existed carry none, so an absent document means none.
 */
export function createMetadataIndex(backend: Storage): { storage: Storage; metadataIndex: MetadataIndexReader } {
  const warm = new Map<ConversationId, Warm>();
  const address = (conversationId: ConversationId): DocumentAddress => ({
    kind: INDEX_KIND,
    scope: { kind: 'conversation', conversationId },
  });
  const load = async (conversationId: ConversationId, context: Context): Promise<Warm> => {
    const cached = warm.get(conversationId);
    if (cached) return cached;
    const record = await backend.findDocument(address(conversationId), 'current', context);
    let loaded: Warm;
    if (!record) loaded = warmOf(undefined, { items: [], truncated: false }, 0);
    else {
      const stored = await backend.document(record.id, 'current', context);
      if (!stored || stored.version !== 1) throw new Error('Unsupported entry metadata index document');
      loaded = warmOf(stored.record, clone(stored.value as unknown as MetadataIndexValue), stored.deltasSinceBase ?? 0);
    }
    // A commit that confirmed while this read was in flight already holds the newer state.
    const raced = warm.get(conversationId);
    if (raced) return raced;
    warm.set(conversationId, loaded);
    return loaded;
  };

  const metadataIndex: MetadataIndexReader = {
    async read(conversationId, context, filter?: EntryMetadataFilter) {
      const state = await load(conversationId, context);
      const items = state.value.items.filter((item) => filter === undefined || matchesEntryMetadata(item, filter));
      return {
        items: items.map((item) => ({
          id: String(item.id),
          seq: item.id,
          kind: item.kind,
          metadata: clone(item.metadata),
        })),
        truncated: state.value.truncated,
      };
    },
    hasCachedEntry(conversationId, entryId) {
      return warm.get(conversationId)?.ids.has(entryId) === true;
    },
  };

  // Batches of one call are checked against what the batches before them left, so a batch reads the index values and
  // conversations the earlier batches of the same call wrote but did not store yet.
  const augment = async (
    writes: readonly StorageWrite[],
    carried: Map<ConversationId, Warm>,
    conversations: Map<ConversationId, Conversation>,
    context: Context,
  ): Promise<{ writes: StorageWrite[]; staged: Map<ConversationId, Warm> }> => {
    for (const write of writes) if (write.type === 'conversation') conversations.set(write.value.id, write.value);
    const staged = new Map<ConversationId, Warm>();
    const current = async (conversationId: ConversationId): Promise<Warm> =>
      staged.get(conversationId) ?? carried.get(conversationId) ?? (await load(conversationId, context));
    const output: StorageWrite[] = [];
    for (const write of writes) {
      if (write.type !== 'document.copy' || write.record.kind !== INDEX_KIND) {
        output.push(write);
        continue;
      }
      const scope = write.record.scope;
      if (scope.kind !== 'conversation') throw new Error('Invalid entry metadata index fork');
      const child =
        conversations.get(scope.conversationId) ?? (await backend.conversation(scope.conversationId, context));
      const parent = child?.parent;
      if (!parent) throw new Error('Invalid entry metadata index fork');
      // The parent's current value; prefer state this call or the cache holds over the stored copy.
      const source = (await current(parent.conversationId)).value;
      const value: MetadataIndexValue = {
        items: clone(source.items.filter((item) => item.id <= Number(parent.at))),
        truncated: source.truncated,
      };
      output.push({ type: 'document.create', record: write.record, content: base(value) });
      staged.set(scope.conversationId, warmOf(write.record, value, 0));
    }
    const tagged = writes
      .flatMap((write) => (write.type === 'entry' && write.value.metadata !== undefined ? [write.value] : []))
      .sort((a, b) => Number(a.id) - Number(b.id));
    const added = new Map<ConversationId, MetadataIndexStoredItem[]>();
    for (const raw of tagged) {
      const list = added.get(raw.conversationId) ?? [];
      list.push({ id: Number(raw.id), kind: raw.kind, metadata: clone(raw.metadata!) });
      added.set(raw.conversationId, list);
    }
    for (const [conversationId, items] of added) {
      const before = await current(conversationId);
      const change = track(clone(before.value) as unknown as JsonObject).beginChange();
      const bytes = { total: before.bytes };
      const value = change.state as unknown as MetadataIndexValue;
      for (const item of items) {
        value.items.push(item);
        bytes.total += itemBytes(item);
      }
      const evicted = evict(value, bytes);
      if (!before.record) {
        const record: DocumentCreate = {
          kind: INDEX_KIND,
          scope: { kind: 'conversation', conversationId },
          id: await backend.mintId(),
          history: 'latest',
          fork: 'current',
        };
        const prepared = change.prepare();
        const stored = clone(prepared.value as unknown as MetadataIndexValue);
        output.push({ type: 'document.create', record, content: base(stored) });
        staged.set(conversationId, warmOf(record, stored, 0));
        continue;
      }
      const prepared = change.prepare();
      const stored = clone(prepared.value as unknown as MetadataIndexValue);
      const rebase = evicted || before.deltas + 1 > CHECKPOINT_DELTAS;
      output.push({
        type: 'document.change',
        id: before.record.id,
        content: rebase ? base(stored) : { kind: 'delta', version: 1, ops: prepared.ops },
      });
      staged.set(conversationId, warmOf(before.record, stored, rebase ? 0 : before.deltas + 1));
    }
    return { writes: output, staged };
  };

  // Serialize commits so each batch derives from the state the previous commit confirmed.
  let line: Promise<unknown> = Promise.resolve();
  const commit: Storage['commit'] = (batches, receive, context) => {
    const run = async () => {
      const carried = new Map<ConversationId, Warm>();
      const conversations = new Map<ConversationId, Conversation>();
      const augmented: StorageWrite[][] = [];
      const stagedByBatch: Map<ConversationId, Warm>[] = [];
      try {
        for (const writes of batches) {
          const result = await augment(writes, carried, conversations, context);
          augmented.push(result.writes);
          stagedByBatch.push(result.staged);
          for (const [key, value] of result.staged) carried.set(key, value);
        }
      } catch (error) {
        // Nothing was written; a later read reloads the stored index instead of trusting a partial cache.
        warm.clear();
        throw error;
      }
      return backend.commit(
        augmented,
        (index, seq) => {
          // The batch is durable: adopt its index state before anyone observes it.
          for (const [key, value] of stagedByBatch[index] ?? []) warm.set(key, value);
          receive(index, seq);
        },
        context,
      );
    };
    const result = line.then(run, run);
    line = result.catch(() => undefined);
    return result;
  };
  const storage = new Proxy(backend, {
    get(target, key) {
      if (key === 'commit') return commit;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { storage, metadataIndex };
}
