import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { describe, expect, it, vi } from 'vitest';

import { CalendarReadError } from '../../src/dataTypes/calendarFederationErrors';
import {
  calendarPairingPrefix,
  calendarReference,
  calendarDisplayEvents,
  cloudFirstEvents,
  joinCalendarActions,
  memoryCalendarSnapshots,
  loadPersonalCalendar,
  mergeCalendarResults,
  type CalendarPartial,
} from '../../src/extensions/(frontend)/fill/_components/calendarFederation';
import type { CalendarEvent } from '../../src/types/calendar';

const principal = { issuer: 'https://identity.example', subject: 'person' };
const event = (homeHostId: string, person = principal): CalendarEvent => ({
  id: 'same-id',
  homeHostId,
  title: 'Daily review',
  prompt: 'Review',
  owner: { level: 'global', principal: person },
  target: { kind: 'existingSession', sessionId: 'session' },
  schedule: { kind: 'interval', seconds: 300 },
  status: 'active',
  revision: 1,
  nextDueAt: 300000,
  createdAt: 0,
  updatedAt: 0,
});
const ok = (hostId: string, items: CalendarEvent[]): CalendarPartial => ({
  hostId,
  fetchedAt: 100,
  status: 'ok',
  items,
});

describe('personal calendar federation', () => {
  it('keeps the same event id on two homes, deduplicates only the full reference', () => {
    const a = event('a');
    const b = event('b');
    const merged = mergeCalendarResults([ok('a', [a]), ok('b', [b, a])], principal);
    expect(merged.events.map(calendarReference)).toEqual(['a/same-id', 'b/same-id']);
  });
  it('never merges another principal or an unclaimed global', () => {
    const unclaimed = { ...event('legacy'), owner: { level: 'global' as const } };
    const merged = mergeCalendarResults(
      [
        ok('a', [
          event('a'),
          event('other', { ...principal, subject: 'someone-else' }),
          event('issuer', { ...principal, issuer: 'https://other.example' }),
          unclaimed,
        ]),
      ],
      principal,
    );
    expect(merged.events.map(calendarReference)).toEqual(['a/same-id']);
    expect(mergeCalendarResults([ok('a', [event('a')])]).events).toEqual([]);
  });
  it('keeps unavailable and denied provider rows alongside saved events', () => {
    const results: CalendarPartial[] = [
      ok('a', [event('a')]),
      { hostId: 'offline', fetchedAt: 100, status: 'unavailable', items: [] },
      { hostId: 'private', fetchedAt: 100, status: 'denied', items: [] },
    ];
    const merged = mergeCalendarResults(results, principal);
    expect(merged.events).toHaveLength(1);
    expect(merged.unavailable.map((row) => [row.hostId, row.status])).toEqual([
      ['offline', 'unavailable'],
      ['private', 'denied'],
    ]);
  });
  it('fans out only to the same person and settles offline and failing hosts separately', async () => {
    const read = vi.fn(async (host: string) => {
      if (host === 'broken') throw new Error('network');
      return [event(host)];
    });
    const results = await loadPersonalCalendar(
      [
        { hostId: 'a', label: 'A', person: principal, connected: true },
        { hostId: 'broken', label: 'Broken', person: principal, connected: true },
        { hostId: 'offline', label: 'Offline', person: principal, connected: false },
        { hostId: 'other', label: 'Other', person: { ...principal, subject: 'someone-else' }, connected: true },
        { hostId: 'unassociated', label: 'Unassociated', connected: true },
      ],
      principal,
      read,
      () => 100,
    );
    expect(read.mock.calls.map(([host]) => host)).toEqual(['a', 'broken']);
    expect(results.map((row) => [row.hostId, row.status, row.fetchedAt])).toEqual([
      ['a', 'ok', 100],
      ['broken', 'unavailable', 100],
      ['offline', 'unavailable', 100],
    ]);
  });
});

