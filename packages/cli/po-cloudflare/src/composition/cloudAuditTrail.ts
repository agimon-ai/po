// Audit trail on the cloud: one shared authority object (the self-hosted owner, or the org's network object)
// keeps compact reference-only history in SQLite; session objects forward bounded operations over RPC.
import type {
  AuditAction,
  AuditActorRef,
  AuditEntry,
  AuditHistoryPage,
  AuditResourceRef,
  AuditStore,
  AuditStoreMutation,
  AuditStoreQuery,
} from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, Exit } from 'effect';

import { DoDeadlines, setSlot } from './doDeadlines';

const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_ID_LENGTH = 256;
const MAX_PARTITION_LENGTH = 256;
const MAX_PRODUCER_LENGTH = 128;
const MAX_REF_LENGTH = 512;
const DEFAULT_PRUNE_BATCH = 200;

const ALLOWED_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  'create',
  'update',
  'delete',
  'move',
  'copy',
  'trash',
  'restore',
  'cancel',
]);

// Prefixed with cloud_ to avoid any schema collision with foundation audit_trail_* migrations.
export const AUDIT_TRAIL_TABLES = [
  'cloud_audit_trail_entries',
  'cloud_audit_trail_resources',
  'cloud_audit_trail_actors',
  'cloud_audit_trail_purged',
] as const;

/** The session object an audit trail RPC comes from. Hosted sessions carry their org and incarnation. */
export interface AuditCaller {
  org?: string;
  workspaceId: string;
  sessionId: string;
  orgIncarnation?: number;
}

/** Binding-only audit trail methods exposed by the authority Durable Object (owner or org network). */
export interface AuditAuthorityRpc {
  auditAppend(caller: AuditCaller, mutation: AuditStoreMutation): Promise<void>;
  auditHistory(caller: AuditCaller, query: AuditStoreQuery): Promise<AuditHistoryPage>;
  auditPurgeSession(caller: AuditCaller, sessionId: string): Promise<void>;
}

/** What the authority object provides to verify tenant, workspace, session, and membership on every call. */
export interface AuditAuthorityHost {
  storage: DurableObjectStorage;
  authorityId: string;
  /** When set (e.g. PoNetworkObject), callers must match this exact org. */
  expectedOrg?: string;
  /** Current org incarnation when tracked; missing or stale caller incarnations are rejected. */
  orgIncarnation?: () => number | undefined;
  /** True once the authority has been permanently tombstoned/purged. */
  isPurged?: () => boolean;
  resolveWorkspace(workspaceId: string): Promise<{ id: string; name: string } | undefined>;
  resolveSession(sessionId: string): Promise<{ sessionId: string; workspaceId: string; name: string } | undefined>;
  /** Rechecks live membership on every operation so revoked members are denied immediately. */
  verifyMembership?: (caller: AuditCaller) => Promise<boolean>;
  now?: () => number;
  retentionMs?: number;
  scheduleRetention?: () => Promise<void>;
}

export interface OpenAuditAuthority {
  append(caller: AuditCaller, mutation: AuditStoreMutation): Promise<void>;
  history(caller: AuditCaller, query: AuditStoreQuery): Promise<AuditHistoryPage>;
  purgeSession(caller: AuditCaller, sessionId: string): Promise<void>;
  purgeDirectorySession(workspaceId: string, sessionId: string): void;
  purgeAll(): void;
  pruneExpired(batchSize?: number): number;
}

// --- Validation & normalization helpers ---

function assertBoundedString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid audit ${field}.`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid audit ${field}.`);
    }
  }
  return value;
}

function optionalBoundedString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  return assertBoundedString(value, field, maxLength);
}

function validateResourceRef(input: unknown, field: string): AuditResourceRef {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`Invalid audit ${field}.`);
  }
  const ref = input as Record<string, unknown>;
  const kind = assertBoundedString(ref.kind, `${field}.kind`, MAX_PRODUCER_LENGTH);
  const scope = assertBoundedString(ref.scope, `${field}.scope`, MAX_ID_LENGTH);
  const id = assertBoundedString(ref.id, `${field}.id`, MAX_REF_LENGTH);
  return { kind, scope, id };
}

