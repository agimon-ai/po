import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import {
  MEMORY_BODY_MAX,
  MEMORY_LIMIT_DEFAULT,
  MEMORY_LIMIT_MAX,
  MEMORY_QUERY_MAX,
  MEMORY_TITLE_MAX,
  PROFILE_MEMORY_STORE_SERVICE,
} from '../../constants/profileMemory';
import { PersonProfileConflictError } from '../../dataTypes/personProfileErrors';
import type { PersonProfile } from '../personProfile/type';
import { storage } from './storage';
import type {
  HostedMemoryAuthority,
  ProfileMemoryEntry,
  ProfileMemoryHit,
  ProfileMemoryOrigin,
  ProfileMemorySelector,
  ProfileMemoryStore,
  ProfileMemoryStoreOptions,
} from './type';

/** A host may omit memory while retaining durable person identities. Unbound means enabled. */
export const PROFILE_MEMORY_POLICY_CONTRACT = defineServiceContract<{
  readonly enabled: boolean;
  readonly authority?: HostedMemoryAuthority;
}>()('po/profile-memory-policy', {
  scope: 'host',
  description: 'Turns profile memory off for a host while keeping durable person identities.',
});

export function profileMemoryEnabled(scope: Pick<PoServerScopeService, 'resolve'>): boolean {
  const policy = scope.resolve(PROFILE_MEMORY_POLICY_CONTRACT);
  return policy === undefined || (policy.enabled === true && !!policy.authority);
}

type Database = ProfileMemoryStoreOptions['database'];
type Executor = ReturnType<typeof storage>;

interface PersonRow extends Omit<PersonProfile, 'aboutMe' | 'avatar'> {
  about_me: string;
  avatar: string | null;
}

function toPerson(row: PersonRow): PersonProfile {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    objective: row.objective,
    aboutMe: row.about_me,
    revision: row.revision,
    ...(row.avatar === null ? {} : { avatar: row.avatar }),
  };
}

interface EntryRow {
  seq: number;
  id: string;
  title: string;
  body: string;
  revision: number;
  origin: ProfileMemoryOrigin;
  source_key: string | null;
  created_at: number;
  updated_at: number;
}

interface HitRow {
  seq: number;
  id: string;
  title: string;
  excerpt: string;
  revision: number;
  origin: ProfileMemoryOrigin;
  updated_at: number;
}

function requireText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Memory ${name} must be a non-empty string`);
  if (value.length > max) throw new Error(`Memory ${name} must be at most ${max} characters`);
  return value;
}

function requireProfile(profile: unknown): void {
  if (typeof profile !== 'string' || !profile) throw new Error('Memory profile must be a non-empty string');
}

function entryScope(selector: ProfileMemorySelector): { scope: 'profile' | 'user'; key: string } {
  if (typeof selector === 'string') {
    requireProfile(selector);
    return { scope: 'profile', key: selector };
  }
  if (!selector || selector.scope !== 'user' || typeof selector.key !== 'string' || !selector.key)
    throw new Error('Memory user key must be a non-empty string');
  return { scope: 'user', key: selector.key };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return MEMORY_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1) throw new Error('Memory limit must be a positive integer');
  return Math.min(limit, MEMORY_LIMIT_MAX);
}

/** Quoted word tokens only, so FTS operators (`"`, `*`, `NEAR`, `OR`) in user text stay literal. */
function ftsQuery(query: string): string | undefined {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu);
  return tokens ? tokens.map((token) => `"${token}"`).join(' ') : undefined;
}

function toHit(row: HitRow): ProfileMemoryHit {
  return {
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    revision: row.revision,
    origin: row.origin,
    updatedAt: row.updated_at,
  };
}

