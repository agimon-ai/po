import type { JsonValue } from '@agimon-ai/po-agent';
import { NewerSchemaError, StorageRequestError, UnsupportedSchemaError } from '@agimon-ai/po-agent';
import type {
  CommitResult,
  ConversationId,
  ConversationQuery,
  ConversationRecord,
  Cursor,
  DocumentAddress,
  DocumentContent,
  DocumentId,
  DocumentPoint,
  DocumentQuery,
  DocumentRecord,
  EntryId,
  EntryPage,
  EntryQuery,
  EntryRecord,
  Id,
  JsonObject,
  Page,
  ScanOrder,
  Seq,
  Storage,
  StorageWrite,
  StoredDocument,
  SubmissionId,
  SubmissionQuery,
  PromptReceipt,
  PromptReceiptKey,
  SubmissionRecord,
  TaskId,
  TaskQuery,
  TaskRecord,
} from '@agimon-ai/po-agent';
import { idFromNumber, nextCursor, type ScanStart, scanStart, seqFromNumber } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { apply, type Op } from '@agimon-ai/po-contract/delta';
import { BOUND_LIMIT, type SqliteDatabase, type SqliteExecutor, type SqliteValue } from '@agimon-ai/po-contract/sqlite';
import { Cause, Deferred, Effect, Exit, Option } from 'effect';

import { BatchCopyFailure } from '../../dataTypes/persistErrors';
import type { StorageExport, StorageImport, StorageSnapshot } from '../../schemas/storageImport';
import { type AttentionReader, type CollaborationStores, createCollaborationStores } from '../collaborationStores';
import { CommitState, claimOf, type DocumentAction, PendingWrites, sqliteCommitStore } from './commit';
import { applySqliteMigrationsForSchema, CURRENT_SQLITE_SCHEMA_VERSION } from './migrations';
import { addressParts, isCurrentOnly, parseJson, RECEIPT_SELECT, scopeColumns } from './rows';
import { createSqliteSchema, type SqliteSchema } from './schema';
import { exportSqliteSnapshot, importSqliteSnapshot } from './snapshot';
import { readRows } from './statements';

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type JsonRow = { readonly record: string };
type EntryJsonRow = { readonly record: string; readonly commit_seq: number };
type ProjectedRow = { readonly record: string; readonly data_stripped: number };

// Strip display-only payloads before crossing the SQLite driver boundary.
const STRIP_DATA = `json_type(record, '$.model') IS NULL AND json_type(record, '$.data') IS NOT NULL`;
const CONTEXT_COLUMNS = `CASE WHEN ${STRIP_DATA} THEN json_remove(record, '$.data') ELSE record END AS record,
  CASE WHEN ${STRIP_DATA} THEN 1 ELSE 0 END AS data_stripped`;
// The common one-message tool result has no effect on section or tool order.
// Keep cursor identity, head markers and edits. Keep mixed records intact so SQL
// never has to reconstruct a declaration, reorder messages or rewrite JSON text.
const ORDER_COLUMNS = `CASE WHEN head IS NULL AND json_type(record, '$.edits') IS NULL
  AND coalesce(json_array_length(record, '$.model'), 0) <= 1
  AND json_extract(record, '$.model[0].role') IS NOT 'system'
  THEN json_object('id', id, 'conversationId', conversation_id, 'kind', json_extract(record, '$.kind'))
  ELSE record END AS record, 0 AS data_stripped`;
const entryProjection = (query: EntryQuery) => {
  if (query.projection === 'context' && query.systemOrderOnly) return ORDER_COLUMNS;
  return query.projection === 'context' ? CONTEXT_COLUMNS : 'record, 0 AS data_stripped';
};
const projectedRecord = (rows: readonly ProjectedRow[], stripped: EntryId[]): EntryRecord[] =>
  rows.map((row) => {
    const entry = parseJson<EntryRecord>(row.record);
    if (row.data_stripped === 1) stripped.push(entry.id);
    return entry;
  });