describe('unlinked computers in the personal join', () => {
  // An unlinked hub names every event's home 'local' and claims no account.
  const local = (): CalendarEvent => ({ ...event('local'), owner: { level: 'global' } });

  it('admits an unlinked computer by its pairing, never as an account, and keeps same-id events apart', async () => {
    const read = vi.fn(async (_host: string) => [local()]);
    const results = await loadPersonalCalendar(
      [
        { hostId: 'pair-a', label: 'A', connected: true, unlinked: true },
        { hostId: 'pair-b', label: 'B', connected: true, unlinked: true },
        { hostId: 'other', label: 'Other', person: { ...principal, subject: 'someone-else' }, connected: true },
      ],
      undefined,
      read,
      () => 100,
    );
    expect(read.mock.calls.map(([host]) => host)).toEqual(['pair-a', 'pair-b']);
    expect(calendarDisplayEvents(results, undefined).map(calendarReference)).toEqual([
      'pair-a/same-id',
      'pair-b/same-id',
    ]);
  });

  it('keeps unlinked rows beside an account and still drops another account and unclaimed linked rows', () => {
    const merged = mergeCalendarResults(
      [
        ok('a', [event('a'), { ...event('a'), id: 'unclaimed', owner: { level: 'global' } }]),
        { ...ok('pair-b', [{ ...local(), homeHostId: 'pair-b' }]), unlinked: true },
      ],
      principal,
    );
    expect(merged.events.map(calendarReference)).toEqual(['a/same-id', 'pair-b/same-id']);
  });

  it('saves an unlinked computer offline under its pairing and clears it when a read is denied', async () => {
    const storage = memoryCalendarSnapshots();
    const remove = vi.spyOn(storage, 'remove');
    const snapshot = { storage, context: 'day', current: () => true };
    const host = { hostId: 'pair-b', label: 'B', connected: true, unlinked: true };
    await loadPersonalCalendar(
      [host],
      undefined,
      async () => [local()],
      () => 100,
      snapshot,
    );
    const offline = await loadPersonalCalendar(
      [{ ...host, connected: false }],
      undefined,
      async () => [],
      () => 100,
      snapshot,
    );
    expect(calendarDisplayEvents(offline, undefined).map(calendarReference)).toEqual(['pair-b/same-id']);
    await loadPersonalCalendar(
      [host],
      undefined,
      async () => {
        throw new CalendarReadError({ message: 'Denied', status: 403 });
      },
      () => 100,
      snapshot,
    );
    expect(remove).toHaveBeenCalledWith(calendarPairingPrefix('pair-b'));
    const after = await loadPersonalCalendar(
      [{ ...host, connected: false }],
      undefined,
      async () => [],
      () => 100,
      snapshot,
    );
    expect(calendarDisplayEvents(after, undefined)).toEqual([]);
  });
});

