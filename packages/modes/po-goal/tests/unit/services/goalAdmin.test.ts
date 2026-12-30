import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { bindGoalAdmin, createGoalAdminNamespace } from '../../../src/services/goalAdmin';
import type { SavedGoalsStore } from '../../../src/services/savedGoals';

function fixture() {
  const goals = [{ name: 'ship', objective: 'Ship the feature' }];
  const store = {
    list: vi.fn(async () => goals),
    add: vi.fn(async (_input, check) => {
      check?.();
      return goals;
    }),
    remove: vi.fn(async (_input, check) => {
      check?.();
      return goals;
    }),
  };
  const onChange = vi.fn();
  let available = true;
  const namespace = createGoalAdminNamespace({
    sessionId: 'session',
    store: store as unknown as SavedGoalsStore,
    onChange,
    assertAvailable() {
      if (!available) throw new Error('Help ended');
    },
  });
  const abort = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const run: PoCodemodeRun = {
    sessionId: 'session',
    caller: 'main',
    signal: abort.signal,
    approvedCall: { approvalId: 'approved' },
    onDispose: (fn) => {
      cleanups.push(fn);
    },
  };
  const bind = (overrides: Partial<PoCodemodeRun> = {}) =>
    namespace.bind({ ...run, ...overrides }) as {
      list(): Promise<typeof goals>;
      add(input: unknown): Promise<typeof goals>;
      remove(input: unknown): Promise<typeof goals>;
    };
  return {
    namespace,
    store,
    goals,
    onChange,
    abort,
    cleanups,
    bind,
    endHelp: () => {
      available = false;
    },
  };
}

describe('goalAdmin service', () => {
  it('registers once with a declarative Help condition and refuses calls while Help is off or after disposal', async () => {
    const f = fixture();
    const namespaces: PoCodemodeNamespace[] = [];
    const registrations: { dispose: ReturnType<typeof vi.fn> }[] = [];
    const host = {
      context: { sessionId: 'session', selection: { state: { mode: [] as string[] } } },
      assertActive: vi.fn(),
      subscribeSelection: vi.fn(() => () => undefined),
    };
    const codemode = {
      register: vi.fn((_source, namespace) => {
        namespaces.push(namespace);
        const registration = { dispose: vi.fn() };
        registrations.push(registration);
        return registration;
      }),
    };
    let detach: (() => void) | void = undefined;
    const scope = {
      follow: (_contract: unknown, attach: (value: never) => (() => void) | void) => {
        detach = attach(codemode as never);
        return () => detach?.();
      },
    };
    const dispose = bindGoalAdmin(
      scope as never,
      host as unknown as PoHeadlessHostService,
      f.store as unknown as SavedGoalsStore,
      f.onChange,
    );
    expect(host.subscribeSelection).not.toHaveBeenCalled();
    expect(codemode.register).toHaveBeenCalledOnce();
    expect(codemode.register.mock.calls[0]![0]).toBe('@agimon-ai/po-goal');
    expect(namespaces[0]).toMatchObject({ when: { state: { mode: 'help' } }, access: { caller: 'main' } });
    const run: PoCodemodeRun = { sessionId: 'session', signal: new AbortController().signal, onDispose() {} };
    const bound = namespaces[0]!.bind(run) as { list(): Promise<unknown> };
    await expect(bound.list()).rejects.toThrow('Help mode');
    host.context.selection = { state: { mode: ['help'] } };
    await expect(bound.list()).resolves.toEqual(f.goals);
    host.context.selection = { state: { mode: [] } };
    await expect(bound.list()).rejects.toThrow('Help mode');
    host.context.selection = { state: { mode: ['help'] } };
    expect(codemode.register).toHaveBeenCalledOnce();
    dispose();
    expect(registrations[0]!.dispose).toHaveBeenCalledOnce();
    await expect(bound.list()).rejects.toThrow('Help mode');
  });
});

