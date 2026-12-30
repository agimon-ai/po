import type { ScopedPoDbNamespace, ScopedPoDbSessionHook, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';

import { variableNameIssue } from '../../constants/environmentVariables';
import { EnvironmentError } from '../../dataTypes/environmentStoreErrors';
import type { EffectiveEnvironment, EnvironmentProfile, EnvironmentSnapshot } from '../../types/environmentContract';
import type {
  EnvironmentSwitchRead,
  EnvironmentSwitchRequest,
  EnvironmentSwitchResult,
  EnvironmentVariables,
} from '../../types/environmentSettings';
import { createEnvironmentSettingsStore } from '../environmentSettingsStore';
import { queries, putSetting } from './queries';

export const removeEnvironmentSession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  const t = queries(tx);
  await t.deleteSession().where(sql`session_id=${sessionId}`);
  await t.deleteSwitches().where(sql`session_id=${sessionId}`);
  await t.deleteGrant().where(sql`session_id=${sessionId}`);
};

const KEY = /^[a-z][a-z0-9-]{0,31}$/u;
const MAX_LABEL = 64;
const MAX_SESSION_ID = 200;
export const DEFAULT_ENVIRONMENT_ID = 'default';

function permanentProfile(profiles: StoredProfile[]): StoredProfile {
  let key = 'default';
  for (let suffix = 1; profiles.some((entry) => entry.key === key); suffix++) key = 'default-' + suffix;
  return { id: DEFAULT_ENVIRONMENT_ID, key, label: 'Default' };
}

interface StoredProfile extends EnvironmentProfile {
  deletedAt?: string;
}

interface Document {
  version: 2;
  defaultId: string;
  profiles: StoredProfile[];
}

interface StateRow {
  revision: number;
  sequence: number;
  default_generation: number;
  document: string;
}

interface SessionRow {
  profile_id: string | null;
  generation: number;
}

type Database = ScopedPoDbNamespace;
type Executor = ScopedPoDbTransaction;

// One process holds one Po database, so every store hears every committed change, even one created before
// its scope could see the database.
const listeners = new Set<() => void>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatedVariables(input: unknown): EnvironmentVariables['variables'] {
  if (!Array.isArray(input) || input.length > 256)
    throw new EnvironmentError('invalid', 'Use at most 256 variables per environment.');
  const names = new Set<string>();
  const encoder = new TextEncoder();
  let bytes = 0;
  return input.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      typeof entry.name !== 'string' ||
      typeof entry.value !== 'string'
    )
      throw new EnvironmentError('invalid', 'Send a name and a text value for each variable.');
    const { name, value } = entry;
    const issue = variableNameIssue(name);
    if (issue === 'reserved')
      throw new EnvironmentError('invalid', 'A variable name is reserved. Keep credentials in Secrets.');
    if (issue) throw new EnvironmentError('invalid', 'Use valid shell variable names of up to 128 characters.');
    const key = name.toUpperCase();
    if (names.has(key)) throw new EnvironmentError('invalid', 'Use unique variable names, ignoring case.');
    names.add(key);
    if (value.length > 8192 || value.includes('\0'))
      throw new EnvironmentError('invalid', 'Use up to 8192 characters without null bytes per variable.');
    bytes += name.length + encoder.encode(value).length + 2;
    if (bytes > 65536) throw new EnvironmentError('invalid', 'Environment variables must fit in 64 KiB.');
    return { name, value };
  });
}

// A colon-prefixed key cannot be declared by a plugin. One row makes imports atomic, preserves
// the revision on clear, and participates in the same retirement check as other local settings.
async function readVariables(tx: Executor, id: string): Promise<EnvironmentVariables> {
  const [row] = await queries(tx)
    .selectSetting()
    .where(sql`profile_id=${id} AND caller='@agimon-ai/po-environment' AND key=':variables'`);

  if (!row) return { revision: 0, variables: [] };
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw corrupt();
  try {
    return {
      revision: row.revision,
      variables: row.payload === null ? [] : validatedVariables(JSON.parse(row.payload)),
    };
  } catch (cause) {
    throw corrupt(cause);
  }
}