// C8 is a host route, so this seam checks its exact path as well as named writes.
describe('workspace calendar home forwarding', () => {
  it('keeps provider references, renders partial provenance, and names only the event home on writes', async () => {
    const { createApiClient } = await import('@agimon-ai/po-core/web');
    const { routes } = await import('../../src/types/apiRoutes');
    const { calendarWorkspaceClient } =
      await import('../../src/extensions/(frontend)/fill/_components/calendarWorkspace.native');
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify(
          body.destinationHostId
            ? [ok(body.destinationHostId, [event(body.destinationHostId)])]
            : [
                ok('a', [event('a')]),
                ok('b', [event('b')]),
                { hostId: 'offline', fetchedAt: 100, status: 'unavailable', items: [] },
                { hostId: 'private', fetchedAt: 100, status: 'denied', items: [] },
              ],
        ),
      );
    });
    const api = createApiClient(routes, {
      scopes: ['workspace'],
      basePath: 'calendar',
      transport: request,
      sessionAddress: () => ({ scope: 'session', workspaceId: 'work', sessionId: 'session' }),
    });
    const provenance = vi.fn();
    const client = calendarWorkspaceClient(api.workspace('work/space'), 'work/space', request, provenance);
    const list = await client.list({ query: { status: 'open' } });
    expect(request.mock.calls[0]![0]).toBe('/api/network/workspaces/work%2Fspace/calendar/list');
    expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toEqual({ input: { query: { status: 'open' } } });
    expect(list.ok && list.data.events.map((row) => row.id)).toEqual(['a/same-id', 'b/same-id']);
    expect(provenance.mock.calls[0]![0].map((row: CalendarPartial) => row.status)).toEqual([
      'ok',
      'ok',
      'unavailable',
      'denied',
    ]);
    await client.pause({ params: { id: 'b/same-id' } });
    expect(request.mock.calls[1]![0]).toBe('/api/network/workspaces/work%2Fspace/calendar/action');
    expect(JSON.parse(request.mock.calls[1]![1]!.body as string)).toEqual({
      destinationHostId: 'b',
      input: { id: 'same-id', action: 'pause' },
    });
    await expect(client.pause({ params: { id: 'unknown/same-id' } })).rejects.toThrow('Reload');
    expect(request).toHaveBeenCalledTimes(2);
    await expect(client.create({ body: { title: 'Review' } })).rejects.toThrow('destination');
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('last-success calendar snapshots', () => {
  const hosts = [{ hostId: 'a', label: 'A', person: principal, connected: true }];
  const now = () => 100;
  it('retains offline rows separately from failed results and purges every range on denial', async () => {
    const storage = memoryCalendarSnapshots();
    const snapshot = { storage, context: 'workspace/day1', current: () => true };
    await loadPersonalCalendar(hosts, principal, async () => [event('a')], now, snapshot);
    await loadPersonalCalendar(hosts, principal, async () => [event('a')], now, {
      ...snapshot,
      context: 'workspace/day2',
    });
    const offline = [{ ...hosts[0]!, connected: false }];
    const result = await loadPersonalCalendar(offline, principal, async () => [], now, snapshot);
    expect(result[0]).toMatchObject({ status: 'unavailable', items: [], lastKnown: [event('a')] });
    expect(mergeCalendarResults(result, principal).events).toEqual([]);
    expect(calendarDisplayEvents(result, principal)).toEqual([event('a')]);
    const denied = await loadPersonalCalendar(
      hosts,
      principal,
      async () => {
        throw new CalendarReadError({ message: 'Denied', status: 403 });
      },
      now,
      snapshot,
    );
    expect(calendarDisplayEvents(denied, principal)).toEqual([]);
    expect(denied[0]?.status).toBe('denied');
    const secondRange = await loadPersonalCalendar(offline, principal, async () => [], now, {
      ...snapshot,
      context: 'workspace/day2',
    });
    expect(calendarDisplayEvents(secondRange, principal)).toEqual([]);
  });
  it('isolates issuer, subject, context and range, and drops a late success after context removal', async () => {
    const storage = memoryCalendarSnapshots();
    const snapshot = { storage, context: 'workspace/day1', current: () => true };
    await loadPersonalCalendar(hosts, principal, async () => [event('a')], now, snapshot);
    for (const person of [
      { ...principal, subject: 'B' },
      { ...principal, issuer: 'other' },
    ]) {
      const result = await loadPersonalCalendar(
        [{ ...hosts[0]!, person, connected: false }],
        person,
        async () => [],
        now,
        snapshot,
      );
      expect(calendarDisplayEvents(result, person)).toEqual([]);
    }
    const offline = [{ ...hosts[0]!, connected: false }];
    const range = await loadPersonalCalendar(offline, principal, async () => [], now, {
      ...snapshot,
      context: 'workspace/day2',
    });
    expect(calendarDisplayEvents(range, principal)).toEqual([]);
    await loadPersonalCalendar(hosts, principal, async () => [event('a')], now, {
      ...snapshot,
      context: 'late',
      current: () => false,
    });
    const late = await loadPersonalCalendar(offline, principal, async () => [], now, { ...snapshot, context: 'late' });
    expect(calendarDisplayEvents(late, principal)).toEqual([]);
  });
  it('never merges items supplied in a failed partial result', () => {
    // A malformed peer could send items with a failure; the contract types forbid it, the merge must still drop them.
    const failed = { hostId: 'a', fetchedAt: 100, status: 'error', items: [event('a')] } as unknown as CalendarPartial;
    expect(mergeCalendarResults([failed], principal).events).toEqual([]);
    expect(calendarDisplayEvents([failed], principal)).toEqual([]);
  });
});

it('preserves the workspace history cursor and sends it only to the recorded event home', async () => {
  const { createApiClient } = await import('@agimon-ai/po-core/web');
  const { routes } = await import('../../src/types/apiRoutes');
  const { calendarWorkspaceClient } =
    await import('../../src/extensions/(frontend)/fill/_components/calendarWorkspace.native');
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    if (!body.destinationHostId) return Response.json([ok('a', [event('a')])]);
    return Response.json([
      { hostId: 'a', status: 'ok', fetchedAt: 100, items: [{ occurrences: [], cursor: 'next/page' }] },
    ]);
  });
  const api = createApiClient(routes, {
    scopes: ['workspace'],
    basePath: 'calendar',
    transport: request,
    sessionAddress: () => ({ scope: 'session', workspaceId: 'w', sessionId: 'session' }),
  });
  const client = calendarWorkspaceClient(api.workspace('w'), 'w', request, () => {});
  await client.list();
  const page = await client.history({ params: { id: 'a/same-id' }, query: { cursor: 'old/page' } });
  expect(page.ok && page.data).toEqual({ occurrences: [], cursor: 'next/page' });
  expect(JSON.parse(request.mock.calls[1]![1]!.body as string)).toEqual({
    destinationHostId: 'a',
    input: { id: 'same-id', cursor: 'old/page' },
  });
});

