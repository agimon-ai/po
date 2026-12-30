import { vi, describe, expect, it } from 'vitest';

import { createCalendarApi } from '../../../src/services/calendarApi';
import {
  calendarHostPairGrantOperation,
  createCalendarHostPair,
  type CalendarHostPairGrant,
  type CalendarHostPairPorts,
} from '../../../src/services/calendarHostPair';
import { createCalendarScope } from '../../../src/services/calendarScope';
import type { CalendarOwner } from '../../../src/types/calendar';
import { eventInput, fixtureStore } from './calendarTestSupport';

const owner = { issuer: 'https://identity.example', subject: 'person' };
const teammate = { issuer: 'https://identity.example', subject: 'teammate' };
const OPS = (['list', 'get', 'update', 'action'] as const).map(calendarHostPairGrantOperation);

const pairGrant = (calling: string, target: string, patch: Partial<CalendarHostPairGrant['payload']> = {}) =>
  ({
    ownerDeviceConsent: true,
    revoked: false,
    payload: {
      ...owner,
      grantId: `grant-${calling}-${target}`,
      deviceKeyId: 'device',
      networkId: 'net',
      workspaceId: '',
      callingHostId: calling,
      targetHostId: target,
      operations: OPS,
      constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair' },
      notBefore: 0,
      redelegable: false,
      issuedAt: 0,
      expiresAt: 10_000_000,
      ...patch,
    },
  }) as CalendarHostPairGrant;

/** Two fixture hosts, A (the coordinator's) and B, joined only through the pair's admitted send. */
async function twoHosts() {
  const b = await fixtureStore(':memory:', undefined, { hostId: 'host-b' });
  const world = {
    now: 1000,
    roster: {
      hosts: [
        { hostId: 'host-a', owner },
        { hostId: 'host-b', owner },
      ],
      expiresAt: 100_000,
    } as
      | { hosts: { hostId: string; owner: typeof owner; enrollmentGeneration?: number }[]; expiresAt: number }
      | undefined,
    grants: new Map<string, CalendarHostPairGrant>([['host-a>host-b', pairGrant('host-a', 'host-b')]]),
    sent: [] as unknown[],
    receiver: { principal: owner, hostId: 'host-a' } as { principal: typeof owner; hostId: string },
  };
  const scopeFor = (store: typeof b.store) => (target: CalendarOwner) =>
    createCalendarScope({
      owner: target,
      store,
      now: () => world.now,
      scheduler: { changed: vi.fn(), runNow: vi.fn() },
      directory: { workspaces: () => [], sessions: () => [], dormant: () => [], canonicalPath: async (v) => v },
    });
  const ports = (self: string): CalendarHostPairPorts => ({
    now: () => world.now,
    self: () => ({ hostId: self, owner }),
    roster: async () => world.roster,
    grant: async ({ callingHostId, targetHostId }) => world.grants.get(`${callingHostId}>${targetHostId}`),
    send: async (request) => {
      world.sent.push(request);
      return receiver.handle(
        { principal: world.receiver.principal, hostId: world.receiver.hostId, grantId: request.grantId },
        request.operation,
        request.body,
      );
    },
  });
  const receiver = createCalendarHostPair({ ports: ports('host-b'), store: b.store, forOwner: scopeFor(b.store) });
  const sender = createCalendarHostPair({
    ports: ports('host-a'),
    store: { get: async () => undefined },
    forOwner: () => {
      throw new Error('The sender never writes locally.');
    },
  });
  const event = await b.store.create(eventInput({ owner: { level: 'global', principal: owner } }));
  return {
    world,
    sender,
    receiver,
    event,
    store: b.store,
    close: async () => {
      await b.store.close();
      await b.poDb.close();
    },
  };
}