function validateActorRef(input: unknown): AuditActorRef {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid audit actor.');
  }
  const actor = input as Record<string, unknown>;
  switch (actor.kind) {
    case 'assistant': {
      const sessionId = assertBoundedString(actor.sessionId, 'actor.sessionId', MAX_ID_LENGTH);
      const parentSessionId = optionalBoundedString(actor.parentSessionId, 'actor.parentSessionId', MAX_ID_LENGTH);
      const runId = optionalBoundedString(actor.runId, 'actor.runId', MAX_ID_LENGTH);
      const agent = optionalBoundedString(actor.agent, 'actor.agent', MAX_PRODUCER_LENGTH);
      const profileRef = optionalBoundedString(actor.profileRef, 'actor.profileRef', MAX_ID_LENGTH);
      if (actor.trusted !== undefined && typeof actor.trusted !== 'boolean') {
        throw new Error('Invalid audit actor.trusted.');
      }
      return {
        kind: 'assistant',
        sessionId,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(profileRef !== undefined ? { profileRef } : {}),
        ...(actor.trusted !== undefined ? { trusted: actor.trusted } : {}),
      };
    }
    case 'human':
      return {
        kind: 'human',
        profileId: assertBoundedString(actor.profileId, 'actor.profileId', MAX_ID_LENGTH),
      };
    case 'system':
      return {
        kind: 'system',
        service: assertBoundedString(actor.service, 'actor.service', MAX_PRODUCER_LENGTH),
      };
    case 'unknown':
      return { kind: 'unknown' };
    default:
      throw new Error('Invalid audit actor.kind.');
  }
}

export function validateAuditStoreMutation(mutation: AuditStoreMutation): AuditStoreMutation {
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
    throw new Error('Invalid audit mutation.');
  }
  const partition = assertBoundedString(mutation.partition, 'partition', MAX_PARTITION_LENGTH);
  const mutationKey = assertBoundedString(mutation.mutationKey, 'mutationKey', MAX_ID_LENGTH);
  const entryId = assertBoundedString(mutation.entryId, 'entryId', MAX_ID_LENGTH);
  const resource = validateResourceRef(mutation.resource, 'resource');
  const previousResource =
    mutation.previousResource !== undefined
      ? validateResourceRef(mutation.previousResource, 'previousResource')
      : undefined;
  const actor = validateActorRef(mutation.actor);
  if (typeof mutation.action !== 'string' || !ALLOWED_ACTIONS.has(mutation.action)) {
    throw new Error('Invalid audit action.');
  }
  const producer = assertBoundedString(mutation.producer, 'producer', MAX_PRODUCER_LENGTH);
  if (
    typeof mutation.occurredAt !== 'number' ||
    !Number.isSafeInteger(mutation.occurredAt) ||
    mutation.occurredAt < 0
  ) {
    throw new Error('Invalid audit occurredAt.');
  }
  const revisionRef = optionalBoundedString(mutation.revisionRef, 'revisionRef', MAX_ID_LENGTH);
  const turnRef = optionalBoundedString(mutation.turnRef, 'turnRef', MAX_ID_LENGTH);
  return {
    partition,
    mutationKey,
    entryId,
    resource,
    ...(previousResource !== undefined ? { previousResource } : {}),
    actor,
    action: mutation.action,
    producer,
    occurredAt: mutation.occurredAt,
    ...(revisionRef !== undefined ? { revisionRef } : {}),
    ...(turnRef !== undefined ? { turnRef } : {}),
  };
}

export function validateAuditStoreQuery(query: AuditStoreQuery): AuditStoreQuery {
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw new Error('Invalid audit query.');
  }
  const partition = assertBoundedString(query.partition, 'partition', MAX_PARTITION_LENGTH);
  const resource = validateResourceRef(query.resource, 'resource');
  const rawLimit = query.limit ?? DEFAULT_LIMIT;
  if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new Error('Invalid audit limit.');
  }
  const limit = Math.min(rawLimit, MAX_LIMIT);
  const cursor = optionalBoundedString(query.cursor, 'cursor', MAX_REF_LENGTH);
  return { partition, resource, limit, ...(cursor !== undefined ? { cursor } : {}) };
}