const withStripped = (result: Page<EntryRecord, Cursor>, stripped: readonly EntryId[]): EntryPage => {
  if (stripped.length === 0) return result;
  const returned = new Set(result.items.map((entry) => entry.id));
  return { ...result, strippedEntryIds: stripped.filter((id) => returned.has(id)) };
};
type RevisionRow = {
  readonly seq: number;
  readonly kind: DocumentContent['kind'];
  readonly version: number;
  readonly content: string;
};
type MetadataRow = { readonly next_id: string; readonly next_seq: number };

export type SqliteStorageOptions = {
  /**
   * Prefix for every table and index in the durable schema. It must be a SQLite identifier and must not use
   * SQLite's reserved `sqlite_` prefix. Existing data is not migrated when this changes.
   */
  readonly prefix?: string;
  /** Open without DDL or writes: refuses a database that still needs migrating. */
  readonly readOnly?: boolean;
};

const cursorId = <I extends Id<string>>(cursor: Cursor | undefined): I | undefined => {
  const after = cursor?.after;
  if (after === undefined) return undefined;
  if (typeof after !== 'number' || !Number.isSafeInteger(after))
    throw new StorageRequestError({ message: 'Invalid storage cursor' });
  return idFromNumber<I>(after);
};

const page = <T extends { readonly id: Id<string> }>(
  values: readonly T[],
  limit: number,
  order: ScanOrder = 'ascending',
): Page<T, Cursor> => {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items };
  return { items, next: nextCursor(items.at(-1)!.id, order) };
};

/** The ID condition, its parameter, and the `ORDER BY` direction of a table scan. */
const scanSql = (start: ScanStart): { readonly clause: string; readonly param: number; readonly direction: string } =>
  start.order === 'ascending'
    ? { clause: 'id > ?', param: start.after ?? -1, direction: 'ASC' }
    : { clause: 'id < ?', param: start.after ?? Number.MAX_SAFE_INTEGER, direction: 'DESC' };

const isAliveAt = (record: DocumentRecord, at: DocumentPoint): boolean => {
  if (at === 'current') return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
};

/** Portable SQLite implementation of the Pico storage contract. */
export class SqliteStorage implements Storage, StorageExport, StorageImport {
  private readonly db: SqliteDatabase;
  private readonly schema: SqliteSchema;
  private nextId: number;
  private closed = false;
  private closing: Promise<void> | undefined;
  private admittedReads = 0;
  private readonly readsDrained = Deferred.makeUnsafe<void>();

  attentionReader(sessionId: string): AttentionReader | undefined {
    if (!this.options.readOnly || !this.hasCollaboration) return undefined;
    const { epochs, attention } = createCollaborationStores(this.db, sessionId, this.options.prefix, () =>
      this.assertOpen(),
    );
    return { current: epochs.current, list: attention.list };
  }

  collaborationStores(sessionId: string): CollaborationStores | undefined {
    if (this.options.readOnly) return undefined;
    return createCollaborationStores(this.db, sessionId, this.options.prefix, () => this.assertOpen());
  }

  private constructor(
    db: SqliteDatabase,
    schema: SqliteSchema,
    nextId: number,
    private readonly hasPromptReceipts: boolean,
    private readonly hasCollaboration: boolean,
    private readonly options: SqliteStorageOptions,
  ) {
    this.db = db;
    this.schema = schema;
    this.nextId = nextId;
  }

