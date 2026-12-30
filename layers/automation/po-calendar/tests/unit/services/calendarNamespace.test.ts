import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { expect, it, vi } from 'vitest';

import { createCalendarApproval } from '../../../src/services/calendarApproval';
import { createCalendarNamespace } from '../../../src/services/calendarNamespace';
import type { CalendarOperations } from '../../../src/services/calendarNamespace/type';

function fixture() {
  const events = [{ id: 'event', title: 'Original' }];
  const operations = {
    create: vi.fn(async (draft) => draft),
    list: vi.fn(async () => ({ events })),
    update: vi.fn(async (_id, patch) => patch),
    get: vi.fn(async () => undefined),
    action: vi.fn(async () => ({})),
    history: vi.fn(async () => ({ occurrences: [] })),
    loopStart: vi.fn(async () => undefined),
    loopList: vi.fn(async () => ({ launchers: [], instances: [] })),
    loopStop: vi.fn(async () => ({ stopped: false })),
  };
  const namespace = createCalendarNamespace({
    sessionId: 'session',
    workspaceId: 'workspace',
    operations: operations as unknown as CalendarOperations,
    approval: createCalendarApproval({
      sessionId: 'session',
      workspaceId: 'workspace',
      personTimeZone: () => 'Australia/Sydney',
      reach: async () => undefined,
    }),
    assertAvailable: vi.fn(),
  });
  const abort = new AbortController();
  const dispose: (() => void)[] = [];
  const run = {
    sessionId: 'session',
    signal: abort.signal,
    onDispose: (callback: () => void) => dispose.push(callback),
  } as unknown as Parameters<PoCodemodeNamespace['bind']>[0];
  const api = namespace.bind(run) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return { namespace, run, api, operations, events, abort, dispose };
}

it('checks the calendar discovery contract', () => {
  assertCodemodeContract({
    ...fixture(),
    examples: `
      const page = await calendar.list({ status: 'open', kind: 'interval', hostId: 'home' });
      for (const row of page.events) {
        if (row.view === 'busy') {
          const session: string = row.owner.sessionId;
          // @ts-expect-error busy rows omit the private event payload
          row.prompt;
        } else await calendar.update(row.id, { prompt: null });
      }
    `,
  });
});
it('binds one session and refuses calls after cancellation or disposal', async () => {
  const f = fixture();
  expect(f.namespace.declarations).toContain('centralJob?: CalendarCentralPolicy');
  expect(() => f.namespace.bind({ ...f.run, sessionId: 'other' })).toThrow('another session');
  f.abort.abort(new Error('Stopped'));
  await expect(f.api.list!()).rejects.toThrow('Stopped');
  expect(f.operations.list).not.toHaveBeenCalled();
  const g = fixture();
  g.dispose.forEach((dispose) => dispose());
  await expect(g.api.list!()).rejects.toThrow('disposed');
});

const REVIEWED = { calendarReview: {} };

it('returns detached results and fills only omitted target ids', async () => {
  const f = fixture();
  const page = (await f.api.list!({ limit: 2 })) as { events: { title: string }[] };
  expect(f.operations.list).toHaveBeenCalledWith({ limit: 2 });
  page.events[0]!.title = 'Changed';
  expect(f.events[0]!.title).toBe('Original');
  await f.api.create!({ target: { kind: 'existingSession' } }, REVIEWED);
  expect(f.operations.create).toHaveBeenLastCalledWith({ target: { kind: 'existingSession', sessionId: 'session' } });
  await f.api.create!({ target: { kind: 'newSession', cwd: '/repo' } }, REVIEWED);
  expect(f.operations.create).toHaveBeenLastCalledWith({
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' },
  });
  await f.api.create!({ target: { kind: 'existingSession', sessionId: 'other' } }, REVIEWED);
  expect(f.operations.create).toHaveBeenLastCalledWith({ target: { kind: 'existingSession', sessionId: 'other' } });
});

it('checks ids and cursors at the boundary and forwards the run signal to launchers', async () => {
  const f = fixture();
  await expect(f.api.cancel!({ id: 'event' })).rejects.toThrow('event id');
  await expect(f.api.history!('event', {})).rejects.toThrow('cursor');
  expect(f.operations.action).not.toHaveBeenCalled();
  expect(f.operations.history).not.toHaveBeenCalled();
  await f.api.loopStart!({ launcherId: 'custom', input: {} }, REVIEWED);
  expect(f.operations.loopStart).toHaveBeenCalledWith({ launcherId: 'custom', input: {} }, f.abort.signal);
});

it('reports each call to exec under the tool whose card shows it', async () => {
  const f = fixture();
  const record = vi.fn();
  const api = f.namespace.bind({ ...f.run, record }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await api.list!();
  await api.pause!('event');
  await expect(api.cancel!(7)).rejects.toThrow('event id');
  expect(record.mock.calls.map(([call]) => [call.name, call.tool, call.args, call.ok])).toEqual([
    ['calendar.list', 'calendar_list', {}, true],
    ['calendar.pause', 'calendar_pause', { id: 'event' }, true],
    ['calendar.cancel', 'calendar_cancel', { id: 7 }, false],
  ]);
  expect(record.mock.calls[0]![0].result.details).toEqual({ events: f.events });
});

describe('calendar namespace access', () => {
  it('declares member effects', () => {
    const access = fixture().namespace.access;
    expect(access?.effect).toBe('write');
    expect(access?.members?.list?.effect).toBe('read');
    expect(access?.members?.history?.effect).toBe('read');
  });
});
