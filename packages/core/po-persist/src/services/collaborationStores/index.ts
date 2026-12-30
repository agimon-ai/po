import type { Storage } from '@agimon-ai/po-agent';
import { fromSqliteDatabase, type DbConnection, type DbExecutor } from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';
import { Effect, Schema } from 'effect';

import { CollaborationStoreError, type CollaborationStoreErrorCode as Code } from '../../dataTypes/persistErrors';
import { createSqliteSchema } from '../sqliteStorage/schema';

// Structural peers of the host's Effect services. Persistence cannot depend on po-core.
type Access = {
  readonly sessionId: string;
  readonly actorId: string;
  readonly accessEpoch: number;
  /** Host-only live grant check. Never persisted or passed to a driver. */
  readonly current?: () => boolean;
};
type Journal = 'assistant' | 'people_only';
type Target = { journal: Journal; eventId: string };
type Address = Target & { recipientId: string; kind: 'mention' | 'reply' };
type Attention = {
  assistant: { eventId: string; actorId: string; createdAt: number }[];
  items: (Address & { mentionId: string; sequence: number; createdAt: number; acked?: boolean })[];
  marks: { actorId: string; journal: Journal; sequence: number }[];
};
type Doc = {
  readonly state: 'on' | 'pending-off' | 'off';
  readonly revision: number;
  readonly heldIds: readonly string[];
};
type Event = {
  readonly sessionId: string;
  readonly actorId: string;
  readonly eventId: string;
  readonly sequence: number;
  readonly createdAt: number;
  readonly body: string;
  readonly attachmentIds: readonly string[];
  readonly clientRequestId: string;
  readonly payloadDigest: string;
  readonly receiptExpiresAt: number;
};
type Metadata = { readonly fileName: string; readonly mediaType: string; readonly byteLength: number };
type Stage = Metadata & { readonly destination: 'people_only'; readonly stagedId: string; readonly expiresAt: number };
type Attachment = Metadata & { readonly attachmentId: string; readonly actorId: string; readonly eventId: string };
function fail(code: Code): never {
  throw new CollaborationStoreError({ code });
}
function validate(doc: Doc): Doc {
  if (
    !['on', 'off', 'pending-off'].includes(doc.state) ||
    !Number.isSafeInteger(doc.revision) ||
    doc.revision < 0 ||
    !Array.isArray(doc.heldIds) ||
    doc.heldIds.some((id) => typeof id !== 'string' || !id)
  )
    fail('unavailable');
  return doc;
}
type RecordRow = { record: string };
function parse<T>(row: RecordRow | undefined): T {
  if (!row) fail('not_found');
  return JSON.parse(row.record) as T;
}
const encode = Schema.encodeSync(Schema.Uint8ArrayFromBase64);
const decode = Schema.decodeSync(Schema.Uint8ArrayFromBase64);

export type CollaborationStores = ReturnType<typeof createCollaborationStores>;
export type AttentionReader = {
  current: CollaborationStores['epochs']['current'];
  list: CollaborationStores['attention']['list'];
};

/** Read-only sessions expose no writer, journal or attachment capability. */
export function attentionReaderFor(storage: Storage, sessionId: string): AttentionReader | undefined {
  if ('attentionReader' in storage && typeof storage.attentionReader === 'function')
    return storage.attentionReader(sessionId);
  return undefined;
}

export function collaborationStoresFor(storage: Storage, sessionId: string): CollaborationStores | undefined {
  if ('collaborationStores' in storage && typeof storage.collaborationStores === 'function')
    return storage.collaborationStores(sessionId);
  return undefined;
}

