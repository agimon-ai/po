import type { PoDbHandle } from '@agimon-ai/po-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EnvironmentError } from '../../src/dataTypes/environmentStoreErrors';
import {
  createEnvironmentStore,
  type EnvironmentStore,
  type EnvironmentStoreOptions,
  removeEnvironmentSession,
} from '../../src/services/environmentStore';
import { environmentNamespace } from '../support/database';
import { environmentDatabase } from '../support/database';

let db: PoDbHandle;
let store: EnvironmentStore;
let ids = 0;

function open(verifyUnused?: EnvironmentStoreOptions['verifyUnused']): EnvironmentStore {
  return createEnvironmentStore({ db: () => environmentNamespace(db), verifyUnused, randomId: () => `id-${++ids}` });
}

beforeEach(async () => {
  ids = 0;
  db = await environmentDatabase();
  store = open(async () => true);
});

afterEach(async () => {
  await db.close();
});

async function kind(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error instanceof EnvironmentError ? error.kind : 'other';
  }
}

async function production(): Promise<{ id: string; revision: number }> {
  const snapshot = await store.createProfile({
    key: 'production',
    label: 'Production',
    expectedRevision: (await store.snapshot()).revision,
  });
  return { id: snapshot.profiles.find((profile) => profile.key === 'production')!.id, revision: snapshot.revision };
}