describe('workspace adapter failure boundaries', () => {
  async function setupAdapter() {
    const { createApiClient } = await import('@agimon-ai/po-core/web');
    const { routes } = await import('../../src/types/apiRoutes');
    const { calendarWorkspaceClient } =
      await import('../../src/extensions/(frontend)/fill/_components/calendarWorkspace.native');
    const request = vi.fn(async () => Response.json([ok('a', [event('a')])]));
    const api = createApiClient(routes, {
      scopes: ['workspace'],
      basePath: 'calendar',
      transport: request,
      sessionAddress: () => ({ scope: 'session', workspaceId: 'w', sessionId: 's' }),
    });
    const results = vi.fn();
    const client = calendarWorkspaceClient(api.workspace('w'), 'w', request, results);
    return { client, request, results };
  }

  it.each([
    null,
    {},
    [null],
    [{ hostId: 1 }],
    [{ hostId: 'a', fetchedAt: '100', items: [], status: 'ok' }],
    [{ hostId: 'a', fetchedAt: 100, items: {}, status: 'ok' }],
    [{ hostId: 'a', fetchedAt: 100, items: [], status: 'unknown' }],
  ])('rejects malformed provider result %j', async (payload) => {
    const { client, request, results } = await setupAdapter();
    request.mockResolvedValueOnce(Response.json(payload));
    await expect(client.list()).rejects.toThrow('invalid calendar result');
    expect(results).not.toHaveBeenCalled();
  });

  it('returns HTTP failures without publishing partial results', async () => {
    const { client, request, results } = await setupAdapter();
    request.mockResolvedValueOnce(new Response(null, { status: 502 }));
    expect(await client.list()).toMatchObject({
      ok: false,
      status: 502,
      error: 'This host could not load shared calendar events.',
    });
    expect(results).not.toHaveBeenCalled();
  });

  it.each([
    ['denied', 'Private', 403, 'Private'],
    ['unavailable', undefined, 503, 'This provider is unavailable. Your saved events are unchanged.'],
  ] as const)('preserves %s action and history failures', async (status, message, code, error) => {
    const { client, request } = await setupAdapter();
    await client.list();
    for (const operation of ['cancel', 'history'] as const) {
      request.mockResolvedValueOnce(Response.json([{ hostId: 'a', fetchedAt: 100, status, message, items: [] }]));
      expect(await client[operation]({ params: { id: 'a/same-id' } })).toMatchObject({
        ok: false,
        status: code,
        error,
      });
    }
  });

  it('translates known federation failures at the native consumer, keeping raw partials and unknown errors', async () => {
    const remove = registerLocaleCatalog('zh-CN', {
      'calendar.native.hostUnreachable': '无法连接主机',
      'calendar.native.invalidProvider': '提供方响应无效',
    });
    const { client, request, results } = await setupAdapter();
    await client.list();
    try {
      for (const locale of ['en', 'zh-CN', 'en']) {
        setLocale(locale);
        for (const [status, message, chinese] of [
          ['unavailable', 'Host unreachable', '无法连接主机'],
          ['error', 'Invalid provider response', '提供方响应无效'],
          ['error', 'Exact provider error', 'Exact provider error'],
        ]) {
          const raw = [{ hostId: 'a', fetchedAt: 100, status, message, items: [] }];
          request.mockResolvedValueOnce(Response.json(raw));
          const response = await client.cancel({ params: { id: 'a/same-id' } });
          expect(!response.ok && response.error).toBe(locale === 'zh-CN' ? chinese : message);
          expect(raw[0]!.message).toBe(message);
        }
      }
      expect(results).toHaveBeenCalledTimes(1);
    } finally {
      remove();
      resetLocaleForTests();
    }
  });

  it('requires the named provider, a returned event, and a valid history page', async () => {
    const { client, request } = await setupAdapter();
    await client.list();
    request.mockResolvedValueOnce(Response.json([ok('b', [event('b')])]));
    await expect(client.update({ params: { id: 'a/same-id' }, body: { title: 'Changed' } })).rejects.toThrow(
      'named provider did not answer',
    );
    request.mockResolvedValueOnce(Response.json([ok('a', [])]));
    await expect(client.create({ body: { destinationHostId: 'a', title: 'New' } })).rejects.toThrow(
      'did not return the event',
    );
    for (const items of [[], [{}], [{ occurrences: {} }]]) {
      request.mockResolvedValueOnce(Response.json([{ hostId: 'a', fetchedAt: 100, status: 'ok', items }]));
      await expect(client.history({ params: { id: 'a/same-id' } })).rejects.toThrow('invalid history page');
    }
    await expect(client.cancel()).rejects.toThrow('Reload');
  });
});