/** Bind an already migrated, single-session SQLite database/DO slot or a shared PostgreSQL connection. */
export function createCollaborationStores(
  database: DbConnection | SqliteDatabase,
  sessionId: string,
  prefix?: string,
  guard?: (tx: DbExecutor, write: boolean) => void | Promise<void>,
) {
  const db = 'dialect' in database ? database : fromSqliteDatabase(database);
  const pg = db.dialect === 'postgres';
  if ((!pg && db.dialect !== 'sqlite') || (pg && prefix)) throw new Error('Invalid collaboration database');
  const t = createSqliteSchema(prefix).tables;
  const where = pg ? 'session_id = ?' : '1 = 1';
  const columns = pg ? 'session_id, ' : '';
  const values = pg ? '?, ' : '';
  const args = pg ? [sessionId] : [];
  function transaction<A>(id: string, write: boolean, operation: (tx: DbExecutor) => Promise<A>) {
    return Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          if (id !== sessionId) fail('forbidden');
          await guard?.(tx, write);
          // Force concurrent writers onto a fresh serializable snapshot before checking
          // grants, allocating journal sequences or merging the participation document.
          if (pg && write) await tx.run('UPDATE sessions SET next_seq = next_seq WHERE session_id = ?', sessionId);
          return operation(tx);
        }),
      catch: (error) =>
        error instanceof CollaborationStoreError ? error : new CollaborationStoreError({ code: 'unavailable' }),
    });
  }
  async function epoch(tx: DbExecutor, actor: string) {
    const row = await tx.get<{ access_epoch: number }>(
      `SELECT access_epoch FROM ${t.accessEpochs} WHERE ${where} AND actor_id = ?`,
      ...args,
      actor,
    );
    return Number(row?.access_epoch ?? 0);
  }
  function assertCurrent(access: Access) {
    if (access.current && access.current() !== true) fail('access_revoked');
  }
  function authorized<A>(access: Access, write: boolean, operation: (tx: DbExecutor) => Promise<A>) {
    return transaction(access.sessionId, write, async (tx) => {
      assertCurrent(access);
      if ((await epoch(tx, access.actorId)) !== access.accessEpoch) fail('access_revoked');
      const result = await operation(tx);
      assertCurrent(access);
      return result;
    });
  }
  const epochs = {
    current: (id: string, actor: string) => transaction(id, false, (tx) => epoch(tx, actor)),
    check: (access: Access) => authorized(access, false, async () => {}),
    advance: (id: string, actor: string) =>
      transaction(id, true, async (tx) => {
        await tx.run(
          `INSERT INTO ${t.accessEpochs} (${columns}actor_id, access_epoch) VALUES (${values}?, 1) ON CONFLICT (${columns}actor_id) DO UPDATE SET access_epoch = ${t.accessEpochs}.access_epoch + 1`,
          ...args,
          actor,
        );
        return epoch(tx, actor);
      }),
  };
  async function stored(tx: DbExecutor): Promise<Doc & { attention?: Attention }> {
    const row = await tx.get<RecordRow & { revision: number; state: string }>(
      `SELECT state,revision,record FROM ${t.assistantParticipation} WHERE ${where}`,
      ...args,
    );
    if (!row) return { state: 'on', revision: 0, heldIds: [] };
    const doc = validate(parse<Doc>(row));
    if (doc.state !== row.state || doc.revision !== Number(row.revision)) fail('unavailable');
    return doc;
  }
  async function read(tx: DbExecutor): Promise<Doc> {
    const { state, revision, heldIds } = await stored(tx);
    return { state, revision, heldIds };
  }
  // Share only the private JSON envelope, not the participation view or revision.
  async function writeRecord(tx: DbExecutor, previous: Doc, doc: Doc, attention?: Attention) {
    const key = pg ? 'session_id' : 'singleton';
    const changed = await tx.runCounted(
      `INSERT INTO ${t.assistantParticipation} (${key},state,revision,record) VALUES (?,?,?,?) ON CONFLICT (${key}) DO UPDATE SET state=excluded.state, revision=excluded.revision, record=excluded.record WHERE ${t.assistantParticipation}.revision=?`,
      pg ? sessionId : 1,
      doc.state,
      doc.revision,
      JSON.stringify({ ...doc, attention }),
      previous.revision,
    );
    if (changed !== 1) fail('conflict');
  }
  async function save(tx: DbExecutor, previous: Doc, state: Doc['state'], heldIds: readonly string[]) {
    const doc = validate({ state, revision: previous.revision + 1, heldIds: [...heldIds] });
    await writeRecord(tx, previous, doc, (await stored(tx)).attention);
    return doc;
  }
  const participation = {
    readInternal: () => transaction(sessionId, false, read),
    read: (access: Access) => authorized(access, false, read),
    compareAndSet: (access: Access, expectedRevision: number, state: Doc['state'], heldIds?: readonly string[]) =>
      authorized(access, true, async (tx) => {
        const doc = await read(tx);
        if (doc.revision !== expectedRevision) fail('conflict');
        return save(tx, doc, state, heldIds ?? doc.heldIds);
      }),
    finishDrainInternal: (revision: number) =>
      transaction(sessionId, true, async (tx) => {
        const doc = await read(tx);
        if (doc.revision !== revision || doc.state !== 'pending-off') fail('conflict');
        return save(tx, doc, 'off', doc.heldIds);
      }),
    holdInternal: (ids: readonly string[]) =>
      transaction(sessionId, true, async (tx) => {
        const doc = await read(tx);
        const merged = [...new Set([...doc.heldIds, ...ids])];
        return merged.length === doc.heldIds.length ? doc : save(tx, doc, doc.state, merged);
      }),
  };
  async function removeStage(tx: DbExecutor, access: Access, id: string) {
    const count = await tx.runCounted(
      `DELETE FROM ${t.humanAttachmentStaging} WHERE ${where} AND actor_id=? AND staged_id=?`,
      ...args,
      access.actorId,
      id,
    );
    if (!count) fail('not_found');
  }
  const staging = {
    stage: (
      access: Access,
      upload: Pick<Stage, 'destination' | 'fileName' | 'mediaType'> & { readonly bytes: Uint8Array },
    ) =>
      authorized(access, true, async (tx) => {
        if (upload.destination !== 'people_only') fail('forbidden');
        const stage: Stage = {
          stagedId: crypto.randomUUID(),
          fileName: upload.fileName,
          mediaType: upload.mediaType,
          byteLength: upload.bytes.byteLength,
          destination: upload.destination,
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        };
        // Inline private content in the isolated record so publication and cleanup
        // roll back with the journal. No assistant-visible filesystem or blob URL.
        await tx.run(
          `INSERT INTO ${t.humanAttachmentStaging} (${columns}staged_id,actor_id,blob_key,expires_at,record) VALUES (${values}?,?,?,?,?)`,
          ...args,
          stage.stagedId,
          access.actorId,
          crypto.randomUUID(),
          stage.expiresAt,
          JSON.stringify({ ...stage, accessEpoch: access.accessEpoch, content: encode(upload.bytes) }),
        );
        return stage;
      }),
    cancel: (access: Access, id: string) => authorized(access, true, (tx) => removeStage(tx, access, id)),
    purgeExpired: (id: string, now: number) =>
      transaction(id, true, (tx) =>
        tx.runCounted(`DELETE FROM ${t.humanAttachmentStaging} WHERE ${where} AND expires_at<=?`, ...args, now),
      ),
  };
  async function promote(tx: DbExecutor, access: Access, id: string, eventId: string, now: number) {
    const row = await tx.get<RecordRow & { blob_key: string }>(
      `SELECT record,blob_key FROM ${t.humanAttachmentStaging} WHERE ${where} AND actor_id=? AND staged_id=?`,
      ...args,
      access.actorId,
      id,
    );
    if (!row) fail('not_found');
    const stage = parse<Stage & { accessEpoch: number; content: string }>(row);
    if (stage.destination !== 'people_only' || stage.accessEpoch !== access.accessEpoch) fail('forbidden');
    if (stage.expiresAt <= now) fail('expired');
    const metadata: Attachment = {
      attachmentId: crypto.randomUUID(),
      actorId: access.actorId,
      eventId,
      fileName: stage.fileName,
      mediaType: stage.mediaType,
      byteLength: stage.byteLength,
    };
    await removeStage(tx, access, id);
    await tx.run(
      `INSERT INTO ${t.humanAttachments} (${columns}attachment_id,event_id,actor_id,blob_key,record) VALUES (${values}?,?,?,?,?)`,
      ...args,
      metadata.attachmentId,
      eventId,
      access.actorId,
      row.blob_key,
      JSON.stringify({ metadata, content: stage.content }),
    );
    return metadata.attachmentId;
  }
  type Message = Pick<Event, 'body' | 'clientRequestId' | 'payloadDigest'> & {
    readonly stagedIds: readonly string[];
    readonly expiresAt: number;
  };
  function byRequest(tx: DbExecutor, actorId: string, clientRequestId: string) {
    const request = pg ? "record::json ->> 'clientRequestId'" : "json_extract(record,'$.clientRequestId')";
    return tx.get<RecordRow>(
      `SELECT record FROM ${t.peopleJournal} WHERE ${where} AND actor_id=? AND ${request}=?`,
      ...args,
      actorId,
      clientRequestId,
    );
  }
  const journal = {
    receipt: (access: Access, clientRequestId: string) =>
      authorized(access, false, async (tx) => {
        const row = await byRequest(tx, access.actorId, clientRequestId);
        if (!row) return undefined;
        const { eventId, receiptExpiresAt } = parse<Event>(row);
        return { eventId, expiresAt: receiptExpiresAt };
      }),
    append: (access: Access, message: Message) =>
      authorized(access, true, async (tx) => {
        const now = Date.now();
        if (!Number.isSafeInteger(message.expiresAt) || message.expiresAt <= now || message.expiresAt > now + 86400000)
          fail('expired');
        const previous = await byRequest(tx, access.actorId, message.clientRequestId);
        if (previous) {
          const event = parse<Event>(previous);
          if (event.payloadDigest !== message.payloadDigest) fail('conflict');
          return event;
        }
        const last = await tx.get<{ seq: number }>(
          `SELECT COALESCE(MAX(sequence),0) AS seq FROM ${t.peopleJournal} WHERE ${where}`,
          ...args,
        );
        const eventId = crypto.randomUUID();
        const createdAt = Date.now();
        const attachmentIds: string[] = [];
        for (const id of message.stagedIds) attachmentIds.push(await promote(tx, access, id, eventId, createdAt));
        const event: Event = {
          sessionId,
          eventId,
          createdAt,
          actorId: access.actorId,
          body: message.body,
          sequence: Number(last?.seq ?? 0) + 1,
          attachmentIds,
          clientRequestId: message.clientRequestId,
          payloadDigest: message.payloadDigest,
          receiptExpiresAt: message.expiresAt,
        };
        await tx.run(
          `INSERT INTO ${t.peopleJournal} (${columns}event_id,sequence,actor_id,body,created_at,record) VALUES (${values}?,?,?,?,?,?)`,
          ...args,
          eventId,
          event.sequence,
          event.actorId,
          event.body,
          createdAt,
          JSON.stringify(event),
        );
        return event;
      }),
    page: (access: Access, options: { readonly beforeSequence?: number; readonly limit: number }) =>
      authorized(access, false, async (tx) => {
        if (!Number.isSafeInteger(options.limit) || options.limit < 0) fail('forbidden');
        const rows = await tx.all<RecordRow>(
          `SELECT record FROM ${t.peopleJournal} WHERE ${where} AND sequence<? ORDER BY sequence DESC LIMIT ?`,
          ...args,
          options.beforeSequence ?? Number.MAX_SAFE_INTEGER,
          options.limit,
        );
        return rows.map((row) => parse<Event>(row));
      }),
    get: (access: Access, id: string) =>
      authorized(access, false, async (tx) =>
        parse<Event>(
          await tx.get<RecordRow>(`SELECT record FROM ${t.peopleJournal} WHERE ${where} AND event_id=?`, ...args, id),
        ),
      ),
  };
  const attachments = {
    list: (access: Access, id: string) =>
      authorized(access, false, async (tx) => {
        const rows = await tx.all<RecordRow>(
          `SELECT record FROM ${t.humanAttachments} WHERE ${where} AND event_id=?`,
          ...args,
          id,
        );
        return rows.map((row) => parse<{ metadata: Attachment }>(row).metadata);
      }),
    read: (access: Access, id: string) =>
      authorized(access, false, async (tx) => {
        const row = await tx.get<RecordRow>(
          `SELECT record FROM ${t.humanAttachments} WHERE ${where} AND attachment_id=?`,
          ...args,
          id,
        );
        const { metadata, content } = parse<{ metadata: Attachment; content: string }>(row);
        return { ...metadata, bytes: decode(content) };
      }),
  };
  function withAttention<A>(access: Access, write: boolean, op: (tx: DbExecutor, state: Attention) => Promise<A>) {
    return authorized(access, write, async (tx) => {
      const doc = await stored(tx);
      const state = doc.attention ?? { assistant: [], items: [], marks: [] };
      const result = await op(tx, state);
      if (write) await writeRecord(tx, doc, doc, state);
      return result;
    });
  }
  async function source(tx: DbExecutor, state: Attention, target: Target) {
    if (target.journal === 'assistant') {
      const index = state.assistant.findIndex((item) => item.eventId === target.eventId);
      if (index < 0) fail('not_found');
      return { ...state.assistant[index]!, sequence: index + 1 };
    }
    if (target.journal !== 'people_only') fail('forbidden');
    return parse<Event>(
      await tx.get<RecordRow>(
        `SELECT record FROM ${t.peopleJournal} WHERE ${where} AND event_id=?`,
        ...args,
        target.eventId,
      ),
    );
  }
  const attention = {
    author: (access: Access, target: Target) =>
      withAttention(access, false, async (tx, state) => (await source(tx, state, target)).actorId),
    record: (access: Access, target: Address) =>
      withAttention(access, true, async (tx, state) => {
        const { journal, eventId, recipientId, kind } = target;
        // Host registers an admitted receipt before placement. Never infer an actor from a profile ID.
        if (journal === 'assistant' && !state.assistant.some((i) => i.eventId === eventId))
          state.assistant.push({ eventId, actorId: access.actorId, createdAt: Date.now() });
        const event = await source(tx, state, target);
        if (event.actorId !== access.actorId) fail('forbidden');
        if (
          recipientId === access.actorId ||
          state.items.some((i) => i.eventId === eventId && i.journal === journal && i.recipientId === recipientId)
        )
          return;
        state.items.push({
          journal,
          eventId,
          recipientId,
          kind,
          mentionId: crypto.randomUUID(),
          sequence: event.sequence,
          createdAt: event.createdAt,
        });
      }),
    list: (access: Access) =>
      withAttention(access, false, async (_, state) =>
        state.items
          .filter(
            (i) =>
              i.recipientId === access.actorId &&
              !i.acked &&
              !state.marks.some(
                (m) => m.actorId === access.actorId && m.journal === i.journal && m.sequence >= i.sequence,
              ),
          )
          .map(({ kind, eventId, mentionId, createdAt }) => ({ kind, messageId: eventId, mentionId, createdAt }))
          .sort((a, b) => b.createdAt - a.createdAt),
      ),
    ackMention: (access: Access, { mentionId }: { mentionId: string }) =>
      withAttention(access, true, async (_, state) => {
        const item = state.items.find((i) => i.recipientId === access.actorId && i.mentionId === mentionId);
        if (!item) fail('not_found');
        item.acked = true;
        return { ok: true as const };
      }),
    updateReadWatermark: (access: Access, { journal, sequence }: { journal: Journal; sequence: number }) =>
      withAttention(access, true, async (tx, state) => {
        if (!Number.isSafeInteger(sequence) || sequence < 0) fail('forbidden');
        const last =
          journal === 'assistant'
            ? state.assistant.length
            : Number(
                (
                  await tx.get<{ seq: number }>(
                    `SELECT COALESCE(MAX(sequence),0) AS seq FROM ${t.peopleJournal} WHERE ${where}`,
                    ...args,
                  )
                )?.seq ?? 0,
              );
        if (sequence > last) fail('not_found');
        const mark = state.marks.find((m) => m.actorId === access.actorId && m.journal === journal);
        if (mark) mark.sequence = Math.max(mark.sequence, sequence);
        else state.marks.push({ actorId: access.actorId, journal, sequence });
        return { ok: true as const };
      }),
    lookupMessageWindow: (access: Access, target: Target & { limit: number }) =>
      withAttention(access, false, async (tx, state) => {
        const { journal, limit } = target;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('forbidden');
        const event = await source(tx, state, target);
        const start = Math.max(1, event.sequence - Math.floor(limit / 2));
        if (journal === 'assistant')
          return { journal, eventIds: state.assistant.slice(start - 1, start - 1 + limit).map((i) => i.eventId) };
        const rows = await tx.all<{ event_id: string }>(
          `SELECT event_id FROM ${t.peopleJournal} WHERE ${where} AND sequence>=? ORDER BY sequence LIMIT ?`,
          ...args,
          start,
          limit,
        );
        return { journal, eventIds: rows.map((row) => row.event_id) };
      }),
  };
  return { epochs, participation, journal, staging, attachments, attention };
}
