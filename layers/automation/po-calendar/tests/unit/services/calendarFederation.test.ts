import { describe, expect, it, vi } from 'vitest';

import { createCalendarApi } from '../../../src/services/calendarApi';
import { createCalendarFederation } from '../../../src/services/calendarFederation';
import { createCalendarScope } from '../../../src/services/calendarScope';
import { createCalendarStore } from '../../../src/services/calendarStore';
import { draft, scopeFixture } from './calendarScopeTestSupport';
import { calendarNamespace, eventInput, fixtureDatabase, fixtureStore } from './calendarTestSupport';

const caller = {
  principal: { issuer: 'https://identity.example', subject: 'person' },
  org: 'org',
  device: { keyId: 'device' },
};
describe('calendar federation ownership', () => {
  it('preserves existing event ids and keeps unowned globals private until locally claimed', async () => {
    const fixture = fixtureDatabase();
    try {
      const namespace = await calendarNamespace(fixture.poDb);
      const owners = [
        { level: 'global' as const },
        { level: 'workspace' as const, workspaceId: 'workspace' },
        {
          level: 'session' as const,
          workspaceId: 'workspace',
          sessionId: 'session',
        },
      ];
      for (const [index, owner] of owners.entries()) {
        const event = {
          ...eventInput({ owner }),
          id: `event-${index}`,
          homeHostId: 'home',
          revision: 1,
          status: 'active',
          nextDueAt: 100000,
          createdAt: 90000,
          updatedAt: 90000,
        };
        await namespace.connection.run(
          'INSERT INTO calendar_events (id,data) VALUES (?, ?)',
          event.id,
          JSON.stringify(event),
        );
      }
      const store = await createCalendarStore({ database: namespace.connection, hostId: 'home', now: fixture.now });
      const f = { ...fixture, store };
      try {
        const events = await f.store.list();
        expect(events.map((event) => [event.id, event.homeHostId])).toEqual([
          ['event-0', 'home'],
          ['event-1', 'home'],
          ['event-2', 'home'],
        ]);
        expect(events[1]!.owner).toEqual({
          level: 'workspace',
          workspaceId: 'workspace',
        });
        expect(events[2]!.owner).toEqual({
          level: 'session',
          workspaceId: 'workspace',
          sessionId: 'session',
        });
        const forOwner = (owner: (typeof events)[number]['owner']) =>
          createCalendarScope({
            owner,
            store: f.store,
            now: f.now,
            scheduler: { changed: vi.fn(), runNow: vi.fn() },
            directory: {
              workspaces: () => [],
              sessions: () => [],
              dormant: () => [],
              canonicalPath: async (value) => value,
            },
          });
        const federation = createCalendarFederation({
          store: f.store,
          forOwner,
        });
        const range = { from: 90000, to: 200000 };
        const before = (await federation.handle('list', { level: 'global' }, range, caller)) as {
          events: { id: string }[];
        };
        expect(before.events.map((event) => event.id)).not.toContain('event-0');
        expect(
          await forOwner({
            level: 'global',
            principal: caller.principal,
          }).listOwned(),
        ).toEqual([]);
        await expect(federation.handle('get', { level: 'global' }, { id: 'event-0' }, caller)).rejects.toMatchObject({
          status: 404,
        });
        await expect(f.store.claimGlobals(caller.principal, false)).rejects.toThrow('Only a local owner');
        await f.store.claimGlobals(caller.principal, true);
        expect(await federation.handle('get', { level: 'global' }, { id: 'event-0' }, caller)).toMatchObject({
          id: 'event-0',
          homeHostId: 'home',
          owner: { level: 'global', principal: caller.principal },
        });
        const after = (await federation.handle('list', { level: 'global' }, range, caller)) as {
          events: { id: string }[];
        };
        expect(after.events.map((event) => event.id)).toContain('event-0');
        await expect(
          federation.handle(
            'get',
            { level: 'global' },
            { id: 'event-0' },
            { ...caller, principal: { ...caller.principal, subject: 'other' } },
          ),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        await f.store.close();
      }
    } finally {
      await fixture.poDb.close();
    }
  });
});

it('routes verified C8 HTTP reads and writes through the scoped handler and refuses malformed caller stamps', async () => {
  const f = await scopeFixture();
  try {
    const privateEvent = await f.global.create(draft);
    const api = createCalendarApi(f.global, vi.fn(), undefined, f.store, f.scope);
    const mounted = api.start({ scope: 'host', onNotice: vi.fn() });
    const headers = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'device',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': JSON.stringify(caller),
    };
    const request = (
      url: string,
      init?: Omit<RequestInit, 'headers'> & {
        headers?: Record<string, string>;
      },
    ) =>
      mounted.fetch(
        new Request(`http://calendar${url}`, {
          ...init,
          headers: { ...headers, ...init?.headers },
        }),
      );
    const list = await request('/events?from=90000&to=200000');
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ events: [] });
    expect((await request(`/events/${privateEvent.id}`)).status).toBe(404);
    const created = await request('/events', {
      method: 'POST',
      body: JSON.stringify({ ...draft, destinationHostId: 'local' }),
    });
    expect(created.status).toBe(201);
    const event = (await created.json()) as {
      id: string;
      homeHostId: string;
      owner: unknown;
    };
    expect(event).toMatchObject({
      homeHostId: 'local',
      owner: { level: 'global', principal: caller.principal },
    });
    expect((await request(`/events/${event.id}`)).status).toBe(200);
    expect(
      (
        await request(`/events/${event.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: 'Changed',
            destinationHostId: 'local',
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(`/events/${event.id}/action`, {
          method: 'POST',
          body: JSON.stringify({
            action: 'pause',
            destinationHostId: 'elsewhere',
          }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(`/events/${event.id}/action`, {
          method: 'POST',
          body: JSON.stringify({ action: 'pause', destinationHostId: 'local' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request('/events?from=90000&to=200000', {
          headers: { 'x-po-api-caller-federation': '{}' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request('/claim', {
          method: 'POST',
          body: JSON.stringify(caller.principal),
        })
      ).status,
    ).toBe(403);
    const local = await mounted.fetch(
      new Request('http://calendar/claim', {
        method: 'POST',
        headers: {
          'x-po-api-caller-locality': 'local',
          'x-po-api-caller-step-up': 'not-required',
        },
        body: JSON.stringify(caller.principal),
      }),
    );
    expect(local.status).toBe(200);
    expect(await f.store.get(privateEvent.id)).toMatchObject({
      owner: { principal: caller.principal },
    });
  } finally {
    await f.store.close();
  }
});

it('drains C8 provider pages because partial results cannot carry a continuation cursor', async () => {
  const f = await fixtureStore();
  try {
    const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
    for (let index = 0; index < 205; index++) await f.store.create(eventInput({ owner }));
    const scope = createCalendarScope({
      owner,
      store: f.store,
      scheduler: { changed: vi.fn(), runNow: vi.fn() },
      now: f.now,
      directory: {
        workspaces: () => [],
        sessions: () => [],
        dormant: () => [],
        canonicalPath: async (value) => value,
      },
    });
    const federation = createCalendarFederation({
      store: f.store,
      forOwner: () => scope,
    });
    const result = (await federation.handle('list', owner, { from: 90000, to: 200000 }, caller)) as {
      events: unknown[];
    };
    expect(result.events).toHaveLength(205);
  } finally {
    await f.store.close();
  }
});

it('serves current hosted members private and shared CRUD/history/targets without trusting browser owners', async () => {
  const f = await scopeFixture();
  try {
    const hidden = await f.global.create(draft);
    const shared = await f.workspace.create(draft);
    let admitted = true;
    const api = createCalendarApi(f.global, vi.fn(), undefined, f.store, f.scope, async () => admitted);
    const mounted = api.start({ scope: 'host', onNotice: vi.fn() });
    const request = (path: string, init?: RequestInit) =>
      mounted.fetch(
        new Request(`http://calendar${path}`, {
          ...init,
          headers: {
            'x-po-api-caller-locality': 'remote',
            'x-po-api-caller-device-id': 'po-cloud-web',
            'x-po-api-caller-step-up': 'not-required',
            'x-po-api-caller-federation': JSON.stringify({
              ...caller,
              device: { keyId: 'session' },
            }),
          },
        }),
      );
    expect((await request('/targets')).status).toBe(200);
    const created = await request('/events', {
      method: 'POST',
      body: JSON.stringify(draft),
    });
    expect(created.status).toBe(201);
    const own = (await created.json()) as { id: string; owner: unknown };
    expect(own.owner).toEqual({ level: 'global', principal: caller.principal });
    expect((await request(`/events/${hidden.id}/history`)).status).toBe(404);
    expect((await request(`/events/${hidden.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await request(`/events/${shared.id}/history`)).status).toBe(200);
    expect(
      (
        await request(`/events/${shared.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ title: 'Shared changed' }),
        })
      ).status,
    ).toBe(200);
    expect((await request(`/events/${own.id}/pause`, { method: 'POST' })).status).toBe(200);
    expect((await request(`/events/${own.id}`, { method: 'DELETE' })).status).toBe(200);
    admitted = false;
    expect((await request('/targets')).status).toBe(403);
    expect((await request(`/events/${shared.id}/history`)).status).toBe(403);
  } finally {
    await f.store.close();
  }
});