  /** Initialize storage over an owned SQLite database facade. */
  static async open(db: SqliteDatabase, options: SqliteStorageOptions = {}): Promise<SqliteStorage> {
    try {
      const schema = createSqliteSchema(options.prefix);
      let hasPromptReceipts = true;
      let hasCollaboration = true;
      let newerReadable = false;
      // v3 is the oldest supported transcript format. v4 only adds isolated collaboration tables.
      const stored = await db.get<{ readonly name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        schema.tables.durableSchema,
      );
      if (stored !== undefined) {
        const row = await db.get<{ readonly version: number }>(
          `SELECT version FROM ${schema.tables.durableSchema} WHERE singleton = 1`,
        );
        const version = row?.version ?? 0;
        if (version < 3) {
          throw new UnsupportedSchemaError({
            message: `SQLite schema version ${version} is older than the supported v3 transcript format`,
            version,
          });
        }
        if (version > CURRENT_SQLITE_SCHEMA_VERSION) {
          // A newer Po may have added only migrations this code can still read (min_reader); otherwise refuse.
          const readable = await applySqliteMigrationsForSchema(db, schema, undefined, {
            readOnly: true,
            allowMinReader: true,
          }).catch((error: unknown) => {
            if (error instanceof NewerSchemaError)
              throw new NewerSchemaError({
                message: 'This session was written by a newer Po. Update Po to open it.',
                version,
                ...(error.minReader === undefined ? {} : { minReader: error.minReader }),
              });
            throw error;
          });
          newerReadable = readable.newerReadable;
        }
      }
      if (!newerReadable) {
        const report = await applySqliteMigrationsForSchema(db, schema, undefined, {
          readOnly: options.readOnly === true,
        });
        hasPromptReceipts = options.readOnly !== true || report.from >= 5;
        hasCollaboration = options.readOnly !== true || report.from >= 4;
        const historyOnly = report.from >= 3 && report.applied.every((version) => version === 4 || version === 5);
        if (options.readOnly === true && report.applied.length > 0 && !historyOnly)
          throw new UnsupportedSchemaError({
            message: 'A read-only open cannot create or migrate this session.',
            version: report.from,
          });
      }
      const metadata = await db.get<MetadataRow>(
        `SELECT next_id, next_seq FROM ${schema.tables.durableMetadata} WHERE singleton = 1`,
      );
      if (metadata === undefined) throw new Error('Durable SQLite metadata is missing');
      return new SqliteStorage(db, schema, Number(metadata.next_id), hasPromptReceipts, hasCollaboration, {
        ...options,
      });
    } catch (error) {
      try {
        await db.close();
      } catch (closeError) {
        throw new Error('SQLite storage initialization failed and closing the database also failed', {
          cause: new AggregateError([error, closeError]),
        });
      }
      return Promise.reject(error);
    }
  }

