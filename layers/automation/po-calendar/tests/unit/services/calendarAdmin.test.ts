import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { expect, it, vi } from 'vitest';

import { createCalendarAdminNamespace, registerCalendarAdmin } from '../../../src/services/calendarAdmin';
import type { CalendarRoot } from '../../../src/services/calendarRoot/type';
import type { CalendarEvent, CalendarOwner } from '../../../src/types/calendar';

const OWNER: CalendarOwner = { level: 'session', workspaceId: 'workspace', sessionId: 'other' };
const event = (extra: Partial<CalendarEvent> = {}) =>
  ({
    id: 'event',
    title: 'Original',
    revision: 3,
    status: 'active',
    owner: OWNER,
    homeHostId: 'host',
    schedule: { kind: 'interval', seconds: 60 },
    target: { kind: 'existingSession', sessionId: 'other' },
    prompt: 'go',
    ...extra,
  }) as unknown as CalendarEvent;

it('checks the calendar administration discovery contract', () => {
  assertCodemodeContract({
    namespace: fixture().namespace,
    run: { sessionId: 'session', caller: 'main', signal: new AbortController().signal, onDispose: () => {} },
    examples: `
 const page = await calendarAdmin.list({kind:'cron',ownerLevel:'workspace',q:'meeting',from:1,to:'2026-12-01T00:00Z'});
 for(const row of page.events) if(row.view==='full') await calendarAdmin.update(row.id,{title:row.scheduleLabel});
 const revision:number=(await calendarAdmin.cancel('event')).revision;
 // @ts-expect-error revision is not editable
 await calendarAdmin.update('event',{revision:1});
 `,
  });
});
function fixture(options: { help?: boolean; found?: CalendarEvent | undefined; supported?: boolean } = {}) {
  const selection = { state: { mode: !options.help ? [] : ['help'] } };
  const listeners = new Set<(value: { state: { mode: string[] } }) => void>();
  const agent = {
    context: { selection },
    assertActive: vi.fn(),
    subscribeSelection: (listener: (value: { state: { mode: string[] } }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PoHeadlessHostService;
  const scope = {
    page: vi.fn(async () => ({ events: [{ id: 'event' }] })),
    update: vi.fn(async (_id: string, patch: unknown) => patch),
    action: vi.fn(async () => ({ status: 'cancelled' })),
  };
  const deleteCancelled = vi.fn(async () => undefined);
  let current = 'found' in options ? options.found : event();
  const root = {
    forOwner: vi.fn(() => ({ scope })),
    ...(options.supported === false
      ? {}
      : {
          administrationOwner: () => ({ level: 'global' }),
          administered: vi.fn(async () => (current ? { event: current, scope, deleteCancelled } : undefined)),
        }),
  } as unknown as CalendarRoot;
  const namespace = createCalendarAdminNamespace({
    sessionId: 'session',
    workspaceId: 'workspace',
    agent,
    root,
    personTimeZone: () => 'Australia/Sydney',
  });
  const bind = (run: Record<string, unknown> = {}) =>
    namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...run,
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
  return {
    namespace,
    bind,
    scope,
    root,
    deleteCancelled,
    selection,
    listeners,
    agent,
    set: (next: CalendarEvent | undefined) => (current = next),
  };
}
const approved = { approvedCall: { approvalId: 'a' }, caller: 'main' };
const review = (revision = 3, owner: CalendarOwner = OWNER) => ({
  calendarReview: { eventId: 'event', owner, revision },
});

it('lists events for the main assistant through the administration owner', async () => {
  const f = fixture();
  expect(await f.bind().list({ limit: 5 })).toEqual({ events: [{ id: 'event' }] });
  expect(f.root.forOwner).toHaveBeenCalledWith({ level: 'global' });
  expect(f.scope.page).toHaveBeenCalledWith({ limit: 5 });
});

it('refuses unauthorized callers, unsupported hosts, another session and unapproved writes', async () => {
  const f = fixture();
  await expect(f.bind({ caller: 'child' }).list()).rejects.toThrow('main agent');
  await expect(f.bind({ caller: undefined }).list()).rejects.toThrow('main agent');
  expect(() => f.bind({ sessionId: 'other' })).toThrow('another session');
  await expect(f.bind({ ...approved, caller: 'child' }).cancel('event', review())).rejects.toThrow('main agent');
  await expect(f.bind({ ...approved, caller: undefined }).cancel('event', review())).rejects.toThrow('main agent');
  await expect(f.bind().cancel('event', review())).rejects.toThrow('after the owner approves');
  await expect(f.bind().update('event', { title: 'x' }, review())).rejects.toThrow('after the owner approves');
  const g = fixture({ supported: false });
  await expect(g.bind().list()).rejects.toThrow('not supported');
  await expect(g.bind(approved).cancel('event', review())).rejects.toThrow('not supported');
  expect(f.scope.action).not.toHaveBeenCalled();
});

it('resolves and replays owner approval without Help mode', async () => {
  const f = fixture();
  const resolved = await f.namespace.approval!.cancel!.resolve!(['event']);
  await f.bind(approved).cancel(...resolved);
  expect(f.scope.action).toHaveBeenCalledOnce();

  const dispose = vi.fn();
  const register = vi.fn((_namespace: { when?: unknown; access?: unknown }) => ({ dispose }));
  const g = fixture({ help: false });
  const stop = registerCalendarAdmin(
    { sessionId: 'session', workspaceId: 'workspace', agent: g.agent, root: g.root, personTimeZone: () => undefined },
    register,
  );
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0]![0]).toMatchObject({ access: { caller: 'main' } });
  expect(register.mock.calls[0]![0].when).toBeUndefined();
  g.selection.state.mode = ['help'];
  g.listeners.forEach((listener) => listener(g.selection));
  expect(register).toHaveBeenCalledTimes(1);
  expect(g.listeners.size).toBe(0);
  stop();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('rechecks session activity after the event lookup before writing', async () => {
  const f = fixture();
  const read = f.root.administered!.bind(f.root);
  vi.spyOn(f.root, 'administered').mockImplementationOnce(async (id) => {
    const found = await read(id);
    vi.spyOn(f.agent, 'assertActive').mockImplementation(() => {
      throw new Error('inactive');
    });
    return found;
  });
  await expect(f.bind(approved).cancel('event', review())).rejects.toThrow('inactive');
  expect(f.scope.action).not.toHaveBeenCalled();
});
it('always asks the host owner, for own events too, and saves the exact id, owner and revision', async () => {
  const f = fixture({ found: event({ owner: { level: 'session', workspaceId: 'workspace', sessionId: 'session' } }) });
  for (const policy of [f.namespace.approval!.update!, f.namespace.approval!.cancel!]) {
    expect(policy.requirement).toBe('human');
    expect(policy.ownerOnly).toBe(true);
    expect(policy.applies).toBeUndefined();
  }
  const [id, marker] = await f.namespace.approval!.cancel!.resolve!(['event']);
  expect(id).toBe('event');
  expect(marker).toEqual({
    calendarReview: {
      eventId: 'event',
      revision: 3,
      owner: { level: 'session', workspaceId: 'workspace', sessionId: 'session' },
    },
  });
  const described = await f.namespace.approval!.update!.describe('event', {
    arguments: await f.namespace.approval!.update!.resolve!(['event', { title: 'New' }]),
  });
  expect(described.details).toEqual(
    expect.arrayContaining([{ label: 'Owner', value: expect.stringContaining('session') }]),
  );
});

it('refuses central, plugin-managed and missing events when asking', async () => {
  const central = fixture({ found: event({ centralJob: {} } as Partial<CalendarEvent>) });
  await expect(central.namespace.approval!.cancel!.resolve!(['event'])).rejects.toThrow('not one this session');
  const missing = fixture({ found: undefined });
  await expect(missing.namespace.approval!.update!.resolve!(['event', { title: 'x' }])).rejects.toThrow('not one');
  const plugin = fixture({ found: event({ source: { packageName: 'p', externalId: 'e' } } as Partial<CalendarEvent>) });
  await expect(plugin.namespace.approval!.update!.resolve!(['event', { title: 'x' }])).rejects.toThrow(
    'plugin-managed',
  );
});

it('writes the reviewed revision through the saved owner and refuses stale reviews', async () => {
  const f = fixture();
  await f.bind(approved).update('event', { title: 'New' }, review());
  expect(f.scope.update).toHaveBeenCalledWith('event', { title: 'New' }, 3);
  await f.bind(approved).cancel('event', review());
  expect(f.scope.action).toHaveBeenCalledWith('event', 'cancel', 3);
  f.scope.action.mockClear();
  const run = f.bind(approved);
  await expect(run.cancel('event', review(2))).rejects.toThrow('changed after');
  await expect(run.cancel('event', review(3, { ...OWNER, sessionId: 'moved' }))).rejects.toThrow('someone else');
  await expect(run.cancel('event', { calendarReview: { revision: 3 } })).rejects.toThrow('review details');
  await expect(run.cancel('event')).rejects.toThrow('review details');
  f.set(event({ centralJob: {} } as Partial<CalendarEvent>));
  await expect(run.cancel('event', review())).rejects.toThrow('no longer within reach');
  f.set(undefined);
  await expect(run.cancel('event', review())).rejects.toThrow('no longer within reach');
  expect(f.scope.action).not.toHaveBeenCalled();
});

it('permanently deletes one cancelled event only after host-owner approval in normal mode', async () => {
  const cancelled = event({ status: 'cancelled' });
  const f = fixture({ found: cancelled });
  const policy = f.namespace.approval!.delete!;
  expect(policy.requirement).toBe('human');
  expect(policy.ownerOnly).toBe(true);
  expect(policy.applies).toBeUndefined();
  const args = await policy.resolve!(['event']);
  const description = await policy.describe('event', { arguments: args });
  expect(description.summary).toContain('all of its Calendar run history');
  expect(description.details).toContainEqual({ label: 'Event ID', value: 'event' });
  await expect(f.bind().delete(...args)).rejects.toThrow('after the owner approves');
  await expect(f.bind({ ...approved, caller: 'child' }).delete(...args)).rejects.toThrow('main agent');
  f.set({ ...cancelled, revision: 4 });
  await expect(f.bind(approved).delete(...args)).rejects.toThrow('changed after');
  f.set(cancelled);
  f.selection.state.mode = [];
  await expect(f.bind(approved).delete(...args)).resolves.toEqual({ deleted: 'event' });
  expect(f.deleteCancelled).toHaveBeenCalledOnce();
});

it('does not offer deletion approval for active, plugin-managed or central events', async () => {
  const f = fixture();
  const resolve = f.namespace.approval!.delete!.resolve!;
  await expect(resolve(['event'])).rejects.toThrow('only cancelled');
  f.set(event({ status: 'cancelled', source: { packageName: 'p', externalId: 'e' } }));
  await expect(resolve(['event'])).rejects.toThrow('plugin-managed');
  f.set(event({ status: 'cancelled', centralJob: {} } as Partial<CalendarEvent>));
  await expect(resolve(['event'])).rejects.toThrow('not one this session');
});
it('names the session on a cross-owner target even when it is the caller', async () => {
  const f = fixture();
  const resolved = await f.namespace.approval!.update!.resolve!([
    'event',
    { target: { kind: 'existingSession', sessionId: 'session' } },
  ]);
  const described = await f.namespace.approval!.update!.describe('event', { arguments: resolved });
  expect(described.details).toEqual(expect.arrayContaining([{ label: 'Runs in', value: 'Session session' }]));
});