describe('goalAdmin namespace', () => {
  it('exposes portable declared members with human-approved writes and detached JSON', async () => {
    const f = fixture();
    expect(f.namespace.portable).toBe(true);
    const api = f.bind();
    expect(Object.getPrototypeOf(api)).toBeNull();
    expect(Object.keys(api)).toEqual(['list', 'add', 'remove']);
    for (const member of Object.keys(api)) expect(f.namespace.declarations).toContain(`${member}(`);
    expect(f.namespace.approval?.add.requirement).toBe('human');
    expect(f.namespace.approval?.remove.requirement).toBe('human');
    const result = await api.list();
    result[0]!.objective = 'Changed';
    expect(f.goals[0]!.objective).toBe('Ship the feature');
    expect(f.onChange).not.toHaveBeenCalled();
    await api.add({ name: ' ship ', objective: ' Ship the feature ' });
    expect(f.store.add).toHaveBeenCalledWith({ name: 'ship', objective: 'Ship the feature' }, expect.any(Function));
    await api.remove({ name: 'ship' });
    expect(f.onChange).toHaveBeenCalledTimes(2);
    f.onChange.mock.calls[0]![0][0].name = 'Changed';
    expect(f.goals[0]!.name).toBe('ship');
  });

  it('normalizes approval input and refuses invalid input before writing', async () => {
    const f = fixture();
    expect(await f.namespace.approval!.add.resolve!([{ name: ' ship ', objective: ' Ship ' }])).toEqual([
      { name: 'ship', objective: 'Ship' },
    ]);
    expect(await f.namespace.approval!.remove.describe({ name: 'ship' })).toMatchObject({
      title: 'Remove a saved goal template',
    });
    for (const input of [
      null,
      [],
      {},
      { name: '' },
      { name: 'x'.repeat(61), objective: 'Ship' },
      { name: 'ship' },
      { name: 'ship', objective: '' },
    ])
      await expect(f.bind().add(input)).rejects.toThrow();
    await expect(f.bind().remove({ name: 1 })).rejects.toThrow();
    expect(f.store.add).not.toHaveBeenCalled();
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it('refuses foreign, aborted, disposed, child and unapproved runs', async () => {
    const f = fixture();
    expect(() => f.bind({ sessionId: 'other' })).toThrow('another session');
    await expect(f.bind({ caller: 'child' }).add({ name: 'ship', objective: 'Ship' })).rejects.toThrow('main agent');
    await expect(f.bind({ caller: undefined }).remove({ name: 'ship' })).rejects.toThrow('main agent');
    await expect(f.bind({ approvedCall: undefined }).remove({ name: 'ship' })).rejects.toThrow('approval');
    const disposed = f.bind();
    for (const cleanup of f.cleanups) await cleanup();
    await expect(disposed.list()).rejects.toThrow('run is over');
    const aborted = f.bind();
    f.abort.abort();
    await expect(aborted.list()).rejects.toThrow();
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it('guards pending reads and queued writes when Help ends', async () => {
    const f = fixture();
    f.store.list.mockImplementationOnce(async () => {
      f.endHelp();
      return f.goals;
    });
    await expect(f.bind().list()).rejects.toThrow('Help ended');
    const g = fixture();
    g.store.add.mockImplementationOnce(async (_input, check) => {
      g.endHelp();
      check?.();
      return g.goals;
    });
    await expect(g.bind().add({ name: 'ship', objective: 'Ship' })).rejects.toThrow('Help ended');
    expect(g.onChange).not.toHaveBeenCalled();
  });

  it('notifies only after successful writes', async () => {
    const f = fixture();
    f.store.add.mockRejectedValueOnce(new Error('write failed'));
    await expect(f.bind().add({ name: 'ship', objective: 'Ship' })).rejects.toThrow('write failed');
    expect(f.onChange).not.toHaveBeenCalled();
    f.store.remove.mockRejectedValueOnce(new Error('write failed'));
    await expect(f.bind().remove({ name: 'ship' })).rejects.toThrow('write failed');
    expect(f.onChange).not.toHaveBeenCalled();
  });
});
