// Copy one session store into another and check the copy. A backend pair that supports StorageExport and
// StorageImport copies raw rows exactly; any other target is filled by replaying the source through `Storage.commit`,
// which keeps IDs and renumbers seqs monotonically.

import type {
  ConversationRecord,
  Cursor,
  DocumentCreate,
  DocumentId,
  DocumentRecord,
  EntryRecord,
  JsonObject,
  JsonValue,
  Page,
  Seq,
  Storage,
  StorageWrite,
  SubmissionRecord,
  TaskRecord,
} from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';

import { SessionCopyError } from '../../dataTypes/persistErrors';
import { isStorageExport, isStorageImport } from '../../schemas/storageImport';

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

const PAGE = 256;

/** How a copy was made and how source seqs map to target seqs (identity for `snapshot`). */
export type SessionCopyResult =
  | { readonly mode: 'snapshot' }
  | {
      readonly mode: 'replay';
      /** Source commit seq to the target seq that holds the same writes. */
      readonly seqMap: ReadonlyMap<number, number>;
      readonly batches: number;
    };

export type SessionCopyOptions = {
  readonly context?: Context;
  /** Force replay even when both backends support a snapshot copy. */
  readonly mode?: 'auto' | 'replay';
};

async function scanAll<T>(scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await scan(cursor);
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return items;
}

type SessionRows = {
  readonly conversations: readonly ConversationRecord[];
  readonly tasks: readonly StoredTask[];
  readonly submissions: readonly SubmissionRecord[];
  /** Every entry once, with the seq of the commit that stored it. */
  readonly entries: readonly { readonly entry: EntryRecord; readonly commitSeq: Seq }[];
  /** Documents live at 'current' in every scope. */
  readonly documents: readonly DocumentRecord[];
};

async function readSession(storage: Storage, context: Context): Promise<SessionRows> {
  const conversations = await scanAll((cursor) => storage.scanConversations({}, PAGE, cursor, context));
  const tasks = await scanAll((cursor) => storage.scanTasks({}, PAGE, cursor, context));
  const submissions = await scanAll((cursor) => storage.scanSubmissions({}, PAGE, cursor, context));
  const entryIds = new Set<number>();
  const entries: { entry: EntryRecord; commitSeq: Seq }[] = [];
  for (const conversation of conversations) {
    const page = await scanAll((cursor) =>
      storage.scanEntries({ conversationId: conversation.id, order: 'ascending' }, PAGE, cursor, context),
    );
    for (const entry of page) {
      // Fork ancestry repeats parent entries; keep each owned entry once.
      if (entry.conversationId !== conversation.id || entryIds.has(entry.id)) continue;
      entryIds.add(entry.id);
      const stored = await storage.entry(entry.id, context);
      if (stored !== undefined) entries.push({ entry: stored.entry, commitSeq: stored.commitSeq });
    }
  }
  entries.sort((a, b) => a.entry.id - b.entry.id);
  const scopes: DocumentRecord['scope'][] = [
    { kind: 'session' },
    ...conversations.map((c) => ({ kind: 'conversation' as const, conversationId: c.id })),
    ...tasks.map((t) => ({ kind: 'task' as const, taskId: t.id })),
  ];
  const documents: DocumentRecord[] = [];
  for (const scope of scopes) {
    documents.push(
      ...(await scanAll((cursor) => storage.scanDocuments({ scope, at: 'current' }, PAGE, cursor, context))),
    );
  }
  documents.sort((a, b) => a.id - b.id);
  return { conversations, tasks, submissions, entries, documents };
}

const createOf = (record: DocumentRecord): DocumentCreate => {
  const { createdAt: _createdAt, retiredAt: _retiredAt, ...create } = record;
  return create as DocumentCreate;
};

/**
 * Copy `source` into the empty `target`. With StorageExport on the source and StorageImport on the target, the rows,
 * IDs, seqs and counters are copied exactly in one target transaction. Otherwise the source is replayed through
 * `target.commit`: first one batch of the current conversations, tasks and submissions, then one batch per source
 * commit seq that stored entries or created a live document, then one batch of document values changed after their
 * creation. IDs are kept; seqs are renumbered monotonically and returned. Replay carries live documents only, each
 * as its creation base plus one base of its current value; retired incarnations and intermediate revisions are not
 * reproduced.
 */
