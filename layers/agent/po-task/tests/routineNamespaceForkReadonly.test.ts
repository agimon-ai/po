import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createRoutineNamespace, ROUTINE_ACCESS } from '../src/services/routineNamespace';

function createRun(caller: PoCodemodeRun['caller'], sessionId = 'session') {
  const controller = new AbortController();
  const cleanups: Array<() => void | Promise<void>> = [];
  const run = {
    sessionId,
    caller,
    signal: controller.signal,
    onDispose: (cleanup: () => void | Promise<void>) => {
      cleanups.push(cleanup);
    },
  } as unknown as PoCodemodeRun;
  return { run, controller, cleanups };
}

describe('routine namespace fork-readonly projection', () => {
  it('declares strictly fork-readonly read access', () => {
    expect(ROUTINE_ACCESS).toEqual({
      caller: 'fork-readonly',
      childScope: 'session-only',
      effect: 'read',
      members: {
        inspect: { caller: 'fork-readonly', effect: 'read', forkReadonly: true },
      },
    });
  });

  it('exposes inspect only to fork-readonly callers and returns detached data', async () => {
    const source = {
      applied: true,
      routines: [{ id: 'r1', objective: 'Check inbox' }],
      bindings: [],
      tasks: [{ id: 1, status: 'pending' }],
      progress: ['#1 Check inbox: 0/1 verified, 1 due (UTC); pending'],
    };
    const inspect = vi.fn(async () => source);
    const assertAvailable = vi.fn();
    const namespace = createRoutineNamespace({
      sessionId: 'session',
      inspect,
      assertAvailable,
    });

    const fork = createRun('fork-readonly');
    assertCodemodeContract({ namespace, run: createRun('fork-readonly').run, examples: 'routine.inspect();' });
    const members = namespace.bind(fork.run);
    expect(Object.keys(members)).toEqual(['inspect']);
    const result = (await (members.inspect as () => Promise<typeof source>)()) as typeof source;
    expect(result).toEqual(source);
    expect(assertAvailable).toHaveBeenCalledTimes(2);
    result.routines[0]!.objective = 'Mutated';
    expect(source.routines[0]!.objective).toBe('Check inbox');

    expect(Object.keys(namespace.bind(createRun('main').run))).toEqual([]);
    expect(Object.keys(namespace.bind(createRun('child').run))).toEqual([]);
  });

  it('fails closed on wrong session, abort, dispose, or unavailable parent', async () => {
    const inspect = vi.fn(async () => ({ applied: false, routines: [], bindings: [], tasks: [], progress: [] }));
    const bindingController = new AbortController();
    let available = true;
    const namespace = createRoutineNamespace({
      sessionId: 'session',
      inspect,
      signal: bindingController.signal,
      assertAvailable: () => {
        if (!available) throw new Error('Routine session is unavailable.');
      },
    });

    expect(() => namespace.bind(createRun('fork-readonly', 'other-session').run)).toThrow(
      'Routine namespace belongs to another session.',
    );

    const fork = createRun('fork-readonly');
    const members = namespace.bind(fork.run);
    const callInspect = members.inspect as () => Promise<unknown>;

    available = false;
    await expect(callInspect()).rejects.toThrow('Routine session is unavailable.');
    available = true;

    bindingController.abort();
    await expect(callInspect()).rejects.toThrow('Routine session is unavailable.');

    const fresh = createRoutineNamespace({
      sessionId: 'session',
      inspect,
      assertAvailable: () => {},
    });
    const disposable = createRun('fork-readonly');
    const disposableMembers = fresh.bind(disposable.run);
    for (const cleanup of disposable.cleanups) await cleanup();
    await expect((disposableMembers.inspect as () => Promise<unknown>)()).rejects.toThrow(
      'Routine namespace run is disposed.',
    );
  });
});
