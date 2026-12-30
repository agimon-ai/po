import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoSessionCommunicationEndpoint } from '@agimon-ai/po-core/hubChannel';
import { createSessionDeliveryService } from '@agimon-ai/po-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations from '../generated/migrations';
import { deliveryStorage } from '../src/services/networkDatabase/delivery';
import { createPeerReplayGuardAsync } from '../src/services/peerTransport';
import { createSessionDirectory, type SessionPresenceObservation } from '../src/services/sessionDirectory';
import { createSessionGroupStore } from '../src/services/sessionGroups';
import { createSessionGroupDeliveryAuthorizer } from '../src/services/sessionIntercom';
import { openDelivery } from './deliveryDatabase';
import { openTestGroupStore } from './groupDatabase';
import { replayDatabase } from './replayDatabase';

const directories: string[] = [];

function databasePath(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-stores-'));
  directories.push(directory);
  return path.join(directory, 'shared.sqlite');
}

function endpoint(sessionId: string): PoSessionCommunicationEndpoint & { publish: ReturnType<typeof vi.fn> } {
  return {
    sessionId,
    publish: vi.fn(() => false),
    subscribe: () => () => undefined,
    onPeerReady: () => () => undefined,
    close: () => undefined,
  };
}

function signed(signature: string): Request {
  return new Request('http://po.local/inbox', { method: 'POST', headers: { 'x-po-session-signature': signature } });
}

function presence(): SessionPresenceObservation {
  return {
    hostId: 'host-b',
    sessionId: 'session-b',
    hostIncarnation: 'boot',
    sessionIncarnation: 'runtime',
    sequence: 1,
    observedAt: Date.now(),
    staleAfterMs: 60_000,
    deliveryTarget: 'transport-target',
    reachability: 'reachable',
    runtime: 'ready',
    activity: 'fully_idle',
    voice: { eligible: false, readiness: 'not_ready' },
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Session stores on one shared database', () => {
  it('ships a single baseline per dialect and keeps replay expiry inclusive', async () => {
    for (const steps of [migrations[0].migrations.sqlite, migrations[0].migrations.postgres])
      expect(steps.map((step) => step.version)).toEqual([1]);
    const db = await replayDatabase();
    try {
      const guard = await createPeerReplayGuardAsync(db);
      expect(await guard.admit(signed('old'), 200000)).toBe(true);
      expect(await guard.admit(signed('old'), 500000)).toBe(false);
      expect(await guard.admit(signed('old'), 500001)).toBe(true);
    } finally {
      await db.close();
    }
  });
  it('opens groups, delivery, and the peer replay guard together without table collisions', async () => {
    const database = await replayDatabase(databasePath());
    try {
      const groups = await createSessionGroupStore({ connection: database });
      const delivery = await createSessionDeliveryService({
        storage: deliveryStorage(database),
        recipientKey: 'self',
        onError: vi.fn(),
        communication: endpoint('self'),
        authorizePeer: () => true,
        admitPrompt: async () => undefined,
      });
      const replay = await createPeerReplayGuardAsync(database);

      await groups.create('friends', 'operator', ['peer/host-a/session-a', 'peer/host-b/session-b']);
      const { deliveryId } = await delivery.deliver({ recipientKey: 'peer-key', kind: 'note', prompt: 'Hello' });
      expect(await replay.admit(signed('one'))).toBe(true);

      const tables = await database.raw.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      );
      expect(tables.map((t) => t.name)).toEqual(
        expect.arrayContaining(
          ['replays', 'replay_meta', 'inbox', 'outbox', 'groups', 'adoptions', 'enrollments'].map(
            (name) => database.prefix + '_' + name,
          ),
        ),
      );
      expect(await groups.get('friends')).toMatchObject({ revision: 1 });
      expect(await delivery.outbox(deliveryId)).toMatchObject({ recipientKey: 'peer-key', state: 'queued' });
      expect(await replay.admit(signed('one'))).toBe(false);

      await delivery.close();
      await groups.close();
      // A store reopened on the same database sees the others' rows untouched.
      const reopened = await createSessionGroupStore({ connection: database });
      expect(await reopened.get('friends')).toMatchObject({
        members: ['peer/host-a/session-a', 'peer/host-b/session-b'],
      });
    } finally {
      await database.close();
    }
  });
});

describe('asynchronous authorization', () => {
  it('keeps a peer denied when authorizePeer resolves false', async () => {
    const communication = endpoint('self');
    const authorizePeer = vi.fn(async () => false);
    const delivery = await createSessionDeliveryService({
      storage: await openDelivery(databasePath()),
      recipientKey: 'self',
      onError: vi.fn(),
      communication,
      authorizePeer,
      admitPrompt: async () => undefined,
    });
    try {
      await expect(delivery.deliver({ recipientKey: 'denied', kind: 'note', prompt: 'Hello' })).rejects.toThrow(
        /not an authorized communication peer/u,
      );
      const envelope = { deliveryId: 'd-1', kind: 'note', prompt: 'Hi', delivery: 'prompt', metadata: {} };
      expect(await delivery.receive?.('denied', 'po/session-delivery/envelope', envelope)).toBeUndefined();
      expect(await delivery.inbox()).toEqual([]);
      expect(communication.publish).not.toHaveBeenCalled();
      expect(authorizePeer).toHaveBeenCalled();
    } finally {
      await delivery.close();
    }
  });

  it('keeps a group delivery denied when the fallback resolves false', async () => {
    const groups = await openTestGroupStore(databasePath());
    try {
      const authorize = createSessionGroupDeliveryAuthorizer({
        selfReference: 'peer/host-a/session-a',
        groups,
        peerReference: () => undefined,
        fallback: async () => false,
      });
      expect(await authorize('denied', undefined)).toBe(false);
    } finally {
      await groups.close();
    }
  });

  it('keeps a session hidden when authorizeDiscovery resolves no grant', async () => {
    const directory = createSessionDirectory({ authorizeDiscovery: async () => undefined });
    directory.observe(presence());
    const listener = vi.fn();
    directory.subscribe('peer/host-a/caller', listener);
    expect(await directory.discover('peer/host-a/caller')).toEqual([]);
    expect(await directory.resolveDeliveryTarget('peer/host-a/caller', 'peer/host-b/session-b')).toBeUndefined();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith([]));
  });
});