it('applies a sender revision on the receiving store and refuses a stale one without changing the event', async () => {
  const f = await scopeFixture();
  try {
    const api = createCalendarApi(f.global, vi.fn(), undefined, f.store, f.scope);
    const mounted = api.start({ scope: 'host', onNotice: vi.fn() });
    const headers = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'device',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': JSON.stringify(caller),
    };
    const send = (url: string, method: string, body: unknown) =>
      mounted.fetch(
        new Request(`http://calendar${url}`, {
          method,
          headers,
          body: JSON.stringify(body),
        }),
      );
    const created = (await (await send('/events', 'POST', { ...draft, destinationHostId: 'local' })).json()) as {
      id: string;
      revision: number;
    };
    const stale = created.revision + 5;
    expect(
      (
        await send(`/events/${created.id}`, 'PATCH', {
          title: 'Late',
          destinationHostId: 'local',
          expectedRevision: stale,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await send(`/events/${created.id}/action`, 'POST', {
          action: 'cancel',
          destinationHostId: 'local',
          expectedRevision: stale,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await send(`/events/${created.id}`, 'PATCH', {
          title: 'Late',
          destinationHostId: 'local',
          expectedRevision: 'x',
        })
      ).status,
    ).toBe(400);
    expect(await f.store.get(created.id)).toMatchObject({
      title: draft.title,
      status: 'active',
      revision: created.revision,
    });
    expect(
      (
        await send(`/events/${created.id}`, 'PATCH', {
          title: 'Ok',
          destinationHostId: 'local',
          expectedRevision: created.revision,
        })
      ).status,
    ).toBe(200);
    expect(await f.store.get(created.id)).toMatchObject({
      title: 'Ok',
      revision: created.revision + 1,
    });
    expect(
      (
        await send(`/events/${created.id}/action`, 'POST', {
          action: 'cancel',
          destinationHostId: 'local',
          expectedRevision: created.revision + 1,
        })
      ).status,
    ).toBe(200);
  } finally {
    await f.store.close();
  }
});