export async function copySessionStorage(
  source: Storage,
  target: Storage,
  options: SessionCopyOptions = {},
): Promise<SessionCopyResult> {
  const context = options.context ?? BACKGROUND_CONTEXT;
  if (options.mode !== 'replay' && isStorageExport(source) && isStorageImport(target)) {
    await target.importSnapshot(await source.exportSnapshot());
    return { mode: 'snapshot' };
  }
  const rows = await readSession(source, context);
  const groups = new Map<number, StorageWrite[]>();
  const group = (seq: number) => {
    let writes = groups.get(seq);
    if (writes === undefined) groups.set(seq, (writes = []));
    return writes;
  };
  for (const { entry, commitSeq } of rows.entries) group(commitSeq).push({ type: 'entry', value: entry });
  const changed: StorageWrite[] = [];
  for (const record of rows.documents) {
    const current = await source.document(record.id, 'current', context);
    if (current === undefined) continue;
    // A conversation document that keeps history can be read at its creation seq; others keep only their current value.
    const keepsHistory = record.scope.kind === 'conversation' && record.history !== 'latest';
    const created = keepsHistory ? await source.document(record.id, record.createdAt, context) : undefined;
    const initial = created ?? current;
    group(record.createdAt).push({
      type: 'document.create',
      record: createOf(record),
      content: { kind: 'base', version: initial.version, value: initial.value as JsonObject },
    });
    if (created !== undefined && JSON.stringify(created.value) !== JSON.stringify(current.value)) {
      changed.push({
        type: 'document.change',
        id: record.id as DocumentId,
        content: { kind: 'base', version: current.version, value: current.value as JsonObject },
      });
    }
  }
  const head: StorageWrite[] = [
    ...rows.conversations.map((value) => ({ type: 'conversation' as const, value })),
    ...rows.tasks.map((value) => ({ type: 'task' as const, value })),
    ...rows.submissions.map((value) => ({ type: 'submission' as const, value })),
  ];
  const ordered = [...groups.keys()].sort((a, b) => a - b);
  const batches: { readonly sourceSeq: number | undefined; readonly writes: readonly StorageWrite[] }[] = [];
  if (head.length > 0) batches.push({ sourceSeq: undefined, writes: head });
  for (const seq of ordered) batches.push({ sourceSeq: seq, writes: groups.get(seq)! });
  if (changed.length > 0) batches.push({ sourceSeq: undefined, writes: changed });
  const seqMap = new Map<number, number>();
  if (batches.length === 0) return { mode: 'replay', seqMap, batches: 0 };
  const result = await target.commit(
    batches.map((batch) => batch.writes),
    (index, seq) => {
      const sourceSeq = batches[index]!.sourceSeq;
      if (sourceSeq !== undefined) seqMap.set(sourceSeq, seq);
    },
    context,
  );
  if (result.kind === 'refused') {
    throw new SessionCopyError({
      message: `The target refused replay batch ${result.stored} of ${batches.length}`,
      cause: result.refused,
    });
  }
  return { mode: 'replay', seqMap, batches: batches.length };
}

/** One difference between a source and its copy. */
export type SessionCopyDifference = {
  readonly table: 'conversation' | 'entry' | 'task' | 'submission' | 'document';
  readonly id: number;
  readonly problem: 'missing' | 'unexpected' | 'mismatch';
  readonly detail?: string;
};

export type SessionCopyReport = {
  readonly equal: boolean;
  readonly differences: readonly SessionCopyDifference[];
};

export type SessionVerifyOptions = {
  readonly context?: Context;
  /** Source to target seq mapping from a replay copy; absent: seqs must match exactly. */
  readonly seqMap?: ReadonlyMap<number, number>;
};

/** JSON text with sorted object keys, so equal records compare equal whatever their key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );

/**
 * Scan conversations, entries (with commit seqs), tasks, submissions and live documents (records and current values)
 * in both stores and report every difference. A replay copy passes its `seqMap` so renumbered seqs compare equal.
 */
export async function verifySessionCopy(
  source: Storage,
  target: Storage,
  options: SessionVerifyOptions = {},
): Promise<SessionCopyReport> {
  const context = options.context ?? BACKGROUND_CONTEXT;
  const mapSeq = (seq: number | undefined) =>
    seq === undefined || options.seqMap === undefined ? seq : (options.seqMap.get(seq) ?? -seq);
  const [from, to] = await Promise.all([readSession(source, context), readSession(target, context)]);
  const differences: SessionCopyDifference[] = [];
  const compare = <T extends { readonly id: number }>(
    table: SessionCopyDifference['table'],
    expected: readonly T[],
    actual: readonly T[],
    project: (item: T) => unknown,
  ) => {
    const byId = new Map(actual.map((item) => [item.id, item]));
    for (const item of expected) {
      const other = byId.get(item.id);
      byId.delete(item.id);
      if (other === undefined) differences.push({ table, id: item.id, problem: 'missing' });
      else if (canonical(project(item)) !== canonical(project(other)))
        differences.push({ table, id: item.id, problem: 'mismatch' });
    }
    for (const id of byId.keys()) differences.push({ table, id, problem: 'unexpected' });
  };
  compare('conversation', from.conversations, to.conversations, (item) => item);
  compare('task', from.tasks, to.tasks, (item) => item);
  compare('submission', from.submissions, to.submissions, (item) => item);
  const entryRows = (rows: SessionRows, mapped: boolean) =>
    rows.entries.map(({ entry, commitSeq }) => ({
      id: entry.id as number,
      entry,
      commitSeq: mapped ? mapSeq(commitSeq) : commitSeq,
    }));
  compare('entry', entryRows(from, true), entryRows(to, false), ({ entry, commitSeq }) => ({ entry, commitSeq }));
  const documentRows = async (storage: Storage, rows: SessionRows, mapped: boolean) =>
    Promise.all(
      rows.documents.map(async (record) => {
        const stored = await storage.document(record.id, 'current', context);
        return {
          id: record.id as number,
          record: mapped
            ? { ...record, createdAt: mapSeq(record.createdAt), retiredAt: mapSeq(record.retiredAt) }
            : record,
          version: stored?.version,
          value: stored?.value,
        };
      }),
    );
  compare(
    'document',
    await documentRows(source, from, true),
    await documentRows(target, to, false),
    ({ record, version, value }) => ({ record, version, value }),
  );
  return { equal: differences.length === 0, differences };
}