describe('calendar owned-host pair', () => {
  it('lists, reads, and changes an owned host event at the reviewed revision', async () => {
    const f = await twoHosts();
    try {
      await expect(f.sender.hosts(owner)).resolves.toEqual([{ hostId: 'host-b' }]);
      const page = await f.sender.list(owner, 'host-b', {});
      expect(page.events.map((entry) => entry.id)).toContain(f.event.id);
      const updated = await f.sender.update(owner, 'host-b', f.event.id, { title: 'Moved' }, f.event.revision);
      expect(updated).toMatchObject({ title: 'Moved', revision: f.event.revision + 1 });
      // The same reviewed revision cannot be replayed once the event moved on.
      await expect(
        f.sender.update(owner, 'host-b', f.event.id, { title: 'Again' }, f.event.revision),
      ).rejects.toThrow();
      expect((await f.store.get(f.event.id))?.title).toBe('Moved');
      const paused = await f.sender.action(owner, 'host-b', f.event.id, 'pause', updated.revision);
      expect(paused.status).toBe('paused');
      await expect(f.sender.action(owner, 'host-b', f.event.id, 'run-now' as never, paused.revision)).rejects.toThrow(
        'Only pause',
      );
    } finally {
      await f.close();
    }
  });

  it('refuses when the pair is stale, revoked, replaced, widened or consented by someone else', async () => {
    const f = await twoHosts();
    try {
      const attempt = () => f.sender.update(owner, 'host-b', f.event.id, { title: 'X' }, f.event.revision);
      const key = 'host-a>host-b';
      const good = f.world.grants.get(key)!;
      for (const bad of [
        { ...good, revoked: true },
        { ...good, ownerDeviceConsent: false },
        pairGrant('host-a', 'host-b', { workspaceId: 'workspace' }),
        pairGrant('host-a', 'host-b', { operations: ['calendar.workspace.update'] }),
        pairGrant('host-a', 'host-b', { constraints: { package: '@agimon-ai/po-calendar' } }),
        pairGrant('host-a', 'host-b', {
          constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair', extra: 1 },
        }),
        pairGrant('host-a', 'host-b', { subject: 'teammate' }),
        pairGrant('host-a', 'host-b', { expiresAt: 999 }),
        pairGrant('host-a', 'host-b', { notBefore: 5000 }),
        pairGrant('host-a', 'host-b', { operations: [calendarHostPairGrantOperation('list')] }),
        pairGrant('host-a', 'host-b', { targetEnrollmentGeneration: 2 }),
      ]) {
        f.world.grants.set(key, bad);
        await expect(attempt()).rejects.toThrow('consent');
      }
      f.world.grants.delete(key);
      await expect(attempt()).rejects.toThrow('consent');
      f.world.grants.set(key, good);
      f.world.roster = { ...f.world.roster!, expiresAt: 1000 };
      await expect(attempt()).rejects.toThrow('roster');
      f.world.roster = undefined;
      await expect(attempt()).rejects.toThrow('roster');
      f.world.roster = {
        hosts: [
          { hostId: 'host-a', owner },
          { hostId: 'host-b', owner: teammate },
        ],
        expiresAt: 100_000,
      };
      await expect(attempt()).rejects.toThrow('same owner');
      expect(f.world.sent).toEqual([]);
      expect((await f.store.get(f.event.id))?.title).toBe('Check status');
    } finally {
      await f.close();
    }
  });

  it('refuses a teammate, a role that is no longer the owner, this host, and a missing revision', async () => {
    const f = await twoHosts();
    try {
      await expect(f.sender.list(teammate, 'host-b', {})).rejects.toThrow('Home coordinator');
      await expect(f.sender.list(owner, 'host-a', {})).rejects.toThrow('Home coordinator');
      await expect(f.sender.hosts(teammate)).resolves.toEqual([]);
      await expect(f.sender.update(owner, 'host-b', f.event.id, { title: 'X' }, 0)).rejects.toThrow('revision');
      // The receiver also checks: a teammate's stamped caller, an unlisted sender and a stale grant id.
      f.world.receiver = { principal: teammate, hostId: 'host-a' };
      await expect(f.sender.list(owner, 'host-b', {})).rejects.toThrow('same owner');
      f.world.receiver = { principal: owner, hostId: 'host-c' };
      await expect(f.sender.list(owner, 'host-b', {})).rejects.toThrow();
      f.world.receiver = { principal: owner, hostId: 'host-a' };
      await expect(
        f.receiver.handle({ principal: owner, hostId: 'host-a', grantId: 'old' }, 'list', {}),
      ).rejects.toThrow('current consent');
      await expect(
        f.receiver.handle({ principal: owner, hostId: 'host-a', grantId: 'grant-host-a-host-b' }, 'run-now', {}),
      ).rejects.toThrow('Unsupported');
      await expect(
        f.receiver.handle({ principal: owner, hostId: 'host-a', grantId: 'grant-host-a-host-b' }, 'update', {
          id: f.event.id,
          patch: { title: 'X' },
          expectedRevision: f.event.revision,
          destinationHostId: 'host-z',
        }),
      ).rejects.toThrow('destination');
    } finally {
      await f.close();
    }
  });

  it('is off without a host binding and mounts only the admitted route', async () => {
    const off = createCalendarHostPair({
      ports: {
        now: () => 0,
        self: () => undefined,
        roster: async () => undefined,
        grant: async () => undefined,
        send: async () => 1,
      },
      store: { get: async () => undefined },
      forOwner: () => {
        throw new Error('unreachable');
      },
    });
    await expect(off.list(owner, 'host-b', {})).rejects.toThrow();
    await expect(off.hosts(owner)).resolves.toEqual([]);
    const f = await twoHosts();
    try {
      const scope = createCalendarScope({
        owner: { level: 'global', principal: owner },
        store: f.store,
        now: () => 1000,
        scheduler: { changed: vi.fn(), runNow: vi.fn() },
        directory: { workspaces: () => [], sessions: () => [], dormant: () => [], canonicalPath: async (v) => v },
      });
      const api = createCalendarApi(scope, vi.fn(), undefined, f.store, undefined, undefined, f.receiver).start({
        scope: 'session',
        onNotice: vi.fn(),
      });
      const stamp = (via?: unknown) =>
        JSON.stringify({ principal: owner, org: 'org', device: { keyId: 'device' }, ...(via ? { via } : {}) });
      const call = (path: string, via?: unknown, method = 'POST') =>
        api.fetch(
          new Request(`http://host${path}`, {
            method,
            headers: {
              'x-po-api-caller-federation': stamp(via),
              'x-po-api-caller-locality': 'remote',
              'x-po-api-caller-device-id': 'device',
              'x-po-api-caller-step-up': 'not-required',
            },
            ...(method === 'POST' ? { body: '{}' } : {}),
          }),
        );
      const via = { callingHostId: 'host-a', grantId: 'grant-host-a-host-b' };
      expect((await call('/host-pair/list', via)).status).toBe(200);
      expect((await call('/host-pair/list')).status).toBe(403);
      expect((await call('/host-pair/list', via, 'GET')).status).toBe(403);
      expect((await call('/host-pair/run-now', via)).status).not.toBe(200);
      expect((await call('/host-pair/list', { ...via, grantId: 'old' })).status).toBe(403);
    } finally {
      await f.close();
    }
  });
});