function corrupt(cause?: unknown): EnvironmentError {
  const error = new EnvironmentError('unavailable', 'The environment catalog is unreadable. Nothing was changed.');
  // Parser errors can contain variable values. Keep diagnostics out of the serialized response.
  if (cause !== undefined) Object.defineProperty(error, 'cause', { value: cause, configurable: true });
  return error;
}

function parseDocument(text: string): Document {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw corrupt(cause);
  }
  if (!isRecord(value) || value.version !== 2 || typeof value.defaultId !== 'string' || !Array.isArray(value.profiles))
    throw corrupt();
  const profiles = value.profiles.map((entry): StoredProfile => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.key !== 'string' ||
      !entry.id ||
      typeof entry.label !== 'string' ||
      (entry.deletedAt !== undefined && (typeof entry.deletedAt !== 'string' || !entry.deletedAt))
    )
      throw corrupt();
    return {
      id: entry.id,
      key: entry.key,
      label: entry.label,
      ...(typeof entry.deletedAt === 'string' ? { deletedAt: entry.deletedAt } : {}),
    };
  });
  if (!profiles.some((profile) => profile.id === value.defaultId && !profile.deletedAt)) throw corrupt();
  if (new Set(profiles.map(({ id }) => id)).size !== profiles.length) throw corrupt();
  const permanent = profiles.find(({ id }) => id === DEFAULT_ENVIRONMENT_ID);
  if (!permanent || permanent.deletedAt || permanent.label !== 'Default') throw corrupt();
  return { version: 2, defaultId: value.defaultId, profiles };
}

function publicProfile({ id, key, label }: StoredProfile): EnvironmentProfile {
  return { id, key, label };
}

function live(document: Document): StoredProfile[] {
  return document.profiles.filter((profile) => !profile.deletedAt);
}

function snapshotOf(row: StateRow, document: Document): EnvironmentSnapshot {
  const current = live(document);
  return {
    revision: row.revision,
    default: publicProfile(current.find((profile) => profile.id === document.defaultId)!),
    profiles: current.map(publicProfile),
    deleted: document.profiles.filter((profile) => profile.deletedAt).map(publicProfile),
  };
}

function effectiveOf(row: StateRow, document: Document, session: SessionRow | undefined): EffectiveEnvironment {
  const pinned = session?.profile_id ? live(document).find((profile) => profile.id === session.profile_id) : undefined;
  if (pinned && session) return { profile: publicProfile(pinned), source: 'session', generation: session.generation };
  if (session && session.profile_id !== null) throw corrupt();
  const fallback = live(document).find((profile) => profile.id === document.defaultId)!;
  return {
    profile: publicProfile(fallback),
    source: 'default',
    generation: Math.max(row.default_generation, session?.generation ?? 0),
  };
}

function label(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_LABEL)
    throw new EnvironmentError('invalid', `Use a label of 1 to ${MAX_LABEL} characters.`);
  if (text.toLowerCase() === 'default') throw new EnvironmentError('invalid', 'Default is reserved.');
  return text;
}

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_SESSION_ID)
    throw new EnvironmentError('invalid', 'A session id is required.');
  return value;
}

function revisionOf(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new EnvironmentError('invalid', `${name} must be a whole number. Reload and try again.`);
  return value as number;
}

function stale(): EnvironmentError {
  return new EnvironmentError('conflict', 'Environments changed since you loaded them. Reload and try again.');
}

/** Reconcile the existing catalog before publishing the namespace. */
export async function prepareEnvironment(connection: Database) {
  await connection.transaction(async (executor) => {
    const initial: Document = { version: 2, defaultId: DEFAULT_ENVIRONMENT_ID, profiles: [permanentProfile([])] };
    const t = queries(executor);
    await t
      .insertState({ id: 1, revision: 1, sequence: 1, default_generation: 1, document: JSON.stringify(initial) })
      .onConflictDoNothing();
    const [row] = await t.selectState();

    if (!row) throw corrupt();
    parseDocument(row.document);
  });
}

