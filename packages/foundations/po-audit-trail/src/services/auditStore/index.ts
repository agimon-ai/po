import {
  PO_AUDIT_STORE_CONTRACT,
  type AuditAction,
  type AuditActorRef,
  type AuditEntry,
  type AuditHistoryPage,
  type AuditResourceRef,
  type AuditStore,
  type AuditStoreMutation,
  type AuditStoreQuery,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { usePoDb, type ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { AuditStoreOperationError } from '../../dataTypes/AuditStoreOperationError';
import {
  DEFAULT_AUDIT_RETENTION_DAYS,
  pruneExpiredAuditEntries,
  removeAuditTrailSession,
  type AuditRetentionOptions,
  type AuditRetentionResult,
} from '../auditRetention';
import { createBatchWriter, recoverStaged, type RunBatch } from './batch';
import type { AuditTrailModel } from './model';
import { queries } from './queries';
import { createRecentCache } from './recent';

export const AUDIT_TRAIL_OWNER_PACKAGE = '@agimon-ai/po-audit-trail';
export const DEFAULT_AUDIT_HISTORY_LIMIT = 10;
export const MAX_AUDIT_HISTORY_LIMIT = 50;

const VALID_ACTIONS: readonly AuditAction[] = [
  'create',
  'update',
  'delete',
  'move',
  'copy',
  'trash',
  'restore',
  'cancel',
];

const RELATIVE_FILE_KINDS: readonly string[] = ['workspace.file', 'artifact.file', 'host.artifact', 'space.file'];

const LIMITS = {
  partition: 256,
  mutationKey: 256,
  entryId: 256,
  producer: 128,
  kind: 64,
  scope: 256,
  resourceId: 512,
  actorField: 256,
  ref: 128,
} as const;

interface CursorPayload {
  readonly v: 1;
  readonly p: string;
  readonly k: string;
  readonly s: string;
  readonly id: string;
  readonly t: number;
  readonly e: string;
}

interface JoinedEntryRow {
  readonly entry_id: string;
  readonly action: AuditAction;
  readonly producer: string;
  readonly occurred_at: number | string;
  readonly revision_ref: string | null;
  readonly turn_ref: string | null;
  readonly prev_kind: string | null;
  readonly prev_scope: string | null;
  readonly prev_key: string | null;
  readonly actor_kind: AuditActorRef['kind'];
  readonly actor_anonymized: number;
  readonly session_id: string | null;
  readonly parent_session_id: string | null;
  readonly run_id: string | null;
  readonly agent_ref: string | null;
  readonly profile_ref: string | null;
  readonly trusted: number | null;
  readonly human_profile_id: string | null;
  readonly system_service: string | null;
}

function assertBoundedString(value: string, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Audit ${label} must be a non-empty string.`);
  }
  if (value.length > maxLength) {
    throw new Error(`Audit ${label} exceeds maximum length of ${maxLength}.`);
  }
  if (value.includes('\0')) {
    throw new Error(`Audit ${label} must not contain NUL bytes.`);
  }
  return value;
}

function optionalBoundedString(value: string | undefined, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === '') return undefined;
  return assertBoundedString(value, label, maxLength);
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/u.test(value);
}

function validateResource(resource: AuditResourceRef, label: string): AuditResourceRef {
  const kind = assertBoundedString(resource.kind, `${label}.kind`, LIMITS.kind);
  const scope = assertBoundedString(resource.scope, `${label}.scope`, LIMITS.scope);
  const id = assertBoundedString(resource.id, `${label}.id`, LIMITS.resourceId);
  if (RELATIVE_FILE_KINDS.includes(kind) && isAbsolutePath(id)) {
    throw new Error(`Audit ${label}.id must be a relative path for ${kind}.`);
  }
  return { kind, scope, id };
}

function validateActor(actor: AuditActorRef): AuditActorRef {
  switch (actor.kind) {
    case 'assistant': {
      const sessionId = assertBoundedString(actor.sessionId, 'actor.sessionId', LIMITS.actorField);
      const parentSessionId = optionalBoundedString(actor.parentSessionId, 'actor.parentSessionId', LIMITS.actorField);
      const runId = optionalBoundedString(actor.runId, 'actor.runId', LIMITS.actorField);
      const agent = optionalBoundedString(actor.agent, 'actor.agent', LIMITS.actorField);
      const profileRef = optionalBoundedString(actor.profileRef, 'actor.profileRef', LIMITS.actorField);
      const { trusted } = actor;
      return {
        kind: 'assistant',
        sessionId,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(profileRef !== undefined ? { profileRef } : {}),
        ...(typeof trusted === 'boolean' ? { trusted } : {}),
      };
    }
    case 'human':
      return {
        kind: 'human',
        profileId: assertBoundedString(actor.profileId, 'actor.profileId', LIMITS.actorField),
      };
    case 'system':
      return {
        kind: 'system',
        service: assertBoundedString(actor.service, 'actor.service', LIMITS.actorField),
      };
    case 'unknown':
      return { kind: 'unknown' };
    default:
      throw new Error('Audit actor kind is invalid.');
  }
}

function validateMutation(input: AuditStoreMutation): {
  readonly partition: string;
  readonly mutationKey: string;
  readonly entryId: string;
  readonly resource: AuditResourceRef;
  readonly previousResource?: AuditResourceRef;
  readonly actor: AuditActorRef;
  readonly action: AuditAction;
  readonly producer: string;
  readonly occurredAt: number;
  readonly revisionRef?: string;
  readonly turnRef?: string;
} {
  const partition = assertBoundedString(input.partition, 'partition', LIMITS.partition);
  const mutationKey = assertBoundedString(input.mutationKey, 'mutationKey', LIMITS.mutationKey);
  const entryId = assertBoundedString(input.entryId, 'entryId', LIMITS.entryId);
  const producer = assertBoundedString(input.producer, 'producer', LIMITS.producer);
  const { action, occurredAt } = input;
  if (!VALID_ACTIONS.includes(action)) {
    throw new Error(`Audit action is invalid: ${String(action)}.`);
  }
  if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
    throw new Error('Audit occurredAt must be a non-negative integer timestamp.');
  }
  const resource = validateResource(input.resource, 'resource');
  const previousResource = input.previousResource
    ? validateResource(input.previousResource, 'previousResource')
    : undefined;
  const actor = validateActor(input.actor);
  const revisionRef = optionalBoundedString(input.revisionRef, 'revisionRef', LIMITS.ref);
  const turnRef = optionalBoundedString(input.turnRef, 'turnRef', LIMITS.ref);
  return {
    partition,
    mutationKey,
    entryId,
    resource,
    ...(previousResource ? { previousResource } : {}),
    actor,
    action,
    producer,
    occurredAt,
    ...(revisionRef !== undefined ? { revisionRef } : {}),
    ...(turnRef !== undefined ? { turnRef } : {}),
  };
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function fromBase64Url(value: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return undefined;
  try {
    const padded = value.replace(/-/gu, '+').replace(/_/gu, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

export function encodeAuditCursor(
  partition: string,
  resource: AuditResourceRef,
  entry: Pick<AuditEntry, 'occurredAt' | 'entryId'>,
): string {
  const payload: CursorPayload = {
    v: 1,
    p: partition,
    k: resource.kind,
    s: resource.scope,
    id: resource.id,
    t: entry.occurredAt,
    e: entry.entryId,
  };
  return toBase64Url(JSON.stringify(payload));
}

export function decodeAuditCursor(
  cursor: string,
  partition: string,
  resource: AuditResourceRef,
): { readonly occurredAt: number; readonly entryId: string } | undefined {
  const raw = fromBase64Url(cursor);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<CursorPayload>;
    if (
      parsed.v !== 1 ||
      parsed.p !== partition ||
      parsed.k !== resource.kind ||
      parsed.s !== resource.scope ||
      parsed.id !== resource.id ||
      typeof parsed.t !== 'number' ||
      !Number.isSafeInteger(parsed.t) ||
      parsed.t < 0 ||
      typeof parsed.e !== 'string' ||
      parsed.e.length === 0
    ) {
      return undefined;
    }
    return { occurredAt: parsed.t, entryId: parsed.e };
  } catch {
    return undefined;
  }
}

function canonicalActor(actor: AuditActorRef): string {
  return actor.kind === 'assistant'
    ? JSON.stringify([
        'assistant',
        actor.sessionId,
        actor.parentSessionId ?? null,
        actor.runId ?? null,
        actor.agent ?? null,
        actor.profileRef ?? null,
        actor.trusted ?? null,
      ])
    : actor.kind === 'human'
      ? JSON.stringify(['human', actor.profileId])
      : actor.kind === 'system'
        ? JSON.stringify(['system', actor.service])
        : JSON.stringify(['unknown']);
}

async function computeActorHash(canonical: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function privateSession(ref: AuditResourceRef) {
  if (ref.kind === 'artifact.file') return ref.scope;
  if (ref.kind === 'calendar.event') {
    const id = /^(?:host:[^:]+:)?session:[^:]+:([^:]+)$/u.exec(ref.scope)?.[1];
    if (id) return decodeURIComponent(id);
  }
  return undefined;
}

async function upsertResource(
  tx: ScopedPoDbTransaction,
  partition: string,
  resource: AuditResourceRef,
  createdAt: number,
): Promise<string> {
  const candidateId = globalThis.crypto.randomUUID();
  const inserted = await queries(tx)
    .insertResources({
      resource_id: candidateId,
      partition: partition,
      kind: resource.kind,
      scope: resource.scope,
      resource_key: resource.id,
      created_at: createdAt,
    })
    .returning()
    .then((rows) => rows[0]);
  if (inserted) return inserted.resource_id;
  const existing = await queries(tx)
    .selectResources()
    .where(
      sql`partition = ${partition} AND kind = ${resource.kind} AND scope = ${resource.scope} AND resource_key = ${resource.id}`,
    )
    .then((rows) => rows[0]);
  if (!existing) throw new Error('Failed to resolve audit resource row.');
  return existing.resource_id;
}

async function upsertActor(
  tx: ScopedPoDbTransaction,
  partition: string,
  actor: AuditActorRef,
  actorHash: string,
  createdAt: number,
): Promise<string> {
  const candidateId = globalThis.crypto.randomUUID();
  const isAssistant = actor.kind === 'assistant';
  const inserted = await queries(tx)
    .insertActors({
      actor_id: candidateId,
      partition: partition,
      actor_kind: actor.kind,
      actor_hash: actorHash,
      session_id: isAssistant ? actor.sessionId : null,
      parent_session_id: isAssistant ? (actor.parentSessionId ?? null) : null,
      run_id: isAssistant ? (actor.runId ?? null) : null,
      agent_ref: isAssistant ? (actor.agent ?? null) : null,
      profile_ref: isAssistant ? (actor.profileRef ?? null) : null,
      trusted: isAssistant && actor.trusted !== undefined ? (actor.trusted ? 1 : 0) : null,
      human_profile_id: actor.kind === 'human' ? actor.profileId : null,
      system_service: actor.kind === 'system' ? actor.service : null,
      anonymized: 0,
      created_at: createdAt,
    })
    .returning()
    .then((rows) => rows[0]);
  if (inserted) return inserted.actor_id;
  const existing = await queries(tx)
    .selectActors()
    .where(sql`partition = ${partition} AND actor_hash = ${actorHash}`)
    .then((rows) => rows[0]);
  if (!existing) throw new Error('Failed to resolve audit actor row.');
  return existing.actor_id;
}

function hydrateActor(row: JoinedEntryRow): AuditActorRef {
  if (row.actor_anonymized !== 0 || row.actor_kind === 'unknown') {
    return { kind: 'unknown' };
  }
  if (row.actor_kind === 'assistant' && row.session_id !== null) {
    return {
      kind: 'assistant',
      sessionId: row.session_id,
      ...(row.parent_session_id !== null ? { parentSessionId: row.parent_session_id } : {}),
      ...(row.run_id !== null ? { runId: row.run_id } : {}),
      ...(row.agent_ref !== null ? { agent: row.agent_ref } : {}),
      ...(row.profile_ref !== null ? { profileRef: row.profile_ref } : {}),
      ...(row.trusted !== null ? { trusted: row.trusted !== 0 } : {}),
    };
  }
  if (row.actor_kind === 'human' && row.human_profile_id !== null) {
    return { kind: 'human', profileId: row.human_profile_id };
  }
  if (row.actor_kind === 'system' && row.system_service !== null) {
    return { kind: 'system', service: row.system_service };
  }
  return { kind: 'unknown' };
}

function hydrateEntry(row: JoinedEntryRow, resource: AuditResourceRef): AuditEntry {
  return {
    entryId: row.entry_id,
    resource: { ...resource },
    ...(row.prev_kind !== null && row.prev_scope !== null && row.prev_key !== null
      ? {
          previousResource: {
            kind: row.prev_kind,
            scope: row.prev_scope,
            id: row.prev_key,
          },
        }
      : {}),
    actor: hydrateActor(row),
    action: row.action,
    producer: row.producer,
    occurredAt: Number(row.occurred_at),
    ...(row.revision_ref !== null ? { revisionRef: row.revision_ref } : {}),
    ...(row.turn_ref !== null ? { turnRef: row.turn_ref } : {}),
  };
}

export interface AuditStoreHandle extends AuditStore {
  pruneExpired(options?: AuditRetentionOptions): Promise<AuditRetentionResult>;
}

export interface CreateAuditStoreOptions {
  readonly retentionDays?: number;
}

// Validated strings cannot contain NUL and optional empty fields are normalized away.
// Keep the persisted hash format unchanged, but serialize each distinct actor only on a miss.
function actorKey(actor: AuditActorRef) {
  switch (actor.kind) {
    case 'assistant':
      return [
        actor.kind,
        actor.sessionId,
        actor.parentSessionId,
        actor.runId,
        actor.agent,
        actor.profileRef,
        actor.trusted,
      ].join('\0');
    case 'human':
      return 'human\0' + actor.profileId;
    case 'system':
      return 'system\0' + actor.service;
    case 'unknown':
      return 'unknown';
  }
}

/** Resolve a whole window with one indexed query, then insert its entries together. */
function createWriter(onFenced?: () => void) {
  let lastActor: { key: string; hash: string } | undefined;
  return async (tx: ScopedPoDbTransaction, inputs: readonly AuditStoreMutation[]) => {
    if (!inputs.length) return;
    const hashes = new Map<string, Promise<string>>();
    const keys = inputs.map(({ actor }) => actorKey(actor));
    const actors = await Promise.all(
      keys.map((key, i) => {
        if (lastActor?.key === key) return Promise.resolve(lastActor.hash);
        let hash = hashes.get(key);
        if (!hash) {
          hash = computeActorHash(canonicalActor(inputs[i]!.actor));
          hashes.set(key, hash);
        }
        return hash;
      }),
    );
    lastActor = { key: keys[0]!, hash: actors[0]! };
    const args = inputs.map(({ partition, resource, previousResource, actor }, i) => [
      String(i),
      partition,
      resource.kind,
      resource.scope,
      resource.id,
      actors[i]!,
      previousResource ? (privateSession(previousResource) ?? null) : null,
      actor.kind === 'assistant' ? actor.sessionId : null,
      actor.kind === 'assistant' ? (actor.parentSessionId ?? null) : null,
      privateSession(resource) ?? null,
    ]);
    const refs = await queries(tx).rows<{
      idx: string;
      resource_id: string | null;
      actor_id: string | null;
      previous_purged: number;
    }>(sql`WITH incoming(idx,p,k,s,r,h,previous_id,session_ref,parent_ref,owner_ref) AS (VALUES ${sql.join(
      args.map((row) => sql`${row}`),
      sql`,`,
    )}) SELECT i.idx, r.resource_id, a.actor_id,
        CASE WHEN EXISTS(SELECT 1 FROM ${queries(tx).tables.purged_sessions} WHERE session_id=i.previous_id) THEN 1 ELSE 0 END AS previous_purged
       FROM incoming i
       LEFT JOIN ${queries(tx).tables.resources} r ON r.partition=i.p AND r.kind=i.k AND r.scope=i.s AND r.resource_key=i.r
       LEFT JOIN ${queries(tx).tables.actors} a ON a.partition=i.p AND a.actor_hash=i.h
       WHERE NOT EXISTS(SELECT 1 FROM ${queries(tx).tables.purged_sessions} WHERE session_id IN (i.session_ref,i.parent_ref,i.owner_ref))
       ORDER BY CAST(i.idx AS INTEGER)`);
    // Another host may have purged a session since admission. Drop optimistic hints on rejection.
    if (refs.length !== inputs.length) onFenced?.();
    const resources = new Map<string, string>();
    const actorIds = new Map<string, string>();
    const values: AuditTrailModel['sqlite']['entries']['$inferInsert'][] = [];
    for (const row of refs) {
      const i = Number(row.idx);
      const input = inputs[i]!;
      const { partition, resource, previousResource, actor, occurredAt } = input;
      const resolve = async (ref: AuditResourceRef) => {
        const key = [partition, ref.kind, ref.scope, ref.id].join('\0');
        const id = resources.get(key) ?? (await upsertResource(tx, partition, ref, occurredAt));
        resources.set(key, id);
        return id;
      };
      const resourceId = row.resource_id ?? (await resolve(resource));
      const previousId = previousResource && !row.previous_purged ? await resolve(previousResource) : null;
      const hash = actors[i]!;
      let actorId = row.actor_id;
      if (!actorId) {
        const key = partition + '\0' + hash;
        actorId = actorIds.get(key) ?? (await upsertActor(tx, partition, actor, hash, occurredAt));
        actorIds.set(key, actorId);
      }
      values.push({
        entry_id: input.entryId,
        partition,
        mutation_key: input.mutationKey,
        resource_id: resourceId,
        previous_resource_id: previousId,
        actor_id: actorId,
        action: input.action,
        producer: input.producer,
        occurred_at: occurredAt,
        revision_ref: input.revisionRef ?? null,
        turn_ref: input.turnRef ?? null,
      });
    }
    if (refs.length) await queries(tx).insertEntries(values);
  };
}

export function createAuditStore(
  namespace: ScopedPoDbNamespace,
  options: CreateAuditStoreOptions = {},
): AuditStoreHandle {
  const defaultRetentionDays = options.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS;
  const write = createWriter();
  return {
    async append(rawInput: AuditStoreMutation): Promise<void> {
      const input = validateMutation(rawInput);
      await namespace.transaction((tx) => write(tx, [input]));
    },
    async history(input: AuditStoreQuery): Promise<AuditHistoryPage> {
      const partition = assertBoundedString(input.partition, 'partition', LIMITS.partition);
      const resource = validateResource(input.resource, 'resource');
      const requestedLimit = Number.isInteger(input.limit) ? input.limit : DEFAULT_AUDIT_HISTORY_LIMIT;
      const limit = Math.min(Math.max(requestedLimit, 1), MAX_AUDIT_HISTORY_LIMIT);

      const cursor = input.cursor !== undefined ? decodeAuditCursor(input.cursor, partition, resource) : undefined;
      if (input.cursor !== undefined && cursor === undefined) {
        return { entries: [] };
      }

      const historyQuery = sql`SELECT
           e.entry_id, e.action, e.producer, e.occurred_at, e.revision_ref, e.turn_ref,
           pr.kind AS prev_kind, pr.scope AS prev_scope, pr.resource_key AS prev_key,
           a.actor_kind, a.anonymized AS actor_anonymized,
           a.session_id, a.parent_session_id, a.run_id, a.agent_ref,
           a.profile_ref, a.trusted, a.human_profile_id, a.system_service
         FROM ${queries(namespace).tables.entries} e
         LEFT JOIN ${queries(namespace).tables.resources} pr
           ON pr.partition = e.partition AND pr.resource_id = e.previous_resource_id
         JOIN ${queries(namespace).tables.actors} a
           ON a.partition = e.partition AND a.actor_id = e.actor_id
         WHERE e.partition = ${partition} AND e.resource_id = (
           SELECT resource_id FROM ${queries(namespace).tables.resources}
           WHERE partition = ${partition} AND kind = ${resource.kind} AND scope = ${resource.scope} AND resource_key = ${resource.id}
         )
         ${cursor ? sql`AND (e.occurred_at,e.entry_id)<(${cursor.occurredAt},${cursor.entryId})` : sql``}
         ORDER BY e.occurred_at DESC, e.entry_id DESC
         LIMIT ${limit + 1}`;
      const rows = await queries(namespace).rows<JoinedEntryRow>(historyQuery);
      const hasNext = rows.length > limit;
      const pageRows = hasNext ? rows.slice(0, limit) : rows;
      const entries = pageRows.map((row) => hydrateEntry(row, resource));
      const lastEntry = entries.at(-1);
      return {
        entries,
        ...(hasNext && lastEntry ? { cursor: encodeAuditCursor(partition, resource, lastEntry) } : {}),
      };
    },

    pruneExpired(retentionOptions: AuditRetentionOptions = {}): Promise<AuditRetentionResult> {
      return pruneExpiredAuditEntries(namespace, {
        retentionDays: defaultRetentionDays,
        ...retentionOptions,
      });
    },
  };
}

export function createBatchedAuditStore(
  namespace: ScopedPoDbNamespace,
  fork: RunBatch,
  options: CreateAuditStoreOptions = {},
) {
  const direct = createAuditStore(namespace, options);
  const memory = createRecentCache(fork);
  let nextCleanup = Date.now() + 3_600_000;
  let closed = false;
  function maintain(startup = false) {
    if (closed || (!startup && Date.now() < nextCleanup)) return;
    nextCleanup = Date.now() + 3_600_000;
    fork(
      Effect.tryPromise({
        try: () => direct.pruneExpired(),
        catch: (cause) => new AuditStoreOperationError({ cause }),
      }).pipe(
        Effect.tap(({ hasMore }) =>
          Effect.sync(() => {
            if (hasMore) nextCleanup = 0;
          }),
        ),
        Effect.asVoid,
        Effect.catch(() => Effect.logWarning('Audit retention deferred.')),
      ),
    );
  }
  const batch = createBatchWriter(
    namespace,
    validateMutation,
    privateSession,
    createWriter(() => memory.invalidate()),
    (input) => {
      if (RELATIVE_FILE_KINDS.includes(input.resource.kind)) memory.record(input);
    },
    fork,
    (fencesComplete) => {
      if (!fencesComplete) memory.invalidate();
      maintain();
    },
  );
  return {
    ...batch,
    invalidate: () => memory.invalidate(),
    maintain,
    async close() {
      closed = true;
      memory.invalidate();
      await batch.close();
      memory.invalidate();
    },
    async recent(input: AuditStoreQuery) {
      if (closed || !RELATIVE_FILE_KINDS.includes(input.resource.kind)) return { entries: [] };
      return memory.lookup(input, (query) => direct.history(query));
    },
    async history(input: AuditStoreQuery) {
      await batch.flush();
      return direct.history(input);
    },
    async pruneExpired(input?: AuditRetentionOptions) {
      await batch.flush();
      memory.invalidate();
      return direct.pruneExpired(input);
    },
  };
}

export interface BindAuditStoreOptions extends CreateAuditStoreOptions {
  readonly provideContract?: boolean;
}

/**
 * Binds the audit trail store to the host scope's `po/db` namespace and
 * publishes `PO_AUDIT_STORE_CONTRACT` while the database is ready.
 */
export function bindAuditStore(
  scope: PoServerScopeService,
  fork: RunBatch,
  options: BindAuditStoreOptions = {},
): () => AuditStoreHandle {
  const provideContract = options.provideContract ?? true;
  let current: ReturnType<typeof createBatchedAuditStore> | undefined;
  let reason = 'po/db pending';
  let generation = 0;

  usePoDb(scope, {
    async onSessionRemoved(sessionId, tx) {
      await recoverStaged(tx, validateMutation, createWriter());
      await current?.beforePurge(sessionId, tx);
      await removeAuditTrailSession(sessionId, tx);
      current?.invalidate();
    },
    async onBind(namespace) {
      const store = createBatchedAuditStore(namespace, fork, options);
      await store.recover();
      store.maintain(true);
      current = store;
      reason = 'po/db withdrawn';
      const token = ++generation;
      let release: (() => Promise<void>) | undefined;
      let closed = false;
      if (provideContract) {
        void scope
          .provide(PO_AUDIT_STORE_CONTRACT, store)
          .then((stop) => {
            if (closed || token !== generation) {
              void stop();
            } else {
              release = stop;
            }
          })
          .catch(() => {
            if (closed || token !== generation) return;
            current = undefined;
            reason = 'Audit store registration failed';
          });
      }
      return async () => {
        closed = true;
        if (token === generation) {
          current = undefined;
          reason = 'po/db withdrawn';
        }
        const stop = release;
        release = undefined;
        if (stop) await stop();
        await store.close();
      };
    },
    onUnavailable(message) {
      generation++;
      current = undefined;
      reason = message;
    },
  });

  return () => {
    if (!current) throw new Error(reason);
    return current;
  };
}
