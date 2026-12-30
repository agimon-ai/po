import type { JsonValue } from '@agimon-ai/po-agent';
import { NewerSchemaError, StorageRequestError } from '@agimon-ai/po-agent';
import type {
  CommitResult,
  ConversationId,
  ConversationQuery,
  ConversationRecord,
  Cursor,
  DocumentAddress,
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
  DocumentContent,
} from '@agimon-ai/po-agent';
import { idFromNumber, nextCursor, type ScanStart, scanStart, seqFromNumber } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { applyDbMigrations, type DbConnection, type DbExecutor, type DbValue } from '@agimon-ai/po-contract/db';
import { apply, type Op } from '@agimon-ai/po-contract/delta';
import { Cause, Deferred, Effect, Exit, Option } from 'effect';

import type { StorageExport, StorageImport, StorageSnapshot } from '../../schemas/storageImport';
import { type AttentionReader, type CollaborationStores, createCollaborationStores } from '../collaborationStores';
import { CommitState, claimOf, type DocumentAction, PendingWrites } from '../sqliteStorage/commit';
import { addressParts, isCurrentOnly, parseJson, RECEIPT_SELECT, scopeColumns } from '../sqliteStorage/rows';
import { bigintArray, postgresCommitStore } from './commitStore';
import { type SessionLease, verifySessionLease } from './lease';
import { POSTGRES_SESSION_MIGRATIONS, POSTGRES_SESSIONS_VERSION_TABLE } from './schema';
import { exportPostgresSnapshot, importPostgresSnapshot } from './snapshot';

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type JsonRow = { readonly record: string };
type EntryJsonRow = { readonly record: string; readonly commit_seq: number };
type RevisionRow = {
  readonly seq: number;
  readonly kind: DocumentContent['kind'];
  readonly version: number;
  readonly content: string;
};
type CounterRow = { readonly next_id: number; readonly next_seq: number };

/** The counters a new session starts from, as SQLite's first migration sets them. */
export const INITIAL_NEXT_ID = 2;
export const INITIAL_NEXT_SEQ = 1;

export type PostgresStorageOptions = {
  readonly sessionId: string;
  /**
   * The writer's lease: every commit verifies it under the session's transaction-scoped advisory lock and is refused
   * once another owner took the session over. Omitted only with `readOnly`.
   */
  readonly lease?: SessionLease;
  /** No writes: commits and imports throw, and a missing session is refused instead of created. */
  readonly readOnly?: boolean;
  /** Require an existing session, even when opening a writer. */
  readonly existing?: boolean;
};

/**
 * Creates or checks the `po_sessions` tables, once per database (migrations take a transaction-scoped advisory lock).
 * `connection` must point at the sessions schema. `readOnly` refuses a database that still needs migrating.
 */
export async function migratePostgresSessionSchema(
  connection: DbConnection,
  options: { readonly readOnly?: boolean } = {},
): Promise<void> {
  const report = await applyDbMigrations(connection, POSTGRES_SESSION_MIGRATIONS, {
    table: POSTGRES_SESSIONS_VERSION_TABLE,
    namespace: 'po_sessions',
    ...(options.readOnly === true ? { readOnly: true, allowMinReader: true } : {}),
  }).catch((error: unknown) => {
    if (error instanceof NewerSchemaError)
      throw new NewerSchemaError({
        message: 'These sessions were written by a newer Po. Update Po to open them.',
        version: error.version,
        ...(error.minReader === undefined ? {} : { minReader: error.minReader }),
      });
    throw error;
  });
  if (options.readOnly === true && report.applied.length > 0)
    throw new StorageRequestError({
      message: 'A read-only open cannot create or migrate the Postgres session tables.',
    });
}

/**
 * The SELECT of an entry projection: `context` drops `data` from an entry without model messages, and
 * `systemOrderOnly` reduces the common one-message entry to its cursor identity, exactly as SqliteStorage does in SQL.
 */
const projectEntries = (rows: readonly JsonRow[], query: EntryQuery, stripped: EntryId[]): EntryRecord[] =>
  rows.map((row) => {
    const entry = parseJson<EntryRecord & Record<string, unknown>>(row.record);
    if (query.projection === 'context' && query.systemOrderOnly) {
      const model = entry.model as readonly { readonly role?: unknown }[] | undefined;
      const length = Array.isArray(model) ? model.length : 0;
      if (
        entry.head === undefined &&
        entry.edits === undefined &&
        length <= 1 &&
        (!Array.isArray(model) || model[0]?.role !== 'system')
      )
        return { id: entry.id, conversationId: entry.conversationId, kind: entry.kind ?? null } as EntryRecord;
      return entry;
    }
    if (query.projection === 'context' && entry.model === undefined && 'data' in entry) {
      stripped.push(entry.id);
      const { data: _data, ...record } = entry;
      return record as EntryRecord;
    }
    return entry;
  });