export interface EnvironmentStoreOptions {
  /** The admitted, migrated namespace, or undefined after withdrawal. */
  db(): Database | undefined;
  randomId?: () => string;
  now?: () => Date;
  /** Must verify all storage, grants and references under the same write fence. */
  verifyUnused?: (executor: Executor, id: string) => Promise<boolean>;
  onListenerFailure?: () => void;
}

/**
 * The environment catalog and per-session picks in the shared Po database.
 *
 * Writes are one short transaction each, with no network work inside. Every write that can move a
 * session's effective profile takes a new value from one counter, so a generation never repeats.
 */
export function createEnvironmentStore(options: EnvironmentStoreOptions) {
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const now = options.now ?? (() => new Date());

  function ready(signal?: AbortSignal): Database {
    signal?.throwIfAborted();
    const db = options.db();
    if (!db)
      throw new EnvironmentError('unavailable', 'The Po database is not available, so environments cannot be read.');
    return db;
  }

  async function readState(executor: Executor): Promise<{ row: StateRow; document: Document }> {
    const [row] = await queries(executor).selectState();

    if (!row) throw corrupt();
    return { row, document: parseDocument(row.document) };
  }

  async function readSession(executor: Executor, sessionId: string): Promise<SessionRow | undefined> {
    return (
      await queries(executor)
        .selectSession()
        .where(sql`session_id=${sessionId}`)
    )[0];
  }

  /** Runs one write; listeners hear about it only after it commits. */
  async function write<T>(signal: AbortSignal | undefined, work: (executor: Executor) => Promise<T>): Promise<T> {
    const database = ready(signal);
    const result = await database.transaction(work);
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Do not report a committed change as failed, or pass a plugin's error to another caller.
        listeners.delete(listener);
        options.onListenerFailure?.();
      }
    }
    return result;
  }

  /** Changes the catalog document under a revision check. */
  async function changeCatalog(
    expectedRevision: unknown,
    signal: AbortSignal | undefined,
    change: (
      document: Document,
      executor: Executor,
      row: StateRow,
    ) => Promise<{ sequence?: number }> | { sequence?: number },
  ): Promise<EnvironmentSnapshot> {
    const expected = revisionOf(expectedRevision, 'expectedRevision');
    return write(signal, async (executor) => {
      const { row, document } = await readState(executor);
      if (row.revision !== expected) throw stale();
      const previousDefault = document.defaultId;
      const { sequence = row.sequence } = await change(document, executor, row);
      const next: StateRow = { ...row, revision: row.revision + 1, sequence, document: JSON.stringify(document) };
      if (document.defaultId !== previousDefault) next.default_generation = sequence;
      await queries(executor)
        .updateState(next)
        .where(sql`id=1`);

      return snapshotOf(next, document);
    });
  }

  function find(document: Document, id: string): StoredProfile {
    const profile = live(document).find((entry) => entry.id === id);
    if (!profile) throw new EnvironmentError('not-found', 'That environment no longer exists. Reload and try again.');
    return profile;
  }

  async function transaction<T>(
    work: (
      executor: Executor,
      session: (id: string) => Promise<{ snapshot: EnvironmentSnapshot; effective: EffectiveEnvironment }>,
    ) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const db = ready(signal);
    return db.transaction((executor) =>
      work(executor, async (id) => {
        const { row, document } = await readState(executor);
        return {
          snapshot: snapshotOf(row, document),
          effective: effectiveOf(row, document, await readSession(executor, sessionIdOf(id))),
        };
      }),
    );
  }
  const settings = createEnvironmentSettingsStore({
    transaction,
    async requireProfile(executor, id) {
      find((await readState(executor)).document, id);
    },
  });

  async function receipt(executor: Executor, { sessionId, requestId }: EnvironmentSwitchRead) {
    sessionIdOf(sessionId);
    sessionIdOf(requestId);
    return (
      await queries(executor)
        .selectSwitches()
        .where(sql`session_id=${sessionId} AND request_id=${requestId}`)
    )[0];
  }
  return {
    transaction,
    settings,
    viewVariables(id: string) {
      return transaction(async (tx) => {
        find((await readState(tx)).document, id);
        return readVariables(tx, id);
      });
    },
    async writeVariables(id: string, expectedRevision: number, input: unknown, signal?: AbortSignal) {
      const variables = validatedVariables(input);
      return write(signal, async (tx) => {
        find((await readState(tx)).document, id);
        const previous = await readVariables(tx, id);
        const revision = previous.revision + 1;
        if (previous.revision !== expectedRevision || !Number.isSafeInteger(revision)) throw stale();
        await putSetting(tx, {
          profile_id: id,
          caller: '@agimon-ai/po-environment',
          key: ':variables',
          payload: variables.length ? JSON.stringify(variables) : null,
          revision,
        });

        return { variables, revision };
      });
    },
    resolveVariablesSnapshot(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<{
      readonly profileId: string;
      readonly generation: number;
      readonly variables: Readonly<Record<string, string>>;
    }> {
      return transaction(async (tx, session) => {
        const { effective } = await session(sessionId);
        const { variables } = await readVariables(tx, effective.profile.id);
        return {
          profileId: effective.profile.id,
          generation: effective.generation,
          variables: Object.fromEntries(variables.map(({ name, value }) => [name, value])),
        };
      }, signal);
    },
    async resolveVariables(sessionId: string): Promise<Readonly<Record<string, string>>> {
      return await transaction(async (tx, session) => {
        const { effective } = await session(sessionId);
        const { variables } = await readVariables(tx, effective.profile.id);
        return Object.fromEntries(variables.map(({ name, value }) => [name, value]));
      });
    },
    resolveView(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<{ effective: EffectiveEnvironment; snapshot: EnvironmentSnapshot; hostIdentity: string }> {
      return transaction(async (tx, session) => {
        const { snapshot, effective } = await session(sessionId);
        const [row] = await queries(tx).selectHost();
        if (!row?.identity) throw corrupt();
        return { effective, snapshot, hostIdentity: row.identity };
      }, signal);
    },
    async hostIdentity() {
      const [row] = await queries(ready()).selectHost();
      if (!row?.identity) throw corrupt();
      return row.identity;
    },
    async readSwitch({ sessionId, requestId }: EnvironmentSwitchRead): Promise<EnvironmentSwitchResult> {
      const saved = await receipt(ready(), { sessionId, requestId });
      return saved
        ? { sessionId, requestId, ok: true, profileId: saved.profile_id, generation: saved.generation }
        : { sessionId, requestId, ok: false, error: 'notFound' };
    },
    async switchSession({
      sessionId,
      requestId,
      profileId,
      expectedGeneration,
    }: EnvironmentSwitchRequest): Promise<EnvironmentSwitchResult> {
      const ids = { sessionId, requestId };
      return write<EnvironmentSwitchResult>(undefined, async (executor) => {
        const saved = await receipt(executor, ids);
        if (saved)
          return saved.profile_id === profileId && saved.expected_generation === expectedGeneration
            ? { ...ids, ok: true, profileId, generation: saved.generation }
            : { ...ids, ok: false, error: 'stale' };
        const { row, document } = await readState(executor);
        if (effectiveOf(row, document, await readSession(executor, sessionId)).generation !== expectedGeneration)
          return { ...ids, ok: false, error: 'stale' };
        if (profileId !== null && !live(document).some((p) => p.id === profileId))
          return { ...ids, ok: false, error: 'notFound' };
        const generation = row.sequence + 1;
        const t = queries(executor);
        await t.pick(sessionId, profileId, generation);
        await t.insertSwitches({
          session_id: sessionId,
          request_id: requestId,
          profile_id: profileId,
          expected_generation: expectedGeneration,
          generation,
        });

        return { ...ids, ok: true, profileId, generation };
      });
    },
    async snapshot(signal?: AbortSignal): Promise<EnvironmentSnapshot> {
      const database = ready(signal);
      const { row, document } = await readState(database);
      return snapshotOf(row, document);
    },

    async resolve(sessionId: string, signal?: AbortSignal): Promise<EffectiveEnvironment> {
      const id = sessionIdOf(sessionId);
      const database = ready(signal);
      // One transaction, so the catalog and the session row are read from the same moment.
      return database.transaction(async (executor) => {
        const { row, document } = await readState(executor);
        return effectiveOf(row, document, await readSession(executor, id));
      });
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async createProfile(input: { key: unknown; label: unknown; expectedRevision: unknown }, signal?: AbortSignal) {
      if (typeof input.key !== 'string' || !KEY.test(input.key))
        throw new EnvironmentError(
          'invalid',
          'Use a key that starts with a lowercase letter and has only lowercase letters, digits or hyphens (max 32).',
        );
      const key = input.key;
      const name = label(input.label);
      return changeCatalog(input.expectedRevision, signal, (document) => {
        if (live(document).some((profile) => profile.key === key))
          throw new EnvironmentError('invalid', `An environment with the key "${key}" already exists.`);
        const id = randomId();
        if (!id || document.profiles.some((entry) => entry.id === id)) throw stale();
        document.profiles.push({ id, key, label: name });
        return {};
      });
    },

    async updateProfile(id: string, input: { label: unknown; expectedRevision: unknown }, signal?: AbortSignal) {
      const name = label(input.label);
      return changeCatalog(input.expectedRevision, signal, (document) => {
        if (id === DEFAULT_ENVIRONMENT_ID) throw new EnvironmentError('refused', 'Default cannot be renamed.');
        find(document, id).label = name;
        return {};
      });
    },

    async deleteProfile(id: string, expectedRevision: unknown, signal?: AbortSignal) {
      return changeCatalog(expectedRevision, signal, async (document, executor) => {
        const profile = find(document, id);
        if (id === DEFAULT_ENVIRONMENT_ID || id === document.defaultId)
          throw new EnvironmentError('refused', 'Keep Default and the host preference.');
        const t = queries(executor);
        const references =
          (
            await t
              .selectSession()
              .where(sql`profile_id=${id}`)
              .limit(1)
          )[0] ??
          (
            await t
              .selectSetting()
              .where(sql`profile_id=${id} AND payload IS NOT NULL`)
              .limit(1)
          )[0] ??
          (
            await t
              .selectGrant()
              .where(
                sql`(target_id=${id} OR source_id=${id}) AND state IN ('pending','active') AND expires_at>${now().getTime()}`,
              )
              .limit(1)
          )[0];

        if (references || (await options.verifyUnused?.(executor, id)) !== true)
          throw new EnvironmentError('refused', 'This environment is in use or its usage could not be verified.');
        profile.deletedAt = now().toISOString();
        return {};
      });
    },

    async setDefault(id: string, expectedRevision: unknown, signal?: AbortSignal) {
      return changeCatalog(expectedRevision, signal, (document, _executor, row) => {
        document.defaultId = find(document, id).id;
        return { sequence: row.sequence + 1 };
      });
    },

    /** A person's pick for one session; `null` makes it follow the default again. */
    async setSession(
      sessionId: string,
      profileId: string | null,
      expectedGeneration: unknown,
      signal?: AbortSignal,
    ): Promise<EffectiveEnvironment> {
      const id = sessionIdOf(sessionId);
      const expected = revisionOf(expectedGeneration, 'expectedGeneration');
      if (profileId !== null && typeof profileId !== 'string')
        throw new EnvironmentError('invalid', 'Pick an environment, or the default.');
      return write(signal, async (executor) => {
        const { row, document } = await readState(executor);
        const session = await readSession(executor, id);
        if (effectiveOf(row, document, session).generation !== expected) throw stale();
        if (profileId !== null) find(document, profileId);
        const sequence = row.sequence + 1;
        await queries(executor).pick(id, profileId, sequence);

        return effectiveOf({ ...row, sequence }, document, { profile_id: profileId, generation: sequence });
      });
    },
  };
}

export type EnvironmentStore = ReturnType<typeof createEnvironmentStore>;