describe('environment store', () => {
  describe('first start', () => {
    it('starts with just the permanent Default as host preference', async () => {
      const permanent = { id: 'default', key: 'default', label: 'Default' };
      expect(await store.snapshot()).toMatchObject({ profiles: [permanent], default: permanent, deleted: [] });
    });

    it('never resets an existing catalog when a second copy opens it', async () => {
      const target = await production();
      const first = await store.setDefault(target.id, target.revision);
      const second = await open().snapshot();
      expect(second.default.key).toBe('production');
      expect(second.profiles.map((profile) => profile.id)).toEqual(first.profiles.map((profile) => profile.id));
    });
  });

  describe('catalog changes', () => {
    it('adds a profile with a fixed key and an editable label', async () => {
      const { revision } = await store.snapshot();
      const added = await store.createProfile({ key: 'staging', label: 'Staging', expectedRevision: revision });
      const staging = added.profiles.find((profile) => profile.key === 'staging')!;
      expect(added.revision).toBe(revision + 1);
      const renamed = await store.updateProfile(staging.id, { label: 'Pre-prod', expectedRevision: added.revision });
      expect(renamed.profiles.find((profile) => profile.id === staging.id)).toEqual({
        id: staging.id,
        key: 'staging',
        label: 'Pre-prod',
      });
    });

    it.each([
      ['an uppercase key', { key: 'Staging', label: 'Staging' }],
      ['a key starting with a digit', { key: '1st', label: 'First' }],
      ['a key over 32 characters', { key: `a${'b'.repeat(32)}`, label: 'Long' }],
      ['an empty label', { key: 'staging', label: '  ' }],
      ['a label over 64 characters', { key: 'staging', label: 'x'.repeat(65) }],
      ['a duplicate key', { key: 'default', label: 'Again' }],
    ])('refuses %s', async (_label, input) => {
      const { revision } = await store.snapshot();
      expect(await kind(store.createProfile({ ...input, expectedRevision: revision }))).toBe('invalid');
      expect((await store.snapshot()).revision).toBe(revision);
    });

    it('refuses a write made against an old revision', async () => {
      const { revision } = await store.snapshot();
      await store.createProfile({ key: 'staging', label: 'Staging', expectedRevision: revision });
      expect(await kind(store.createProfile({ key: 'qa', label: 'QA', expectedRevision: revision }))).toBe('conflict');
    });

    it('protects both the permanent profile and a different host preference', async () => {
      const target = await production();
      const moved = await store.setDefault(target.id, target.revision);
      for (const id of ['default', target.id]) {
        expect(await kind(store.deleteProfile(id, moved.revision))).toBe('refused');
      }
      expect(await store.snapshot()).toEqual(moved);
    });

    it('refuses retirement when usage is unknown or confirmed', async () => {
      const target = await production();
      const before = await store.snapshot();
      for (const source of [open(), open(async () => false)]) {
        expect(await kind(source.deleteProfile(target.id, target.revision))).toBe('refused');
        expect(await source.snapshot()).toEqual(before);
      }
    });

    it('keeps a deleted profile as a marker and gives a reused key a new id', async () => {
      await production();
      const snapshot = await store.snapshot();
      const removed = snapshot.profiles.find((profile) => profile.key === 'production')!;
      const verifyUnused = vi.fn(async () => true);
      const deleted = await open(verifyUnused).deleteProfile(removed.id, snapshot.revision);
      expect(verifyUnused).toHaveBeenCalledWith(expect.objectContaining({ query: expect.any(Function) }), removed.id);
      expect(deleted.deleted).toEqual([removed]);
      const again = await store.createProfile({
        key: 'production',
        label: 'Production',
        expectedRevision: deleted.revision,
      });
      expect(again.profiles.find((profile) => profile.key === 'production')!.id).not.toBe(removed.id);
    });

    it('reports an unknown profile as not found', async () => {
      const { revision } = await store.snapshot();
      expect(await kind(store.updateProfile('missing', { label: 'X', expectedRevision: revision }))).toBe('not-found');
      expect(await kind(store.setDefault('missing', revision))).toBe('not-found');
    });
  });

  describe('per-session resolution', () => {
    it('follows the default until the session picks its own profile', async () => {
      const target = await production();
      const before = await store.resolve('s1');
      expect(before).toMatchObject({ source: 'default', profile: { key: 'default' } });
      const after = await store.setSession('s1', target.id, before.generation);
      expect(after).toMatchObject({ source: 'session', profile: { key: 'production' } });
      expect(after.generation).toBeGreaterThan(before.generation);
      expect(await store.resolve('s2')).toMatchObject({ source: 'default', generation: before.generation });
    });

    it('fences only the sessions that follow the default when the default changes', async () => {
      const snapshot = await store.snapshot();
      const pinned = await store.setSession('pinned', snapshot.default.id, (await store.resolve('pinned')).generation);
      const follower = await store.resolve('follower');
      const target = await production();
      await store.setDefault(target.id, target.revision);
      expect(await store.resolve('pinned')).toEqual(pinned);
      const followerAfter = await store.resolve('follower');
      expect(followerAfter.profile.key).toBe('production');
      expect(followerAfter.generation).toBeGreaterThan(follower.generation);
    });

    it('moves the generation forward when an override is cleared, even back to the same profile', async () => {
      const start = await store.resolve('s1');
      const pinned = await store.setSession('s1', start.profile.id, start.generation);
      const cleared = await store.setSession('s1', null, pinned.generation);
      expect(cleared.source).toBe('default');
      expect(cleared.profile).toEqual(start.profile);
      expect(cleared.generation).toBeGreaterThan(pinned.generation);
    });

    it('refuses a session switch the person made against an old view', async () => {
      const start = await store.resolve('s1');
      await store.setSession('s1', start.profile.id, start.generation);
      expect(await kind(store.setSession('s1', null, start.generation))).toBe('conflict');
    });

    it('refuses retirement without changing the pinned session', async () => {
      const target = await production();
      const pinned = await store.setSession('s1', target.id, (await store.resolve('s1')).generation);
      expect(await kind(store.deleteProfile(target.id, target.revision))).toBe('refused');
      expect(await store.resolve('s1')).toEqual(pinned);
    });

    it.each([
      ['an empty id', ''],
      ['an oversized id', 'x'.repeat(201)],
    ])('refuses %s', async (_label, sessionId) => {
      expect(await kind(store.resolve(sessionId))).toBe('invalid');
    });

    it('refuses an unknown profile for a session', async () => {
      const start = await store.resolve('s1');
      expect(await kind(store.setSession('s1', 'missing', start.generation))).toBe('not-found');
    });
  });

  describe('notifications and availability', () => {
    it('notifies after each committed change and stops after unsubscribe', async () => {
      const listener = vi.fn();
      const stop = store.subscribe(listener);
      const { revision } = await store.snapshot();
      await store.createProfile({ key: 'staging', label: 'Staging', expectedRevision: revision });
      expect(listener).toHaveBeenCalledTimes(1);
      await kind(store.createProfile({ key: 'staging', label: 'Again', expectedRevision: revision + 1 }));
      expect(listener).toHaveBeenCalledTimes(1);
      stop();
      const start = await store.resolve('s1');
      await store.setSession('s1', start.profile.id, start.generation);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('notifies a second store over the same database', async () => {
      const listener = vi.fn();
      open().subscribe(listener);
      const start = await store.resolve('s1');
      await store.setSession('s1', start.profile.id, start.generation);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('reports a missing database as unavailable', async () => {
      const missing = createEnvironmentStore({ db: () => undefined });
      expect(await kind(missing.snapshot())).toBe('unavailable');
    });

    it('honours an aborted signal before reading', async () => {
      await expect(store.snapshot(AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
    });

    it('reads variables snapshots and views atomically across switches', async () => {
      const { revision } = await store.snapshot();
      await store.createProfile({ key: 'staging', label: 'Staging', expectedRevision: revision });
      const staging = (await store.snapshot()).profiles.find((p) => p.key === 'staging')!;
      await store.writeVariables('default', 0, [{ name: 'ENV_NAME', value: 'default' }]);
      await store.writeVariables(staging.id, 0, [{ name: 'ENV_NAME', value: 'staging' }]);

      const s1 = await store.resolveVariablesSnapshot('s1');
      expect(s1).toEqual({ profileId: 'default', generation: 1, variables: { ENV_NAME: 'default' } });

      await store.setSession('s1', staging.id, s1.generation);
      const s2 = await store.resolveVariablesSnapshot('s1');
      expect(s2).toEqual({ profileId: staging.id, generation: 2, variables: { ENV_NAME: 'staging' } });

      await store.setSession('s1', 'default', s2.generation);
      const s3 = await store.resolveVariablesSnapshot('s1');
      expect(s3).toEqual({ profileId: 'default', generation: 3, variables: { ENV_NAME: 'default' } });

      const view = await store.resolveView('s1');
      expect(view.effective.profile.id).toBe('default');
      expect(view.effective.generation).toBe(3);
      expect(view.snapshot.profiles.some((p) => p.id === staging.id)).toBe(true);
      expect(view.hostIdentity).toBe(await store.hostIdentity());

      await expect(store.resolveVariablesSnapshot('s1', AbortSignal.abort(new Error('stopped')))).rejects.toThrow(
        'stopped',
      );
      await expect(store.resolveView('s1', AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
    });
  });
});

it('drops only a purged session rows and tolerates a replay', async () => {
  await store.snapshot();
  for (const session of ['gone', 'kept']) {
    await db.connection.run(
      'INSERT INTO agimon_ai_po_environ_a7fc5b51_session (session_id, profile_id, generation) VALUES (?, NULL, 1)',
      session,
    );
    await db.connection.run(
      'INSERT INTO agimon_ai_po_environ_a7fc5b51_switch (session_id, request_id, profile_id, expected_generation, generation) VALUES (?, ?, NULL, 1, 2)',
      session,
      'r1',
    );
  }
  await removeEnvironmentSession('gone', environmentNamespace(db));
  await removeEnvironmentSession('gone', environmentNamespace(db));
  for (const table of ['agimon_ai_po_environ_a7fc5b51_session', 'agimon_ai_po_environ_a7fc5b51_switch'])
    expect(await db.connection.all(`SELECT session_id FROM ${table}`)).toEqual([{ session_id: 'kept' }]);
});
