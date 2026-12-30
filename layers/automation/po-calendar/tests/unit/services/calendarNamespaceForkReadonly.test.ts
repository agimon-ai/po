import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarApproval } from '../../../src/services/calendarApproval';
import { createCalendarNamespace } from '../../../src/services/calendarNamespace';
import type { CalendarOperations } from '../../../src/services/calendarNamespace/type';

function fixture() {
  const events = [{ id: 'event-1', title: 'Standup' }];
  const operations = {
    create: vi.fn(async (draft) => draft),
    list: vi.fn(async () => ({ events })),
    hosts: vi.fn(async () => ({
      complete: false,
      hosts: [{ hostId: 'home', local: true }],
      remote: { available: false },
    })),
    update: vi.fn(async (_id, patch) => patch),
    get: vi.fn(async () => undefined),
    action: vi.fn(async () => ({})),
    hostUpdate: vi.fn(async () => ({})),
    hostAction: vi.fn(async () => ({})),
    history: vi.fn(async () => ({ occurrences: [{ id: 'occ-1' }] })),
    loopStart: vi.fn(async () => undefined),
    loopList: vi.fn(async () => ({ launchers: [{ id: 'interval' }], instances: [] })),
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
    caller: 'fork-readonly',
    signal: abort.signal,
    onDispose: (callback: () => void) => dispose.push(callback),
  } as unknown as Parameters<PoCodemodeNamespace['bind']>[0];
  const api = namespace.bind(run) as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
  return { namespace, api, operations, events, abort, dispose };
}

describe('calendar namespace fork-readonly projection', () => {
  it('declares session-only childScope, main default caller, and fork-readonly read members', () => {
    const access = fixture().namespace.access;
    expect(access?.childScope).toBe('session-only');
    expect(access?.caller).toBe('main');
    expect(access?.effect).toBe('write');
    for (const member of ['hosts', 'list', 'history', 'loopList'] as const) {
      expect(access?.members?.[member]).toEqual({ forkReadonly: true, effect: 'read' });
    }
  });

  it('binds only audited read members and omits all mutating/triggering members', async () => {
    const f = fixture();
    expect(Object.keys(f.api).sort()).toEqual(['history', 'hosts', 'list', 'loopList']);
    for (const blocked of [
      'create',
      'update',
      'cancel',
      'pause',
      'resume',
      'runNow',
      'hostUpdate',
      'hostAction',
      'loopStart',
      'loopStop',
    ]) {
      expect(f.api[blocked]).toBeUndefined();
    }

    const listed = (await f.api.list!()) as { events: Array<{ id: string; title: string }> };
    listed.events[0]!.title = 'Mutated';
    expect(f.events[0]!.title).toBe('Standup');

    const hosts = (await f.api.hosts!()) as { hosts: Array<{ hostId: string }> };
    expect(hosts.hosts).toEqual([{ hostId: 'home', local: true }]);

    const history = (await f.api.history!('event-1')) as { occurrences: Array<{ id: string }> };
    expect(history.occurrences).toEqual([{ id: 'occ-1' }]);

    const loops = (await f.api.loopList!()) as { launchers: Array<{ id: string }> };
    expect(loops.launchers).toEqual([{ id: 'interval' }]);
  });

  it('refuses read calls after abort or disposal without invoking operations', async () => {
    const f = fixture();
    f.abort.abort(new Error('Stopped'));
    await expect(f.api.list!()).rejects.toThrow('Stopped');
    expect(f.operations.list).not.toHaveBeenCalled();

    const g = fixture();
    for (const cleanup of g.dispose) cleanup();
    await expect(g.api.hosts!()).rejects.toThrow('disposed');
    expect(g.operations.hosts).not.toHaveBeenCalled();
  });
});