const withStripped = (result: Page<EntryRecord, Cursor>, stripped: readonly EntryId[]): EntryPage => {
  if (stripped.length === 0) return result;
  const returned = new Set(result.items.map((entry) => entry.id));
  return { ...result, strippedEntryIds: stripped.filter((id) => returned.has(id)) };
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

const scanSql = (start: ScanStart): { readonly clause: string; readonly param: number; readonly direction: string } =>
  start.order === 'ascending'
    ? { clause: 'id > ?', param: start.after ?? -1, direction: 'ASC' }
    : { clause: 'id < ?', param: start.after ?? Number.MAX_SAFE_INTEGER, direction: 'DESC' };

const isAliveAt = (record: DocumentRecord, at: DocumentPoint): boolean => {
  if (at === 'current') return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
};

/**
 * One session's durable storage in the shared Postgres database: SqliteStorage's semantics over `session_id`-keyed
 * tables in `po_sessions`. It pins no pooled client between calls; each commit is one SERIALIZABLE transaction that
 * takes the session's transaction-scoped advisory lock and verifies the writer's lease before it writes. Closing it
 * releases nothing shared: the connection belongs to the caller.
 */
export class PostgresStorage implements Storage, StorageExport, StorageImport {
  private readonly db: DbConnection;
  private readonly sessionId: string;
  private readonly lease: SessionLease | undefined;
  private readonly readOnly: boolean;
  private nextId: number;
  private closed = false;
  private closing: Promise<void> | undefined;
  private admittedReads = 0;
  private readonly readsDrained = Deferred.makeUnsafe<void>();

  /** A crash between creating counters and committing identity leaves a fresh, uninitialized store. */
  readonly emptyOnOpen: boolean;

  attentionReader(sessionId: string): AttentionReader | undefined {
    if (!this.readOnly || sessionId !== this.sessionId) return undefined;
    const { epochs, attention } = createCollaborationStores(this.db, sessionId, undefined, () => this.assertOpen());
    return { current: epochs.current, list: attention.list };
  }

  collaborationStores(sessionId: string): CollaborationStores | undefined {
    if (this.readOnly || sessionId !== this.sessionId) return undefined;
    return createCollaborationStores(this.db, sessionId, undefined, async (tx, write) => {
      this.assertOpen();
      if (write) await verifySessionLease(tx, this.lease!);
    });
  }

  private constructor(db: DbConnection, options: PostgresStorageOptions, counters: CounterRow) {
    this.db = db;
    this.sessionId = options.sessionId;
    this.lease = options.lease;
    this.readOnly = options.readOnly === true;
    this.nextId = counters.next_id;
    this.emptyOnOpen = counters.next_seq === INITIAL_NEXT_SEQ;
  }

  /**
   * Opens one session over `connection` (pointed at the sessions schema, already migrated). A writer creates the
   * session's counters row when it is new; a read-only open refuses a session that was never stored.
   */
  static async open(connection: DbConnection, options: PostgresStorageOptions): Promise<PostgresStorage> {
    if (options.readOnly !== true && options.lease === undefined)
      throw new StorageRequestError({ message: 'A writable PostgresStorage needs the session lease' });
    if (options.lease !== undefined && options.lease.sessionId !== options.sessionId)
      throw new StorageRequestError({ message: 'The lease belongs to another session' });
    const counters =
      options.readOnly === true
        ? await readCounters(connection, options.sessionId)
        : await connection.transaction(async (tx) => {
            await verifySessionLease(tx, options.lease!);
            const stored = await readCounters(tx, options.sessionId);
            if (stored !== undefined || options.existing) return stored;
            const now = Date.now();
            await tx.run(
              `INSERT INTO sessions (session_id, next_id, next_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
              options.sessionId,
              INITIAL_NEXT_ID,
              INITIAL_NEXT_SEQ,
              now,
              now,
            );
            return { next_id: INITIAL_NEXT_ID, next_seq: INITIAL_NEXT_SEQ };
          });
    if (counters === undefined)
      throw new StorageRequestError({ message: `Postgres session not found: ${options.sessionId}` });
    return new PostgresStorage(connection, options, counters);
  }

  /** SqliteStorage.commit's batches, checks and net writes, in one fenced SERIALIZABLE transaction (retry-safe). */
  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.assertWritable();
    const outcome = await this.db.transaction(async (tx) => {
      await verifySessionLease(tx, this.lease!);
      const seqs: Seq[] = [];
      let refused: { readonly error: unknown } | undefined;
      let candidateNextId = this.nextId;
      const counters = await readCounters(tx, this.sessionId);
      if (counters === undefined) throw new Error(`Postgres session ${this.sessionId} was removed`);
      let next = counters.next_seq;
      const store = postgresCommitStore(tx, this.sessionId);
      const state = await CommitState.read(store, batches);
      const pending = new PendingWrites();
      for (const writes of batches) {
        const checked = await this.checkBatch(tx, state, pending, writes);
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
      if (seqs.length > 0)
        await tx.run(
          'UPDATE sessions SET next_id = ?, next_seq = ?, updated_at = ? WHERE session_id = ?',
          Math.max(counters.next_id, candidateNextId),
          next,
          Date.now(),
          this.sessionId,
        );
      return { seqs, refused, candidateNextId };
    });
    this.nextId = Math.max(this.nextId, outcome.candidateNextId);
    for (const [index, seq] of outcome.seqs.entries()) receive(index, seq);
    return outcome.refused === undefined
      ? { kind: 'stored', stored: outcome.seqs.length }
      : { kind: 'refused', stored: outcome.seqs.length, refused: outcome.refused.error };
  }

  private async checkBatch(
    tx: DbExecutor,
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
    // A copy reads its source from the database: the batches before it are written first.
    await pending.flush(postgresCommitStore(tx, this.sessionId));
    const refused = await this.resolveCopies(tx, checked);
    return refused === undefined ? { kind: 'checked', actions: checked } : { kind: 'refused', refused };
  }

  /** Streams every row of this session and its exact counters. Rejects at the end if a commit landed meanwhile. */
  exportSnapshot(): Promise<StorageSnapshot> {
    this.assertOpen();
    return exportPostgresSnapshot(this.db, this.sessionId);
  }

  /** Loads a full snapshot into this empty session in one fenced transaction, keeping its IDs, seqs and counters. */
  async importSnapshot(snapshot: StorageSnapshot): Promise<void> {
    this.assertWritable();
    await importPostgresSnapshot(this.db, this.lease!, snapshot);
    this.nextId = Math.max(this.nextId, snapshot.nextId);
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.assertWritable();
    if (!Number.isSafeInteger(this.nextId)) throw new Error('ID space is exhausted');
    return idFromNumber<I>(this.nextId++);
  }

  async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    this.assertOpen();
    return this.readConversation(this.db, id);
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
    const clauses = ['session_id = ?', scan.clause];
    const params: DbValue[] = [this.sessionId, scan.param];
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
      `SELECT record FROM conversations WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} LIMIT ?`,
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
      conversation = await this.readConversation(this.db, conversationId);
      if (conversation === undefined)
        throw new StorageRequestError({ message: `Unknown conversation: ${conversationId}` });
    }
    const row = await this.db.get<EntryJsonRow>(
      'SELECT record, commit_seq FROM entries WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
    if (row === undefined) return undefined;
    const entry = parseJson<EntryRecord>(row.record);
    if (conversation !== undefined) {
      let upperEntryId = Number.POSITIVE_INFINITY;
      while (conversation.id !== entry.conversationId) {
        if (conversation.parent === undefined) return undefined;
        upperEntryId = Math.min(upperEntryId, conversation.parent.at);
        conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
      }
      if (entry.id > upperEntryId) return undefined;
    }
    return { entry, commitSeq: seqFromNumber(Number(row.commit_seq)) };
  }

  private async readLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    let conversation = await this.readConversation(this.db, conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${conversationId}` });
    let upper: number | undefined = atOrBeforeEntryId;
    while (true) {
      const row =
        upper === undefined
          ? await this.db.get<JsonRow>(
              `SELECT record FROM entries WHERE session_id = ? AND conversation_id = ? AND head IS NOT NULL
                ORDER BY id DESC LIMIT 1`,
              this.sessionId,
              conversation.id,
            )
          : await this.db.get<JsonRow>(
              `SELECT record FROM entries WHERE session_id = ? AND conversation_id = ? AND head IS NOT NULL AND id <= ?
                ORDER BY id DESC LIMIT 1`,
              this.sessionId,
              conversation.id,
              upper,
            );
      if (row !== undefined) return parseJson<EntryRecord & { readonly head: EntryId }>(row.record);
      if (conversation.parent === undefined) return undefined;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
    }
  }

  private async readEntrySegment(
    conversationId: ConversationId,
    lower: number | undefined,
    upper: number | undefined,
    direction: 'ASC' | 'DESC',
    limit: number,
  ): Promise<JsonRow[]> {
    const clauses = ['session_id = ?', 'conversation_id = ?'];
    const params: DbValue[] = [this.sessionId, conversationId];
    if (lower !== undefined) {
      clauses.push('id >= ?');
      params.push(lower);
    }
    if (upper !== undefined) {
      clauses.push('id <= ?');
      params.push(upper);
    }
    params.push(limit);
    return this.db.all<JsonRow>(
      `SELECT record FROM entries WHERE ${clauses.join(' AND ')} ORDER BY id ${direction} LIMIT ?`,
      ...params,
    );
  }

  private async readEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined): Promise<EntryPage> {
    const { order, after } = scanStart(query.order, cursor, 'descending');
    if (order === 'ascending') return this.readEntriesAscending(query, limit, after);
    let conversation = await this.readConversation(this.db, query.conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${query.conversationId}` });
    let upper: number | undefined = query.maxEntryId;
    if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
    const values: EntryRecord[] = [];
    const stripped: EntryId[] = [];
    while (true) {
      const rows = await this.readEntrySegment(
        conversation.id,
        query.minEntryId,
        upper,
        'DESC',
        limit + 1 - values.length,
      );
      values.push(...projectEntries(rows, query, stripped));
      if (values.length > limit || conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
    }
    return withStripped(page(values, limit, 'descending'), stripped);
  }

  /** Oldest first: the fork chain's segments from the root conversation forward, each up to its fork point. */
  private async readEntriesAscending(query: EntryQuery, limit: number, after: number | undefined): Promise<EntryPage> {
    const segments: { readonly conversationId: ConversationId; readonly upper: number | undefined }[] = [];
    let conversation = await this.readConversation(this.db, query.conversationId);
    if (conversation === undefined)
      throw new StorageRequestError({ message: `Unknown conversation: ${query.conversationId}` });
    let upper: number | undefined = query.maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id, upper });
      if (conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
    }
    let lower: number | undefined = query.minEntryId;
    if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
    const values: EntryRecord[] = [];
    const stripped: EntryId[] = [];
    for (const segment of segments.reverse()) {
      const rows = await this.readEntrySegment(
        segment.conversationId,
        lower,
        segment.upper,
        'ASC',
        limit + 1 - values.length,
      );
      values.push(...projectEntries(rows, query, stripped));
      if (values.length > limit) break;
    }
    return withStripped(page(values, limit, 'ascending'), stripped);
  }

  async task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(
      'SELECT record FROM tasks WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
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
    const clauses = ['session_id = ?', scan.clause];
    const params: DbValue[] = [this.sessionId, scan.param];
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
      `SELECT record FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} LIMIT ?`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<StoredTask>(row.record)),
      limit,
      start.order,
    );
  }

  async prunePromptReceipts(nowMs: number) {
    this.assertWritable();
    return this.db.transaction(async (tx) => {
      await verifySessionLease(tx, this.lease!);
      const count = await tx.runCounted(
        `DELETE FROM prompt_op_receipts WHERE session_id=? AND (org_id,actor_id,op_id) IN (SELECT org_id,actor_id,op_id FROM prompt_op_receipts WHERE session_id=? AND expires_at_ms <= ? ORDER BY expires_at_ms, org_id, actor_id, op_id LIMIT 100)`,
        this.sessionId,
        this.sessionId,
        nowMs,
      );
      if (count)
        await tx.run(
          'UPDATE sessions SET next_seq=next_seq+1,updated_at=? WHERE session_id=?',
          Date.now(),
          this.sessionId,
        );
      return count;
    });
  }

  async promptReceipt({ orgId, actorId, opId }: PromptReceiptKey, _context: Context) {
    this.assertOpen();
    return this.db.get<PromptReceipt>(
      `SELECT ${RECEIPT_SELECT} FROM prompt_op_receipts WHERE session_id = ? AND org_id=? AND actor_id=? AND op_id=?`,
      this.sessionId,
      orgId,
      actorId,
      opId,
    );
  }

  async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    this.assertOpen();
    const row = await this.db.get<JsonRow>(
      'SELECT record FROM submissions WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
    return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record);
  }

  async submissions(ids: readonly SubmissionId[], _context: Context): Promise<(SubmissionRecord | undefined)[]> {
    this.assertOpen();
    if (ids.length === 0) return [];
    const rows = await this.db.all<JsonRow & { readonly id: number }>(
      'SELECT id, record FROM submissions WHERE session_id = ? AND id = ANY(CAST(? AS BIGINT[]))',
      this.sessionId,
      bigintArray([...new Set(ids)]),
    );
    const byId = new Map(rows.map((row) => [Number(row.id), row.record]));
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
    const clauses = ['session_id = ?', scan.clause];
    const params: DbValue[] = [this.sessionId, scan.param];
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
      `SELECT record FROM submissions WHERE ${clauses.join(' AND ')} ORDER BY id ${scan.direction} LIMIT ?`,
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
      'SELECT record FROM submissions WHERE session_id = ? AND conversation_id = ? AND request_id = ? LIMIT 1',
      this.sessionId,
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
    const head = `SELECT record FROM documents
      WHERE session_id = ? AND kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?`;
    const sql =
      at === 'current'
        ? `${head} AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1`
        : `${head} AND created_at <= ? AND (retired_at IS NULL OR retired_at > ?) ORDER BY created_at DESC LIMIT 1`;
    const params: DbValue[] = [
      this.sessionId,
      parts.kind,
      parts.scopeKind,
      parts.ownerId,
      parts.family,
      parts.keyValue,
    ];
    if (at !== 'current') params.push(at, at);
    const row = await this.db.get<JsonRow>(sql, ...params);
    return row === undefined ? undefined : parseJson<DocumentRecord>(row.record);
  }

  async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
    this.assertOpen();
    // The record and revision queries must observe one committed state; a commit between them can replace the base.
    return this.db.transaction(async (tx) => {
      const stored = await this.materializeDocument(tx, id, at);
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
    const clauses = ['session_id = ?', 'scope_kind = ?', 'owner_id = ?', 'id > ?'];
    const params: DbValue[] = [this.sessionId, scope.scopeKind, scope.ownerId, cursorId(cursor) ?? -1];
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
      `SELECT record FROM documents WHERE ${clauses.join(' AND ')} ORDER BY id LIMIT ?`,
      ...params,
    );
    return page(
      rows.map((row) => parseJson<DocumentRecord>(row.record)),
      limit,
    );
  }

  /** Waits for admitted reads; the shared connection stays open for the other sessions. */
  close(_context: Context): Promise<void> {
    if (this.closing === undefined) {
      this.closed = true;
      this.closing =
        this.admittedReads === 0
          ? Effect.runPromise(Effect.void)
          : Effect.runPromise(Deferred.await(this.readsDrained));
    }
    return this.closing;
  }

  private async admitRead<T>(read: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.admittedReads++;
    try {
      return await read();
    } finally {
      if (--this.admittedReads === 0 && this.closed) Effect.runSync(Deferred.succeed(this.readsDrained, undefined));
    }
  }

  private async readConversation(executor: DbExecutor, id: ConversationId): Promise<ConversationRecord | undefined> {
    const row = await executor.get<JsonRow>(
      'SELECT record FROM conversations WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
    return row === undefined ? undefined : parseJson<ConversationRecord>(row.record);
  }

  private async materializeDocument(
    executor: DbExecutor,
    id: DocumentId,
    at: DocumentPoint,
  ): Promise<StoredDocument | StorageRequestError | undefined> {
    const row = await executor.get<JsonRow>(
      'SELECT record FROM documents WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
    if (row === undefined) return undefined;
    const record = parseJson<DocumentRecord>(row.record);
    if (at !== 'current' && isCurrentOnly(record)) {
      return new StorageRequestError({ message: `Document ${id} does not retain historical content` });
    }
    if (!isAliveAt(record, at)) return undefined;
    const upper = at === 'current' ? Number.MAX_SAFE_INTEGER : at;
    const base = await executor.get<RevisionRow>(
      `SELECT seq, kind, version, content FROM document_revisions
        WHERE session_id = ? AND document_id = ? AND kind = 'base' AND seq <= ? ORDER BY seq DESC LIMIT 1`,
      this.sessionId,
      id,
      upper,
    );
    if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
    let value = parseJson<JsonObject>(base.content);
    const tail = await executor.all<RevisionRow>(
      `SELECT seq, kind, version, content FROM document_revisions
        WHERE session_id = ? AND document_id = ? AND seq > ? AND seq <= ? ORDER BY seq`,
      this.sessionId,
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
    executor: DbExecutor,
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
    if (this.closed) throw new Error('PostgresStorage is closed');
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this.readOnly || this.lease === undefined) throw new Error('Read-only durable storage');
  }
}

async function readCounters(executor: DbExecutor, sessionId: string): Promise<CounterRow | undefined> {
  const row = await executor.get<CounterRow>('SELECT next_id, next_seq FROM sessions WHERE session_id = ?', sessionId);
  return row === undefined ? undefined : { next_id: Number(row.next_id), next_seq: Number(row.next_seq) };
}