function actorHash(actor: AuditActorRef): string {
  switch (actor.kind) {
    case 'assistant':
      return JSON.stringify([
        'assistant',
        actor.sessionId,
        actor.parentSessionId ?? null,
        actor.runId ?? null,
        actor.agent ?? null,
        actor.profileRef ?? null,
        actor.trusted === undefined ? null : actor.trusted ? 1 : 0,
      ]);
    case 'human':
      return JSON.stringify(['human', actor.profileId]);
    case 'system':
      return JSON.stringify(['system', actor.service]);
    case 'unknown':
      return JSON.stringify(['unknown']);
  }
}

// --- Unicode-safe base64 cursor helpers ---

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeBase64Utf8(value: string): string {
  const bytes = textEncoder.encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeBase64Utf8(encoded: string): string {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return textDecoder.decode(bytes);
}

interface CursorPayload {
  p: string;
  rk: string;
  rs: string;
  ri: string;
  t: number;
  e: string;
}

function encodeCursor(payload: CursorPayload): string {
  return encodeBase64Utf8(JSON.stringify(payload));
}

function decodeCursor(
  cursor: string,
  expectedPartition: string,
  resource: AuditResourceRef,
): { occurredAt: number; entryId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBase64Utf8(cursor));
  } catch {
    throw new Error('Invalid audit cursor.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid audit cursor.');
  }
  const c = parsed as Record<string, unknown>;
  if (
    c.p !== expectedPartition ||
    c.rk !== resource.kind ||
    c.rs !== resource.scope ||
    c.ri !== resource.id ||
    typeof c.t !== 'number' ||
    !Number.isSafeInteger(c.t) ||
    typeof c.e !== 'string' ||
    c.e.length === 0
  ) {
    throw new Error('Audit cursor does not match query.');
  }
  return { occurredAt: c.t, entryId: c.e };
}

function deriveAuthoritativePartition(
  authorityId: string,
  orgIncarnation: number | undefined,
  logicalPartition: string,
  resource: AuditResourceRef,
  caller: AuditCaller,
): string {
  // For workspace.file resources, enforce caller workspace match and derive workspace:<scope>.
  let scopedPartition = logicalPartition;
  if (resource.kind === 'workspace.file') {
    if (resource.scope !== caller.workspaceId) {
      throw new Error('Audit workspace scope mismatch.');
    }
    scopedPartition = `workspace:${resource.scope}`;
  }
  const incSegment = orgIncarnation !== undefined ? `:inc:${orgIncarnation}` : '';
  return `${authorityId}${incSegment}::${scopedPartition}`;
}

// --- SQLite schema ---

function initAuditTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cloud_audit_trail_resources (
      id TEXT PRIMARY KEY,
      partition TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (partition, kind, scope, resource_key)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cloud_audit_trail_actors (
      id TEXT PRIMARY KEY,
      partition TEXT NOT NULL,
      kind TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      session_id TEXT,
      parent_session_id TEXT,
      run_id TEXT,
      agent TEXT,
      profile_ref TEXT,
      trusted INTEGER,
      human_profile_id TEXT,
      system_service TEXT,
      anonymized INTEGER NOT NULL DEFAULT 0,
      UNIQUE (partition, actor_hash)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cloud_audit_trail_entries (
      entry_id TEXT PRIMARY KEY,
      partition TEXT NOT NULL,
      mutation_key TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      previous_resource_id TEXT,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      producer TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      revision_ref TEXT,
      turn_ref TEXT,
      UNIQUE (partition, mutation_key, resource_id, action)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cloud_audit_trail_purged (
      partition TEXT NOT NULL,
      session_id TEXT NOT NULL,
      purged_at INTEGER NOT NULL,
      PRIMARY KEY (partition, session_id)
    )
  `);
  sql.exec(
    'CREATE INDEX IF NOT EXISTS idx_cloud_audit_actors_session ON cloud_audit_trail_actors (partition, session_id)',
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS idx_cloud_audit_actors_parent ON cloud_audit_trail_actors (partition, parent_session_id)',
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS idx_cloud_audit_entries_resource ON cloud_audit_trail_entries (partition, resource_id, occurred_at DESC, entry_id DESC)',
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS idx_cloud_audit_entries_prev_resource ON cloud_audit_trail_entries (partition, previous_resource_id, occurred_at DESC, entry_id DESC)',
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS idx_cloud_audit_entries_retention ON cloud_audit_trail_entries (occurred_at ASC, entry_id ASC)',
  );
}

function purgeTables(sql: SqlStorage): void {
  for (const table of AUDIT_TRAIL_TABLES) {
    if (sql.exec('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table).toArray().length > 0) {
      sql.exec(`DELETE FROM ${table}`);
    }
  }
}

export function purgeAuditTrailTables(sql: SqlStorage): void {
  purgeTables(sql);
}

function pruneOrphans(sql: SqlStorage): void {
  sql.exec(`
      DELETE FROM cloud_audit_trail_resources
      WHERE id NOT IN (SELECT resource_id FROM cloud_audit_trail_entries)
        AND id NOT IN (SELECT previous_resource_id FROM cloud_audit_trail_entries WHERE previous_resource_id IS NOT NULL)
    `);
  sql.exec(`
      DELETE FROM cloud_audit_trail_actors
      WHERE id NOT IN (SELECT actor_id FROM cloud_audit_trail_entries)
    `);
}

function pruneExpired(sql: SqlStorage, now: number, retentionMs: number, batchSize: number) {
  const limit = Math.max(1, Math.min(batchSize, 1000));
  const cutoff = now - retentionMs;
  const expired = sql
    .exec<{ entry_id: string }>(
      'SELECT entry_id FROM cloud_audit_trail_entries WHERE occurred_at < ? ORDER BY occurred_at ASC, entry_id ASC LIMIT ?',
      cutoff,
      limit,
    )
    .toArray();
  if (expired.length === 0) return 0;
  for (const row of expired) {
    sql.exec('DELETE FROM cloud_audit_trail_entries WHERE entry_id=?', row.entry_id);
  }
  pruneOrphans(sql);
  return expired.length;
}

/** Independent of Calendar and relay retention, including after authority eviction. */
export async function scheduleAuditRetention(storage: DurableObjectStorage, dueGeneration?: number) {
  const sql = storage.sql;
  if (dueGeneration !== undefined) pruneExpired(sql, Date.now(), DEFAULT_RETENTION_MS, DEFAULT_PRUNE_BATCH);
  const oldest = sql
    .exec<{ oldest: number | null }>('SELECT MIN(occurred_at) AS oldest FROM cloud_audit_trail_entries')
    .toArray()[0]?.oldest;
  await new DoDeadlines(storage).update((state) => {
    const slot = state.slots['audit-retention'];
    if (dueGeneration !== undefined && slot?.gen !== dueGeneration) return;
    if (oldest == null) {
      if (dueGeneration !== undefined) delete state.slots['audit-retention'];
      return;
    }
    const at = oldest + DEFAULT_RETENTION_MS + 1;
    if (dueGeneration !== undefined || !slot || slot.at >= at) setSlot(state, 'audit-retention', at);
  });
}

// --- Authority implementation ---

export function openAuditAuthority(host: AuditAuthorityHost): OpenAuditAuthority {
  const sql = host.storage.sql;
  const now = host.now ?? Date.now;
  const retentionMs = host.retentionMs ?? DEFAULT_RETENTION_MS;
  initAuditTables(sql);

  const assertCaller = async (caller: AuditCaller): Promise<number | undefined> => {
    if (host.isPurged?.()) {
      throw new Error('Audit authority has been purged.');
    }
    if (!caller || typeof caller !== 'object') {
      throw new Error('Invalid audit caller.');
    }
    const workspaceId = assertBoundedString(caller.workspaceId, 'caller.workspaceId', MAX_ID_LENGTH);
    const sessionId = assertBoundedString(caller.sessionId, 'caller.sessionId', MAX_ID_LENGTH);

    // Enforce org authority and reject caller-supplied tenant mismatches.
    if (host.expectedOrg !== undefined) {
      if (caller.org !== host.expectedOrg) {
        throw new Error('Wrong audit tenant.');
      }
    } else if (caller.org !== undefined) {
      throw new Error('Unexpected org claim for owner audit authority.');
    }

    // Reject both stale and missing incarnation claims when the authority tracks incarnations.
    const currentIncarnation = host.orgIncarnation?.();
    if (currentIncarnation !== undefined && caller.orgIncarnation !== currentIncarnation) {
      throw new Error('Missing or stale organization incarnation.');
    }

    const workspace = await host.resolveWorkspace(workspaceId);
    if (!workspace) {
      throw new Error('Unknown audit workspace.');
    }
    const session = await host.resolveSession(sessionId);
    if (!session || session.workspaceId !== workspaceId) {
      throw new Error('Session does not belong to audit workspace.');
    }
    if (host.verifyMembership && !(await host.verifyMembership(caller))) {
      throw new Error('Audit caller membership revoked.');
    }
    if (host.isPurged?.()) throw new Error('Audit authority has been purged.');
    return currentIncarnation;
  };

  const isSessionPurged = (partition: string, sessionId: string): boolean => {
    return (
      sql
        .exec(
          'SELECT 1 FROM cloud_audit_trail_purged WHERE partition IN (?, ?) AND session_id=?',
          partition,
          partition.split('::')[0],
          sessionId,
        )
        .toArray().length > 0
    );
  };

  const upsertResource = (partition: string, ref: AuditResourceRef, createdAt: number): string => {
    const existing = sql
      .exec<{ id: string }>(
        'SELECT id FROM cloud_audit_trail_resources WHERE partition=? AND kind=? AND scope=? AND resource_key=?',
        partition,
        ref.kind,
        ref.scope,
        ref.id,
      )
      .toArray()[0];
    if (existing) return existing.id;
    const id = crypto.randomUUID();
    sql.exec(
      'INSERT OR IGNORE INTO cloud_audit_trail_resources (id, partition, kind, scope, resource_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      partition,
      ref.kind,
      ref.scope,
      ref.id,
      createdAt,
    );
    const row = sql
      .exec<{ id: string }>(
        'SELECT id FROM cloud_audit_trail_resources WHERE partition=? AND kind=? AND scope=? AND resource_key=?',
        partition,
        ref.kind,
        ref.scope,
        ref.id,
      )
      .toArray()[0];
    return row ? row.id : id;
  };

  const upsertActor = (partition: string, actor: AuditActorRef): string => {
    const hash = actorHash(actor);
    const existing = sql
      .exec<{ id: string }>(
        'SELECT id FROM cloud_audit_trail_actors WHERE partition=? AND actor_hash=?',
        partition,
        hash,
      )
      .toArray()[0];
    if (existing) return existing.id;
    const id = crypto.randomUUID();
    sql.exec(
      `INSERT OR IGNORE INTO cloud_audit_trail_actors (
        id, partition, kind, actor_hash, session_id, parent_session_id, run_id, agent,
        profile_ref, trusted, human_profile_id, system_service, anonymized
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      id,
      partition,
      actor.kind,
      hash,
      actor.kind === 'assistant' ? actor.sessionId : null,
      actor.kind === 'assistant' ? (actor.parentSessionId ?? null) : null,
      actor.kind === 'assistant' ? (actor.runId ?? null) : null,
      actor.kind === 'assistant' ? (actor.agent ?? null) : null,
      actor.kind === 'assistant' ? (actor.profileRef ?? null) : null,
      actor.kind === 'assistant' && actor.trusted !== undefined ? (actor.trusted ? 1 : 0) : null,
      actor.kind === 'human' ? actor.profileId : null,
      actor.kind === 'system' ? actor.service : null,
    );
    const row = sql
      .exec<{ id: string }>(
        'SELECT id FROM cloud_audit_trail_actors WHERE partition=? AND actor_hash=?',
        partition,
        hash,
      )
      .toArray()[0];
    return row ? row.id : id;
  };

  const prepare = (caller: AuditCaller, mutation: AuditStoreMutation, incarnation: number | undefined) => {
    const partition = deriveAuthoritativePartition(
      host.authorityId,
      incarnation,
      mutation.partition,
      mutation.resource,
      caller,
    );

    // Reject stale retries referencing a permanently purged session, parent session, or session artifact.
    if (mutation.actor.kind === 'assistant') {
      if (isSessionPurged(partition, mutation.actor.sessionId)) {
        throw new Error('Audit session has been permanently purged.');
      }
      if (mutation.actor.parentSessionId && isSessionPurged(partition, mutation.actor.parentSessionId)) {
        throw new Error('Audit parent session has been permanently purged.');
      }
    }
    if (mutation.resource.kind === 'artifact.file' && isSessionPurged(partition, mutation.resource.scope)) {
      throw new Error('Audit session artifact has been permanently purged.');
    }
    if (
      mutation.previousResource?.kind === 'artifact.file' &&
      isSessionPurged(partition, mutation.previousResource.scope)
    ) {
      throw new Error('Audit previous session artifact has been permanently purged.');
    }

    for (const ref of [mutation.resource, mutation.previousResource]) {
      if (ref?.kind !== 'calendar.event') continue;
      const match = /^(?:host:[^:]+:)?session:[^:]+:([^:]+)$/.exec(ref.scope);
      if (match && isSessionPurged(partition, decodeURIComponent(match[1]!)))
        throw new Error('Audit Calendar session has been permanently purged.');
    }
    return () => {
      const resourceId = upsertResource(partition, mutation.resource, mutation.occurredAt);
      const previousResourceId = mutation.previousResource
        ? upsertResource(partition, mutation.previousResource, mutation.occurredAt)
        : null;
      const actorId = upsertActor(partition, mutation.actor);

      sql.exec(
        `INSERT OR IGNORE INTO cloud_audit_trail_entries (
          entry_id, partition, mutation_key, resource_id, previous_resource_id, actor_id,
          action, producer, occurred_at, revision_ref, turn_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        mutation.entryId,
        partition,
        mutation.mutationKey,
        resourceId,
        previousResourceId,
        actorId,
        mutation.action,
        mutation.producer,
        mutation.occurredAt,
        mutation.revisionRef ?? null,
        mutation.turnRef ?? null,
      );
    };
  };

  interface PendingAppend {
    caller: AuditCaller;
    mutation: AuditStoreMutation;
    resolve: () => void;
    reject: (reason: unknown) => void;
  }
  let pending: PendingAppend[] = [];
  let wake: AbortController | undefined;
  let generation = 0;
  const active = new Set<Promise<void>>();

  const save = async (batch: PendingAppend[], epoch: number) => {
    try {
      // Check live authority at delivery, never hold a SQLite transaction across an await.
      const checks = await Promise.allSettled(batch.map((item) => assertCaller(item.caller)));
      const ready = batch.flatMap((item, index) => {
        const check = checks[index]!;
        try {
          if (check.status === 'rejected') throw check.reason;
          if (generation !== epoch || host.isPurged?.()) throw new Error('Audit authority has been purged.');
          if (host.orgIncarnation?.() !== check.value) throw new Error('Stale organization incarnation.');
          return [{ item, insert: prepare(item.caller, item.mutation, check.value) }];
        } catch (error) {
          item.reject(error);
          return [];
        }
      });
      if (!ready.length) return;
      host.storage.transactionSync(() => {
        for (const { insert } of ready) insert();
      });
      await host.storage.sync();
      await host.scheduleRetention?.();
      for (const { item } of ready) item.resolve();
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };

  const flush = () => {
    if (!pending.length) return;
    wake?.abort();
    wake = undefined;
    const batch = pending;
    pending = [];
    const done = save(batch, generation);
    active.add(done);
    void done.finally(() => active.delete(done));
  };

  return {
    async append(caller, rawMutation) {
      const mutation = validateAuditStoreMutation(rawMutation);
      const deferred = Deferred.makeUnsafe<void, unknown>();
      pending.push({
        caller: { ...caller },
        mutation,
        resolve: () => Deferred.doneUnsafe(deferred, Exit.void),
        reject: (error) => Deferred.doneUnsafe(deferred, Exit.fail(error)),
      });
      // Coalesce concurrent RPCs next turn rather than charging serial durable writes 100 ms each.
      if (pending.length === 1) {
        wake = new AbortController();
        Effect.runFork(Effect.yieldNow.pipe(Effect.andThen(Effect.sync(flush))), { signal: wake.signal });
      }
      if (pending.length === 50) flush();
      return Effect.runPromise(Deferred.await(deferred));
    },

    async history(caller, rawQuery) {
      flush();
      await Promise.all(active);
      const incarnation = await assertCaller(caller);
      const query = validateAuditStoreQuery(rawQuery);
      const partition = deriveAuthoritativePartition(
        host.authorityId,
        incarnation,
        query.partition,
        query.resource,
        caller,
      );

      const after = query.cursor ? decodeCursor(query.cursor, partition, query.resource) : undefined;
      const rows = sql
        .exec<{
          entry_id: string;
          action: AuditAction;
          producer: string;
          occurred_at: number;
          revision_ref: string | null;
          turn_ref: string | null;
          prev_kind: string | null;
          prev_scope: string | null;
          prev_key: string | null;
          actor_kind: string;
          session_id: string | null;
          parent_session_id: string | null;
          run_id: string | null;
          agent: string | null;
          profile_ref: string | null;
          trusted: number | null;
          human_profile_id: string | null;
          system_service: string | null;
          anonymized: number;
        }>(
          `SELECT
                e.entry_id, e.action, e.producer, e.occurred_at, e.revision_ref, e.turn_ref,
                pr.kind AS prev_kind, pr.scope AS prev_scope, pr.resource_key AS prev_key,
                a.kind AS actor_kind, a.session_id, a.parent_session_id, a.run_id, a.agent,
                a.profile_ref, a.trusted, a.human_profile_id, a.system_service, a.anonymized
              FROM cloud_audit_trail_entries e
              JOIN cloud_audit_trail_actors a ON a.id = e.actor_id
              LEFT JOIN cloud_audit_trail_resources pr ON pr.id = e.previous_resource_id
              WHERE e.partition = ? AND e.resource_id = (
                SELECT id FROM cloud_audit_trail_resources
                WHERE partition = ? AND kind = ? AND scope = ? AND resource_key = ?
              )
              ${after ? 'AND (e.occurred_at, e.entry_id) < (?, ?)' : ''}
              ORDER BY e.occurred_at DESC, e.entry_id DESC
              LIMIT ?`,
          partition,
          partition,
          query.resource.kind,
          query.resource.scope,
          query.resource.id,
          ...(after ? [after.occurredAt, after.entryId] : []),
          query.limit + 1,
        )
        .toArray();

      const hasMore = rows.length > query.limit;
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
      const entries: AuditEntry[] = pageRows.map((row) => {
        let actor: AuditActorRef;
        if (row.anonymized || row.actor_kind === 'unknown') {
          actor = { kind: 'unknown' };
        } else if (row.actor_kind === 'assistant' && row.session_id) {
          actor = {
            kind: 'assistant',
            sessionId: row.session_id,
            ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
            ...(row.run_id ? { runId: row.run_id } : {}),
            ...(row.agent ? { agent: row.agent } : {}),
            ...(row.profile_ref ? { profileRef: row.profile_ref } : {}),
            ...(row.trusted !== null ? { trusted: row.trusted === 1 } : {}),
          };
        } else if (row.actor_kind === 'human' && row.human_profile_id) {
          actor = { kind: 'human', profileId: row.human_profile_id };
        } else if (row.actor_kind === 'system' && row.system_service) {
          actor = { kind: 'system', service: row.system_service };
        } else {
          actor = { kind: 'unknown' };
        }

        const previousResource: AuditResourceRef | undefined =
          row.prev_kind && row.prev_scope && row.prev_key
            ? { kind: row.prev_kind, scope: row.prev_scope, id: row.prev_key }
            : undefined;

        return {
          entryId: row.entry_id,
          resource: query.resource,
          ...(previousResource ? { previousResource } : {}),
          actor,
          action: row.action,
          producer: row.producer,
          occurredAt: row.occurred_at,
          ...(row.revision_ref ? { revisionRef: row.revision_ref } : {}),
          ...(row.turn_ref ? { turnRef: row.turn_ref } : {}),
        };
      });

      const last = pageRows.at(-1);
      const cursor =
        hasMore && last
          ? encodeCursor({
              p: partition,
              rk: query.resource.kind,
              rs: query.resource.scope,
              ri: query.resource.id,
              t: last.occurred_at,
              e: last.entry_id,
            })
          : undefined;

      return { entries, ...(cursor ? { cursor } : {}) };
    },

    async purgeSession(caller, sessionId) {
      await assertCaller(caller);
      const targetSessionId = assertBoundedString(sessionId, 'sessionId', MAX_ID_LENGTH);
      if (targetSessionId !== caller.sessionId) {
        throw new Error('Cannot purge another session audit trail.');
      }
      this.purgeDirectorySession(caller.workspaceId, targetSessionId);
    },

    purgeDirectorySession(workspaceId, targetSessionId) {
      const incarnation = host.orgIncarnation?.();
      const incSegment = incarnation !== undefined ? `:inc:${incarnation}` : '';
      const prefix = `${host.authorityId}${incSegment}::%`;
      const purgedAt = now();

      // A retry can arrive in a partition the session never touched before.
      sql.exec(
        'INSERT OR IGNORE INTO cloud_audit_trail_purged (partition, session_id, purged_at) VALUES (?, ?, ?)',
        host.authorityId + incSegment,
        targetSessionId,
        purgedAt,
      );
      const calendarScope = 'session:' + encodeURIComponent(workspaceId) + ':' + encodeURIComponent(targetSessionId);
      const privateResources = `SELECT id FROM cloud_audit_trail_resources WHERE partition LIKE ? AND (
        (kind='artifact.file' AND scope=?) OR
        (kind='calendar.event' AND (scope=? OR (substr(scope,1,5)='host:' AND substr(scope,-length(?))=?)))
      )`;
      const args = [prefix, targetSessionId, calendarScope, ':' + calendarScope, ':' + calendarScope];
      sql.exec('DELETE FROM cloud_audit_trail_entries WHERE resource_id IN (' + privateResources + ')', ...args);
      sql.exec(
        'UPDATE cloud_audit_trail_entries SET previous_resource_id=NULL WHERE previous_resource_id IN (' +
          privateResources +
          ')',
        ...args,
      );

      // Unlink turn references and anonymize identifying actor rows on shared resources.
      // Replace actor_hash with an opaque purged token so raw session/parent/run/profile IDs are cleared.
      sql.exec(
        `UPDATE cloud_audit_trail_entries
         SET turn_ref = NULL
         WHERE actor_id IN (
           SELECT id FROM cloud_audit_trail_actors WHERE partition LIKE ? AND (session_id=? OR parent_session_id=?)
         )`,
        prefix,
        targetSessionId,
        targetSessionId,
      );
      sql.exec(
        `UPDATE cloud_audit_trail_actors
         SET kind='unknown',
             actor_hash='purged:' || id,
             session_id=NULL,
             parent_session_id=NULL,
             run_id=NULL,
             agent=NULL,
             profile_ref=NULL,
             trusted=NULL,
             human_profile_id=NULL,
             system_service=NULL,
             anonymized=1
         WHERE partition LIKE ? AND (session_id=? OR parent_session_id=?)`,
        prefix,
        targetSessionId,
        targetSessionId,
      );

      pruneOrphans(sql);
    },

    purgeAll() {
      generation++;
      for (const item of pending) item.reject(new Error('Audit authority has been purged.'));
      pending = [];
      wake?.abort();
      wake = undefined;
      purgeTables(sql);
    },

    pruneExpired(batchSize = DEFAULT_PRUNE_BATCH) {
      return pruneExpired(sql, now(), retentionMs, batchSize);
    },
  };
}

// --- Session-side adapter (implements host-scoped AuditStore) ---

/**
 * Session-side AuditStore forwarding bounded references to the shared authority object.
 * Separate session-object SQLite databases cannot provide shared cross-session history.
 */
export function createSessionAuditStore(authority: AuditAuthorityRpc, caller: AuditCaller): AuditStore {
  return {
    async append(input) {
      const validated = validateAuditStoreMutation(input);
      await authority.auditAppend(caller, validated);
    },
    async history(input) {
      const validated = validateAuditStoreQuery(input);
      return authority.auditHistory(caller, validated);
    },
  };
}
