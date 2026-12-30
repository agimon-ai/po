import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Effect, PubSub } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionGroupRevisionError } from '../src/dataTypes/SessionGroupRevisionError';
import {
  createSessionDirectory,
  makeDirectoryScheduler,
  type SessionPresenceObservation,
} from '../src/services/sessionDirectory';
import { openTestGroupStore } from './groupDatabase';

const directories: string[] = [];

function databasePath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-groups-'));
  directories.push(directory);
  return path.join(directory, 'groups.sqlite');
}

function presence(sequence = 1): SessionPresenceObservation {
  return {
    hostId: 'host-b',
    sessionId: 'session-1',
    hostIncarnation: 'boot-1',
    sessionIncarnation: 'runtime-1',
    sequence,
    observedAt: 1_000,
    staleAfterMs: 100,
    label: 'private-label',
    deliveryTarget: 'peer/host-b/session-1',
    reachability: 'reachable',
    runtime: 'ready',
    activity: 'fully_idle',
    voice: { eligible: true, readiness: 'not_ready' },
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('truthful Session discovery', () => {
  it('filters every read, exposes qualified references and independent fresh facts, then expires facts to unknown', async () => {
    let now = 1_050;
    let permitted = true;
    const directory = createSessionDirectory({
      now: () => now,
      authorizeDiscovery: () => (permitted ? { label: 'Approved peer', capabilities: ['message'] } : undefined),
    });
    expect(directory.observe(presence())).toBe(true);

    expect(await directory.discover('peer/host-a/caller')).toEqual([
      expect.objectContaining({
        reference: 'peer/host-b/session-1',
        label: 'Approved peer',
        capabilities: ['message'],
        fresh: true,
        reachability: 'reachable',
        runtime: 'ready',
        activity: 'fully_idle',
        voice: { eligible: true, readiness: 'not_ready' },
        hostIncarnation: 'boot-1',
        sessionIncarnation: 'runtime-1',
        sequence: 1,
      }),
    ]);
    permitted = false;
    expect(await directory.discover('peer/host-a/caller')).toEqual([]);
    permitted = true;
    now = 1_101;
    expect((await directory.discover('peer/host-a/caller'))[0]).toMatchObject({
      fresh: false,
      reachability: 'unknown',
      runtime: 'unknown',
      activity: 'unknown',
      voice: { eligible: 'unknown', readiness: 'unknown' },
    });
  });

  it('requires a replacement snapshot after a sequence gap and does not persist trusted observations', async () => {
    const directory = createSessionDirectory({ authorizeDiscovery: () => ({ capabilities: [] }) });
    expect(directory.observe(presence())).toBe(true);
    expect(directory.observe(presence(3))).toBe(false);
    expect(directory.observe(presence(2))).toBe(false);
    expect((await directory.discover('peer/host-a/caller'))[0]).toMatchObject({ runtime: 'unknown' });

    directory.replaceHostSnapshot('host-b', 'boot-1', [presence(3)]);
    expect((await directory.discover('peer/host-a/caller'))[0]).toMatchObject({ sequence: 3 });
    expect(
      await createSessionDirectory({ authorizeDiscovery: () => ({ capabilities: [] }) }).discover('caller'),
    ).toEqual([]);
  });

  it('drops a stale discovery result if the snapshot changes during authorization', async () => {
    let authorize!: () => void;
    const waiting = new Promise<void>((resolve) => {
      authorize = resolve;
    });
    const directory = createSessionDirectory({
      authorizeDiscovery: async () => {
        await waiting;
        return { capabilities: ['message'] };
      },
    });
    directory.observe(presence());
    const discovery = directory.discover('peer/host-a/caller');
    directory.replaceHostSnapshot('host-b', 'boot-1', []);
    authorize();
    await expect(discovery).resolves.toEqual([]);
  });
  it('reauthorizes scoped subscription invalidations and stops sending after unsubscribe', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let permitted = true;
          const directory = createSessionDirectory({
            schedule: yield* makeDirectoryScheduler,
            invalidations: yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown),
            authorizeDiscovery: () => (permitted ? { capabilities: ['message'] } : undefined),
          });
          const listener = vi.fn();
          directory.observe(presence());
          const unsubscribe = directory.subscribe('peer/host-a/caller', listener);
          yield* Effect.promise(() => vi.waitFor(() => expect(listener.mock.lastCall?.[0]).toHaveLength(1)));
          permitted = false;
          directory.hostDisconnected('host-b');
          yield* Effect.promise(() => vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith([])));
          unsubscribe();
          listener.mockClear();
          directory.replaceHostSnapshot('host-b', 'boot-1', [presence(2)]);
          yield* Effect.yieldNow;
          expect(listener).not.toHaveBeenCalled();
        }),
      ),
    );
  });
});

describe('Session communication groups', () => {
  it('rolls back a partially enrolled batch and preserves the revision', async () => {
    const store = await openTestGroupStore(databasePath());
    try {
      const original = await store.create('group-1', 'operator', ['peer/a/one']);
      await expect(
        store.mutate({
          groupId: 'group-1',
          authority: 'operator',
          expectedRevision: 1,
          add: ['peer/b/two', 'invalid'],
        }),
      ).rejects.toThrow(/qualified reference/u);
      expect(await store.get('group-1')).toEqual(original);
      expect(await store.groupsFor('peer/b/two')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('persists explicit membership and rejects stale or unauthorized mutation', async () => {
    const file = databasePath();
    let store = await openTestGroupStore(file);
    const created = await store.create('group-1', 'operator', ['peer/host-a/session-1', 'peer/host-b/session-1']);
    expect(created).toMatchObject({ revision: 1, ownerAuthority: 'operator' });
    expect(await store.canMessage('group-1', 'peer/host-a/session-1', 'peer/host-b/session-1')).toBe(true);
    await expect(
      store.mutate({ groupId: 'group-1', authority: 'other', expectedRevision: 1, remove: [] }),
    ).rejects.toThrow(/cannot manage/u);
    await store.mutate({
      groupId: 'group-1',
      authority: 'operator',
      expectedRevision: 1,
      add: ['peer/host-c/session-1'],
    });
    await expect(
      store.mutate({ groupId: 'group-1', authority: 'operator', expectedRevision: 1, remove: [] }),
    ).rejects.toThrow(SessionGroupRevisionError);
    await store.close();

    store = await openTestGroupStore(file);
    expect(await store.get('group-1')).toMatchObject({
      revision: 2,
      members: ['peer/host-a/session-1', 'peer/host-b/session-1', 'peer/host-c/session-1'],
    });
    await store.close();
  });

  it('removes communication authority immediately without granting unrelated capabilities', async () => {
    const store = await openTestGroupStore(databasePath());
    await store.create('group-1', 'operator', ['peer/host-a/session-1', 'peer/host-b/session-1']);
    const updated = await store.mutate({
      groupId: 'group-1',
      authority: 'operator',
      expectedRevision: 1,
      remove: ['peer/host-b/session-1'],
    });
    expect(updated).toMatchObject({ revision: 2, members: ['peer/host-a/session-1'] });
    expect(await store.canMessage('group-1', 'peer/host-a/session-1', 'peer/host-b/session-1')).toBe(false);
    expect(updated).not.toHaveProperty('controls');
    expect(updated).not.toHaveProperty('voice');
    await store.close();
  });
});