function toEntry(row: EntryRow): ProfileMemoryEntry {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    revision: row.revision,
    origin: row.origin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createPersonProfileStore(
  options: ProfileMemoryStoreOptions,
): Promise<Pick<ProfileMemoryStore, 'ensurePerson' | 'findPerson' | 'updatePerson' | 'close'>> {
  return { ...personStore(options.database), close: async () => {} };
}

function personStore(db: Database): Pick<ProfileMemoryStore, 'ensurePerson' | 'findPerson' | 'updatePerson'> {
  return {
    async ensurePerson(bucket, digest) {
      if (!bucket || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid person bucket digest');
      return db.transaction(async (tx) => {
        const people = storage(tx);
        const existing = await people.person(bucket);
        if (existing) return toPerson(existing);
        for (let length = 12; length <= digest.length; length++) {
          const id = `u-${digest.slice(0, length)}`;
          if (await people.findPerson(id, false)) continue;
          return toPerson(await people.addPerson(bucket, id));
        }
        throw new Error('Person id digest collision');
      });
    },

    async findPerson(id, includeAvatar = false) {
      const row = await storage(db).findPerson(id, includeAvatar);

      return row && { ...toPerson(row), bucket: row.bucket };
    },
    async updatePerson(bucket, input) {
      for (const [field, max] of [
        ['name', 80],
        ['role', 120],
        ['objective', 240],
        ['aboutMe', 400],
      ] as const) {
        const value = input[field];
        if (value !== undefined && (typeof value !== 'string' || value.length > max))
          throw new Error(`Person ${field} must be at most ${max} characters`);
      }
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)
        throw new Error('Invalid person revision');
      return db.transaction(async (tx) => {
        const people = storage(tx);
        const row = await people.person(bucket);
        if (!row) throw new Error('Person not found');
        if (
          row.revision !== input.expectedRevision ||
          (input.expectedProfileId !== undefined && row.id !== input.expectedProfileId)
        )
          throw new PersonProfileConflictError({});
        return toPerson(
          await people.updatePerson(bucket, {
            name: input.name ?? row.name,
            role: input.role ?? row.role,
            objective: input.objective ?? row.objective,
            about_me: input.aboutMe ?? row.about_me,
            avatar: input.avatar === undefined ? row.avatar : input.avatar,
            revision: row.revision + 1,
          }),
        );
      });
    },
  };
}

export async function createProfileMemoryStore(options: ProfileMemoryStoreOptions): Promise<ProfileMemoryStore> {
  const now = options.now ?? Date.now;
  const newId = options.id ?? (() => crypto.randomUUID());
  const db = options.database;

  const queries = storage(db);
  const suppress = (tx: Executor, profile: string, key: string) => tx.updateSource(profile, key, { suppressed: 1 });

  const checkRevision = (row: EntryRow | undefined, expected: number | undefined): EntryRow => {
    if (!row) throw new Error('Memory not found');
    if (expected !== undefined && row.revision !== expected) throw new Error('Memory changed since it was read');
    return row;
  };

  const authority = options.authority;
  if (
    authority &&
    (![authority.orgId, authority.personKey].every((value) => typeof value === 'string' && value.trim()) ||
      !Number.isSafeInteger(authority.incarnation) ||
      authority.incarnation < 1)
  )
    throw new Error('Invalid memory authority');
  const key = (profile: string) =>
    JSON.stringify([authority?.orgId, authority?.personKey, authority?.incarnation, profile]);
  const access = (selector: ProfileMemorySelector) => {
    if (!authority) return { ...entryScope(selector), check: () => {} };
    if (typeof selector !== 'string') throw new Error('Memory unavailable');
    requireProfile(selector);
    const signal = authority.grant(selector);
    const check = () => {
      if (signal?.aborted !== false || authority.grant(selector) !== signal) throw new Error('Memory unavailable');
    };
    check();
    return { scope: 'profile' as const, key: key(selector), check };
  };
  const owner = (profile: string) => {
    requireProfile(profile);
    if (authority?.owner(profile) !== true) throw new Error('Memory unavailable');
    return key(profile);
  };
  const mutate = <T>(check: () => void, run: (tx: Executor) => Promise<T>) =>
    db.transaction(async (tx) => {
      check();
      const result = await run(storage(tx));
      check();
      return result;
    });
  // Re-consent starts from a fresh cursor, never from before a period without consent.
  const withdraw = async (profile: string, erase: boolean) => {
    const name = owner(profile);
    await authority!.revoke(profile);
    await db.transaction(async (executor) => {
      const tx = storage(executor);
      await tx.withdraw(name, erase);
      await tx.advance(name);

      owner(profile);
      if (authority!.grant(profile)?.aborted === false) throw new Error('Memory still enabled');
    });
  };
  const hosted: ProfileMemoryStore['hosted'] = authority && {
    grant: (profile) => authority.grant(profile),
    enabled(profile) {
      owner(profile);
      return authority.grant(profile)?.aborted === false;
    },
    async exportPage(profile, cursor) {
      const name = owner(profile);
      const after = Number(cursor ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid memory cursor');
      const rows = await queries.page(name, after);

      owner(profile);
      return {
        entries: rows.slice(0, MEMORY_LIMIT_DEFAULT).map(toEntry),
        ...(rows.length > MEMORY_LIMIT_DEFAULT ? { nextCursor: String(rows[MEMORY_LIMIT_DEFAULT - 1]!.seq) } : {}),
      };
    },
    revoke: (profile) => withdraw(profile, false),
    erase: (profile) => withdraw(profile, true),
  };
  return {
    ...(hosted ? { hosted } : {}),
    async search(selector, query, limit) {
      const { scope, key: profile, check } = access(selector);
      requireText(query, 'query', MEMORY_QUERY_MAX);
      const match = ftsQuery(query);
      if (!match) return [];
      const rows = await queries.search(scope, profile, match, clampLimit(limit));

      check();
      return rows.map(toHit);
    },

    async list(selector, listOptions = {}) {
      const { scope, key: profile, check } = access(selector);
      const limit = clampLimit(listOptions.limit);
      let at: number | null = null;
      let seq: number | null = null;
      if (listOptions.cursor !== undefined) {
        const match = /^(\d+)\.(\d+)$/.exec(listOptions.cursor);
        if (!match) throw new Error('Invalid memory cursor');
        at = Number(match[1]);
        seq = Number(match[2]);
      }
      const rows = await queries.list(scope, profile, at, seq, limit + 1);

      check();
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        entries: page.map(toHit),
        ...(rows.length > limit && last ? { nextCursor: `${last.updated_at}.${last.seq}` } : {}),
      };
    },

    async read(selector, id) {
      const { scope, key: profile, check } = access(selector);
      const row = await queries.findRow(scope, profile, id);

      check();
      return row && toEntry(row);
    },

    async write(selector, input) {
      const { scope, key: profile, check } = access(selector);
      const title = requireText(input.title, 'title', MEMORY_TITLE_MAX);
      const body = requireText(input.body, 'body', MEMORY_BODY_MAX);
      return mutate(check, async (tx) => {
        const at = now();
        if (input.id === undefined) {
          const id = newId();
          return toEntry(
            await tx.add({
              id,
              scope,
              profile,
              title,
              body,
              revision: 1,
              origin: 'manual',
              created_at: at,
              updated_at: at,
            }),
          );
        }
        const row = checkRevision(await tx.findRow(scope, profile, input.id), input.expectedRevision);
        // A person-curated edit takes the entry over, so extraction must not rewrite or recreate it.
        if (scope === 'profile' && row.origin === 'extracted' && row.source_key !== null)
          await suppress(tx, profile, row.source_key);
        return toEntry(
          await tx.edit(scope, profile, input.id, { title, body, origin: 'manual', source_key: null, updated_at: at }),
        );
      });
    },

    async forget(selector, id, expectedRevision) {
      const { scope, key: profile, check } = access(selector);
      await mutate(check, async (tx) => {
        const row = checkRevision(await tx.findRow(scope, profile, id), expectedRevision);
        await tx.remove(scope, profile, id);

        if (scope === 'user') return;
        await tx.advance(profile);

        if (row.origin === 'extracted' && row.source_key !== null) await suppress(tx, profile, row.source_key);
      });
    },

    async epoch(selector) {
      const { key: profile, check } = access(selector);
      const value = await queries.epoch(profile);

      check();
      return value;
    },

    async readSource(selector, sourceKey) {
      const { key: profile, check } = access(selector);
      const row = await queries.source(profile, sourceKey);

      check();
      return row && { cursor: row.cursor, lastRunAt: row.last_run_at, suppressed: row.suppressed === 1 };
    },

    async initSource(selector, sourceKey, cursor) {
      const { key: profile, check } = access(selector);
      return mutate(check, async (tx) => {
        return tx.initSource(profile, sourceKey, cursor, now());
      });
    },

    async commitExtraction(selector, commit) {
      const { key: profile, check } = access(selector);
      return mutate(check, async (tx) => {
        if ((await tx.epoch(profile)) !== commit.expectedEpoch) return false;
        const source = await tx.source(profile, commit.sourceKey);

        if (!source || source.suppressed === 1 || source.cursor !== commit.expectedCursor) return false;
        const at = now();
        if (commit.entry) {
          const title = requireText(commit.entry.title, 'title', MEMORY_TITLE_MAX);
          const body = requireText(commit.entry.body, 'body', MEMORY_BODY_MAX);
          const existing = await tx.extracted(profile, commit.sourceKey);
          if (existing) await tx.edit('profile', profile, existing.id, { title, body, updated_at: at });
          else
            await tx.add({
              id: newId(),
              scope: 'profile',
              profile,
              title,
              body,
              revision: 1,
              origin: 'extracted',
              source_key: commit.sourceKey,
              created_at: at,
              updated_at: at,
            });
        }
        await tx.updateSource(profile, commit.sourceKey, { cursor: commit.nextCursor, last_run_at: at });

        return true;
      });
    },

    ...personStore(db),
    close: async () => {},
  };
}

/** Bound by the host root when memory is enabled. */
export const PROFILE_MEMORY_STORE_CONTRACT = defineServiceContract<ProfileMemoryStore>()(PROFILE_MEMORY_STORE_SERVICE, {
  scope: 'host',
  description: 'Stores per-profile memories and person records in the host database.',
});