describe('the web page join with Po Cloud', () => {
  it('orders both Calendars by run, Po Cloud first on a tie, and tags each event with its place', () => {
    const at = Date.now() + 60_000;
    const joined = cloudFirstEvents(
      [{ id: 'c', nextDueAt: at, updatedAt: 0 }],
      [
        { id: 'early', nextDueAt: at - 1, updatedAt: 0 },
        { id: 'l', nextDueAt: at, updatedAt: 0 },
      ],
    );
    expect(joined.map(({ id, place }) => `${place}:${id}`)).toEqual(['local:early', 'cloud:c', 'local:l']);
  });

  it('creates on Po Cloud and sends each event action to the Calendar that holds the event', () => {
    const actions = () => ({
      busy: false,
      scope: vi.fn(),
      day: vi.fn(),
      week: vi.fn(),
      today: vi.fn(),
      create: vi.fn(),
      retry: vi.fn(),
      event: vi.fn(),
    });
    const local = actions();
    const cloud = actions();
    const joined = joinCalendarActions(local, { ...cloud, busy: true }, (id) => id === 'c');
    expect(joined.busy).toBe(true);
    joined.create();
    expect(cloud.create).toHaveBeenCalledOnce();
    expect(local.create).not.toHaveBeenCalled();
    joined.event('runNow', 'c');
    joined.event('cancel', 'l');
    expect(cloud.event).toHaveBeenCalledExactlyOnceWith('runNow', 'c');
    expect(local.event).toHaveBeenCalledExactlyOnceWith('cancel', 'l');
    joined.retry();
    expect(local.retry).toHaveBeenCalledOnce();
    expect(cloud.retry).toHaveBeenCalledOnce();
  });
});