  /**
   * Commit `batches` in one SQL transaction, each with its own seq. Each batch is checked before it writes anything,
   * against the state the earlier ones left, and the first one refused ends the batch: the transaction commits the ones
   * before it. No savepoints, which Durable Objects do not allow: the checks run before the writes instead. The checks
   * read the stored state of all batches up front and run in memory, and the accepted batches are written per table in
   * multi-row statements (`commit.ts`), so a call costs a few statements whatever its number of batches. A batch with a
   * copy reads the copy's source from the database: the batches before it are written first, so a call of many fork
   * batches costs a few statements per fork.
   */
  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.assertOpen();
    const seqs: Seq[] = [];
    let refused: { readonly error: unknown } | undefined;
    let candidateNextId = this.nextId;
    await this.db.transaction(async (transaction) => {
      const metadata = await this.readMetadata(transaction);
      let next = metadata.next_seq;
      // A rejected transaction rolls back even the prefix already flushed for a copy.
      const store = sqliteCommitStore(transaction, this.schema.tables);
      const state = await CommitState.read(store, batches);
      const pending = new PendingWrites();
      for (const writes of batches) {
        const checked = await this.checkBatch(transaction, state, pending, writes);
        if (checked.kind === 'refused') {
          refused = { error: checked.refused };
          break;
        }
        const seq = seqFromNumber(next++);
        state.apply(writes, checked.actions, seq);
        pending.add(writes, checked.actions, seq, state);
        seqs.push(seq);
        candidateNextId = Math.max(candidateNextId, this.candidateNextId(writes));
      }
      await pending.flush(store);
      if (seqs.length > 0) {
        await this.writeMetadata(transaction, Math.max(Number(metadata.next_id), candidateNextId), next);
      }
    });
    this.nextId = Math.max(this.nextId, candidateNextId);
    // `COMMIT` returned: the stored batches are durable.
    for (const [index, seq] of seqs.entries()) receive(index, seq);
    return refused === undefined
      ? { kind: 'stored', stored: seqs.length }
      : { kind: 'refused', stored: seqs.length, refused: refused.error };
  }

  private async readMetadata(executor: SqliteExecutor): Promise<MetadataRow> {
    const metadata = await executor.get<MetadataRow>(
      `SELECT next_id, next_seq FROM ${this.schema.tables.durableMetadata} WHERE singleton = 1`,
    );
    if (metadata === undefined) throw new Error('Durable SQLite metadata is missing');
    return metadata;
  }

  private async writeMetadata(executor: SqliteExecutor, nextId: number, nextSeq: number): Promise<void> {
    await executor.run(
      `UPDATE ${this.schema.tables.durableMetadata} SET next_id = ?, next_seq = ? WHERE singleton = 1`,
      String(nextId),
      nextSeq,
    );
  }

  /**
   * Durable's own checks of one batch, against what the batches before it left: its document actions, or its refusal.
   * Only explicit checks refuse; unexpected failures reject and roll back the transaction. A copy reads its source
   * from the database, so the batches before it are written first.
   */
  private async checkBatch(
    transaction: SqliteExecutor,
    state: CommitState,
    pending: PendingWrites,
    writes: readonly StorageWrite[],
  ): Promise<
    | { readonly kind: 'checked'; readonly actions: Map<DocumentId, DocumentAction> }
    | { readonly kind: 'refused'; readonly refused: unknown }
  > {
    const actions = Effect.runSyncExit(state.check(writes));
    if (Exit.isFailure(actions)) {
      const failure = Cause.findErrorOption(actions.cause);
      if (Option.isSome(failure) && !Cause.hasDies(actions.cause) && !Cause.hasInterrupts(actions.cause)) {
        return { kind: 'refused', refused: failure.value.cause };
      }
      return Promise.reject(Cause.squash(actions.cause));
    }
    const checked = actions.value;
    if (![...checked.values()].some((action) => action.copy !== undefined))
      return { kind: 'checked', actions: checked };
    await pending.flush(sqliteCommitStore(transaction, this.schema.tables));
    const copies = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () => this.resolveCopies(transaction, checked),
        catch: (cause) => new BatchCopyFailure({ cause }),
      }),
    );
    if (Exit.isFailure(copies)) {
      const failure = Cause.squash(copies.cause);
      return Promise.reject(failure instanceof BatchCopyFailure ? failure.cause : failure);
    }
    return copies.value === undefined
      ? { kind: 'checked', actions: checked }
      : { kind: 'refused', refused: copies.value };
  }

  /** Stream every stored row and the exact counters. Rejects at the end of the stream if a commit landed meanwhile. */
  exportSnapshot(): Promise<StorageSnapshot> {
    this.assertOpen();
    return exportSqliteSnapshot(this.db, this.schema, this.hasPromptReceipts);
  }

  /** Load a full snapshot into this empty store in one transaction, keeping its IDs, seqs and counters. */
  async importSnapshot(snapshot: StorageSnapshot): Promise<void> {
    this.assertOpen();
    await importSqliteSnapshot(this.db, this.schema, snapshot);
    this.nextId = Math.max(this.nextId, snapshot.nextId);
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.assertOpen();
    if (!Number.isSafeInteger(this.nextId)) throw new Error('ID space is exhausted');
    return idFromNumber<I>(this.nextId++);
  }

  async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(`SELECT record FROM ${this.schema.tables.conversations} WHERE id = ?`, id);
    return row === undefined ? undefined : parseJson<ConversationRecord>(row.record);
  }

  async scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<ConversationRecord, Cursor>> {
    this.assertOpen();
    const start = scanStart(query.order, cursor, 'ascending');
    const scan = scanSql(start);
    const clauses = [scan.clause];
    const params: SqliteValue[] = [scan.param];
    if (query.ownerConversationId !== undefined) {
      clauses.push('owner_conversation_id = ?');
      params.push(query.ownerConversationId);
    }
    if (query.ownerTaskId !== undefined) {
      clauses.push('owner_task_id = ?');
      params.push(query.ownerTaskId);
    }
    params.push(limit + 1);
    const rows = await this.db.all<JsonRow>(
      `SELECT record FROM ${this.schema.tables.conversations} WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} ${BOUND_LIMIT}`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<ConversationRecord>(row.record)),
      limit,
      start.order,
    );
  }

  entry(id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    return this.admitRead(() => this.readEntry(idOrConversationId, idOrContext, context));
  }

  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.admitRead(() => this.readLatestHeadMarker(conversationId, atOrBeforeEntryId));
  }

  scanEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<EntryPage> {
    return this.admitRead(() => this.readEntries(query, limit, cursor));
  }

  private async readEntry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    const id =
      context === undefined
        ? idFromNumber<EntryId>(idOrConversationId)
        : typeof idOrContext === 'number'
          ? idFromNumber<EntryId>(idOrContext)
          : undefined;
    if (id === undefined) throw new StorageRequestError({ message: 'Storage.entry() requires an entry ID' });
    let conversation: ConversationRecord | undefined;
    if (context !== undefined) {
      const conversationId = idFromNumber<ConversationId>(idOrConversationId);
      conversation = await this.readConversation(conversationId);
      if (conversation === undefined)
        throw new StorageRequestError({ message: `Unknown conversation: ${conversationId}` });
    }
    const row = await this.db.get<EntryJsonRow>(
      `SELECT record, commit_seq FROM ${this.schema.tables.entries} WHERE id = ?`,
      id,
    );
    if (row === undefined) return undefined;
    const entry = parseJson<EntryRecord>(row.record);
    if (conversation !== undefined) {
      let upperEntryId = Number.POSITIVE_INFINITY;
      while (conversation.id !== entry.conversationId) {
        if (conversation.parent === undefined) return undefined;
        upperEntryId = Math.min(upperEntryId, conversation.parent.at);
        conversation = (await this.readConversation(conversation.parent.conversationId))!;
      }
      if (entry.id > upperEntryId) return undefined;
    }
    return { entry, commitSeq: seqFromNumber(row.commit_seq) };
  }

  private async readLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    let conversation = await this.readConversation(conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${conversationId}` });
    let upper: number | undefined = atOrBeforeEntryId;
    while (true) {
      const row =
        upper === undefined
          ? await this.db.get<JsonRow>(
              `SELECT record FROM ${this.schema.tables.entries} WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1`,
              conversation.id,
            )
          : await this.db.get<JsonRow>(
              `SELECT record FROM ${this.schema.tables.entries} WHERE conversation_id = ? AND head IS NOT NULL AND id <= ? ORDER BY id DESC LIMIT 1`,
              conversation.id,
              upper,
            );
      if (row !== undefined) return parseJson<EntryRecord & { readonly head: EntryId }>(row.record);
      if (conversation.parent === undefined) return undefined;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      conversation = (await this.readConversation(conversation.parent.conversationId))!;
    }
  }

  // SQLite .all materializes every string before parsing starts. Probe sizes only,
  // including the lookahead row, and allow one oversized entry to ensure progress.
  private async entrySegment(
    projection: string,
    clauses: string[],
    params: SqliteValue[],
    direction: 'ASC' | 'DESC',
    remaining: number,
    budget: { bytes: number },
  ) {
    const source = `FROM ${this.schema.tables.entries} WHERE ${clauses.join(' AND ')} ORDER BY id ${direction} ${BOUND_LIMIT}`;
    const probeLimit = Math.min(remaining, 1024);
    const sizes = await this.db.all<{ bytes: number }>(
      `SELECT octet_length(record) AS bytes ${source}`,
      ...params,
      probeLimit + 1,
    );
    let count = 0;
    for (const { bytes } of sizes) {
      if (count === probeLimit || (budget.bytes > 0 && budget.bytes + bytes > 8 * 1024 * 1024)) break;
      budget.bytes += bytes;
      count++;
    }
    const rows = count === 0 ? [] : await this.db.all<ProjectedRow>(`SELECT ${projection} ${source}`, ...params, count);
    return { rows, more: count < sizes.length };
  }

  private async readEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined): Promise<EntryPage> {
    const { order, after } = scanStart(query.order, cursor, 'descending');
    if (order === 'ascending') return this.readEntriesAscending(query, limit, after);
    let conversation = await this.readConversation(query.conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${query.conversationId}` });
    let upper: number | undefined = query.maxEntryId;
    if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
    const values: EntryRecord[] = [];
    const stripped: EntryId[] = [];
    const projection = entryProjection(query);
    const budget = { bytes: 0 };
    while (true) {
      const clauses = ['conversation_id = ?'];
      const params: SqliteValue[] = [conversation.id];
      if (query.minEntryId !== undefined) {
        clauses.push('id >= ?');
        params.push(query.minEntryId);
      }
      if (upper !== undefined) {
        clauses.push('id <= ?');
        params.push(upper);
      }
      const { rows, more } = await this.entrySegment(
        projection,
        clauses,
        params,
        'DESC',
        limit - values.length,
        budget,
      );
      values.push(...projectedRecord(rows, stripped));
      if (more) return withStripped({ items: values, next: nextCursor(values.at(-1)!.id, 'descending') }, stripped);
      if (conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.readConversation(conversation.parent.conversationId))!;
    }
    return withStripped({ items: values }, stripped);
  }

  /** Oldest first: the fork chain's segments from the root conversation forward, each up to its fork point. */
  private async readEntriesAscending(query: EntryQuery, limit: number, after: number | undefined): Promise<EntryPage> {
    const segments: { readonly conversationId: ConversationId; readonly upper: number | undefined }[] = [];
    let conversation = await this.readConversation(query.conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${query.conversationId}` });
    let upper: number | undefined = query.maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id, upper });
      if (conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.readConversation(conversation.parent.conversationId))!;
    }
    let lower: number | undefined = query.minEntryId;
    if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
    const values: EntryRecord[] = [];
    const stripped: EntryId[] = [];
    const projection = entryProjection(query);
    const budget = { bytes: 0 };
    for (const segment of segments.reverse()) {
      const clauses = ['conversation_id = ?'];
      const params: SqliteValue[] = [segment.conversationId];
      if (lower !== undefined) {
        clauses.push('id >= ?');
        params.push(lower);
      }
      if (segment.upper !== undefined) {
        clauses.push('id <= ?');
        params.push(segment.upper);
      }
      const { rows, more } = await this.entrySegment(projection, clauses, params, 'ASC', limit - values.length, budget);
      values.push(...projectedRecord(rows, stripped));
      if (more) return withStripped({ items: values, next: nextCursor(values.at(-1)!.id, 'ascending') }, stripped);
    }
    return withStripped({ items: values }, stripped);
  }

  async task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(`SELECT record FROM ${this.schema.tables.tasks} WHERE id = ?`, id);
    return row === undefined ? undefined : parseJson<StoredTask>(row.record);
  }

  async scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<StoredTask, Cursor>> {
    this.assertOpen();
    const start = scanStart(query.order, cursor, 'ascending');
    const scan = scanSql(start);
    const clauses = [scan.clause];
    const params: SqliteValue[] = [scan.param];
    if (query.conversationId !== undefined) {
      clauses.push('conversation_id = ?');
      params.push(query.conversationId);
    }
    if (query.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(query.kind);
    }
    if (query.status !== undefined) {
      clauses.push('status = ?');
      // SQLite cannot infer the partial index predicate from a bound status.
      if (query.status !== 'terminal') clauses.push("status <> 'terminal'");
      params.push(query.status);
    }
    if (query.abortRequested !== undefined) {
      clauses.push('abort_requested = ?');
      params.push(query.abortRequested ? 1 : 0);
    }
    if (query.background !== undefined) {
      clauses.push('background = ?');
      params.push(query.background ? 1 : 0);
    }
    params.push(limit + 1);
    const rows = await this.db.all<JsonRow>(
      `SELECT record FROM ${this.schema.tables.tasks} WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} ${BOUND_LIMIT}`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<StoredTask>(row.record)),
      limit,
      start.order,
    );
  }

  /** A maintenance batch must also invalidate an in-flight snapshot. */
  async prunePromptReceipts(nowMs: number) {
    this.assertOpen();
    if (this.options.readOnly) throw new Error('Read-only durable storage');
    return this.db.transaction(async (tx) => {
      const table = this.schema.tables.promptOpReceipts;
      const count = await tx.runCounted(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE expires_at_ms <= ? ORDER BY expires_at_ms, org_id, actor_id, op_id LIMIT 100)`,
        nowMs,
      );
      if (count) await tx.run(`UPDATE ${this.schema.tables.durableMetadata} SET next_seq=next_seq+1 WHERE singleton=1`);
      return count;
    });
  }

  async promptReceipt({ orgId, actorId, opId }: PromptReceiptKey, _context: Context) {
    this.assertOpen();
    if (!this.hasPromptReceipts) return undefined;
    return this.db.get<PromptReceipt>(
      `SELECT ${RECEIPT_SELECT} FROM ${this.schema.tables.promptOpReceipts} WHERE org_id=? AND actor_id=? AND op_id=?`,
      orgId,
      actorId,
      opId,
    );
  }

  async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(`SELECT record FROM ${this.schema.tables.submissions} WHERE id = ?`, id);
    return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record);
  }

  async submissions(ids: readonly SubmissionId[], _context: Context): Promise<(SubmissionRecord | undefined)[]> {
    this.assertOpen();
    if (ids.length === 0) return [];
    // One query per json_each chunk; admitted so close never cuts a multi-chunk read short.
    const rows = await this.admitRead(() =>
      readRows<JsonRow & { readonly id: number }>(
        this.db,
        `SELECT id, record FROM ${this.schema.tables.submissions} WHERE id IN (SELECT value FROM json_each(?))`,
        [...new Set(ids)],
      ),
    );
    const byId = new Map(rows.map((row) => [row.id, row.record]));
    return ids.map((id) => {
      const record = byId.get(id);
      return record === undefined ? undefined : parseJson<SubmissionRecord>(record);
    });
  }

  async scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    this.assertOpen();
    const start = scanStart(query.order, cursor, 'ascending');
    const scan = scanSql(start);
    const clauses = [scan.clause];
    const params: SqliteValue[] = [scan.param];
    if (query.conversationId !== undefined) {
      clauses.push('conversation_id = ?');
      params.push(query.conversationId);
    }
    if (query.status !== undefined) {
      clauses.push('status = ?');
      params.push(query.status);
    }
    params.push(limit + 1);
    const rows = await this.db.all<JsonRow>(
      `SELECT record FROM ${this.schema.tables.submissions} WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} ${BOUND_LIMIT}`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<SubmissionRecord>(row.record)),
      limit,
      start.order,
    );
  }

  async submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    _context: Context,
  ): Promise<SubmissionRecord | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(
      `SELECT record FROM ${this.schema.tables.submissions} WHERE conversation_id = ? AND request_id = ?`,
      conversationId,
      requestId,
    );
    return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record);
  }

  async findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    _context: Context,
  ): Promise<DocumentRecord | undefined> {
    this.assertOpen();
    const parts = addressParts(address);
    const sql =
      at === 'current'
        ? `SELECT record FROM ${this.schema.tables.documents}
					WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?
					AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1`
        : `SELECT record FROM ${this.schema.tables.documents}
					WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?
					AND created_at <= ? AND (retired_at IS NULL OR retired_at > ?)
					ORDER BY created_at DESC LIMIT 1`;
    const params: SqliteValue[] = [parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue];
    if (at !== 'current') params.push(at, at);
    const row = await this.db.get<JsonRow>(sql, ...params);
    return row === undefined ? undefined : parseJson<DocumentRecord>(row.record);
  }

  async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
    this.assertOpen();
    // The record and revision queries must observe one committed state; a commit between them can replace the base.
    return this.db.transaction(async (transaction) => {
      const stored = await this.materializeDocument(transaction, id, at);
      if (stored instanceof StorageRequestError) throw stored;
      return stored;
    });
  }

  async scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<DocumentRecord, Cursor>> {
    this.assertOpen();
    const scope = scopeColumns(query.scope);
    const clauses = ['scope_kind = ?', 'owner_id = ?', 'id > ?'];
    const params: SqliteValue[] = [scope.scopeKind, scope.ownerId, cursorId(cursor) ?? -1];
    if (query.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(query.kind);
    }
    if (query.at === 'current') {
      clauses.push('retired_at IS NULL');
    } else {
      clauses.push('created_at <= ?', '(retired_at IS NULL OR retired_at > ?)');
      params.push(query.at, query.at);
    }
    params.push(limit + 1);
    const rows = await this.db.all<JsonRow>(
      `SELECT record FROM ${this.schema.tables.documents} WHERE ${clauses.join(' AND ')} ORDER BY id ${BOUND_LIMIT}`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<DocumentRecord>(row.record)),
      limit,
    );
  }

  close(_context: Context): Promise<void> {
    if (this.closing === undefined) {
      this.closed = true;
      this.closing = this.closeDatabase();
    }
    return this.closing;
  }

  private async closeDatabase(): Promise<void> {
    if (this.admittedReads > 0) {
      await Effect.runPromise(Deferred.await(this.readsDrained));
    }
    await this.db.close();
  }

  /**
   * Run a read that issues several queries. Close waits for admitted reads, so their later queries never reach a
   * closed database. Single-query reads and transactions are already ordered before close by the database.
   */
  private async admitRead<T>(read: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.admittedReads++;
    try {
      return await read();
    } finally {
      if (--this.admittedReads === 0 && this.closed) Effect.runSync(Deferred.succeed(this.readsDrained, undefined));
    }
  }

  private async readConversation(id: ConversationId): Promise<ConversationRecord | undefined> {
    const row = await this.db.get<JsonRow>(`SELECT record FROM ${this.schema.tables.conversations} WHERE id = ?`, id);
    return row === undefined ? undefined : parseJson<ConversationRecord>(row.record);
  }

  private async materializeDocument(
    executor: SqliteExecutor,
    id: DocumentId,
    at: DocumentPoint,
  ): Promise<StoredDocument | StorageRequestError | undefined> {
    const row = await executor.get<JsonRow>(`SELECT record FROM ${this.schema.tables.documents} WHERE id = ?`, id);
    if (row === undefined) return undefined;
    const record = parseJson<DocumentRecord>(row.record);
    if (at !== 'current' && isCurrentOnly(record)) {
      return new StorageRequestError({ message: `Document ${id} does not retain historical content` });
    }
    if (!isAliveAt(record, at)) return undefined;
    const upper = at === 'current' ? Number.MAX_SAFE_INTEGER : at;
    const base = await executor.get<RevisionRow>(
      `SELECT seq, kind, version, content FROM ${this.schema.tables.documentRevisions}
				WHERE document_id = ? AND kind = 'base' AND seq <= ? ORDER BY seq DESC LIMIT 1`,
      id,
      upper,
    );
    if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
    let value = parseJson<JsonObject>(base.content);
    const tail = await executor.all<RevisionRow>(
      `SELECT seq, kind, version, content FROM ${this.schema.tables.documentRevisions}
				WHERE document_id = ? AND seq > ? AND seq <= ? ORDER BY seq`,
      id,
      base.seq,
      upper,
    );
    for (const revision of tail) {
      if (revision.kind !== 'delta' || revision.version !== base.version) {
        throw new Error(`Document ${id} crosses a stored version boundary without a base`);
      }
      value = apply(value, parseJson<readonly Op[]>(revision.content)) as JsonObject;
    }
    return { record, version: base.version, value, deltasSinceBase: tail.length };
  }

  private candidateNextId(writes: readonly StorageWrite[]): number {
    let nextId = this.nextId;
    for (const write of writes) {
      const id = claimOf(write)?.id;
      if (id !== undefined) nextId = Math.max(nextId, id + 1);
    }
    return nextId;
  }

  /** Resolve each copy to a base of its source's state before this batch, which may not change the source. */
  private async resolveCopies(
    executor: SqliteExecutor,
    actions: Map<DocumentId, DocumentAction>,
  ): Promise<Error | undefined> {
    for (const [id, action] of actions) {
      if (action.copy === undefined) continue;
      const rejected = (cause: unknown) => new Error(`Document copy ${id} was rejected`, { cause });
      try {
        const stored = await this.materializeDocument(executor, action.copy.id, action.copy.at);
        if (stored instanceof StorageRequestError) return rejected(stored);
        if (stored === undefined) return rejected(new Error(`Fork source document ${action.copy.id} cannot be read`));
        const create = action.create!;
        if (
          stored.record.scope.kind !== 'conversation' ||
          create.scope.kind !== 'conversation' ||
          stored.record.kind !== create.kind ||
          stored.record.key !== create.key ||
          stored.record.history !== create.history ||
          stored.record.fork !== create.fork
        ) {
          return rejected(new Error(`Fork source document ${action.copy.id} does not match the copied record`));
        }
        action.content = { kind: 'base', version: stored.version, value: stored.value };
      } catch (error) {
        throw rejected(error);
      }
    }
    return undefined;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('SqliteStorage is closed');
  }
}
