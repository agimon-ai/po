import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { routineSource } from '../../../src/services/operationalSource';
import { inspectRoutines, mountRoutine, planRoutines } from '../../../src/services/routine';
it('keeps keys stable but invalidates changed checks', () => {
  const snapshot = {
    profileName: 'bot',
    signal: new AbortController().signal,
    generation: 1,
    settings: {
      routines: [
        {
          id: 'outreach',
          objective: 'Contact',
          checks: ['receipt'],
          kpis: [{ id: 'x', action: 'X', window: 'daily' as const, target: 2, timezone: 'UTC' }],
        },
      ],
    },
  };
  const [first] = planRoutines(snapshot);
  const refs = {
    objectiveRef: { ownerType: 'workspace', ownerId: 'w', objectiveId: 'o' },
    metricRef: { sourceId: 'task_credits', metricId: 'x' },
  };
  Object.assign(snapshot.settings.routines[0].kpis[0], refs);
  expect(planRoutines(snapshot)[0].binding).toEqual({ ...first.binding, ...refs });
  snapshot.settings.routines[0].checks.push('delivery');
  const [second] = planRoutines(snapshot);
  expect(first.checks).toEqual(['receipt']);
  expect(second.checks).toEqual(['receipt', 'delivery']);
  expect(first.binding.key).toBe(second.binding.key);
  expect(first.binding.definition).not.toBe(second.binding.definition);
  expect(planRoutines(undefined)).toEqual([]);
});

it('inspectRoutines returns detached state without calling reconcile or hooks', async () => {
  const snapshot = {
    profileName: 'assistant',
    signal: new AbortController().signal,
    generation: 2,
    settings: {
      routines: [
        {
          id: 'outreach',
          objective: 'Contact',
          checks: ['receipt'],
          kpis: [{ id: 'x', action: 'Follow up', window: 'daily' as const, target: 2, timezone: 'UTC' }],
        },
      ],
    },
  };
  const [planned] = planRoutines(snapshot);
  const existing = [{ id: 7, status: 'pending', binding: planned!.binding }];
  const reconcile = vi.fn();
  const inspect = vi.fn(async () => existing);
  const registerCompletionHook = vi.fn(() => () => {});
  const registerCoverageHook = vi.fn(() => () => {});
  const routine = mountRoutine(
    {
      inspect,
      reconcile,
      registerCompletionHook,
      registerCoverageHook,
    } as never,
    {
      applied: () => snapshot,
      now: () => 1_700_000_000_000,
      taskProgress: () => ({ count: 1, target: 2, due: 1, start: 0, end: 2_000_000_000_000 }),
      invocation: {} as never,
      reviewer: () => undefined,
      entries: async function* () {},
    },
  );
  const view = await routine.inspect();
  expect(view.applied).toBe(true);
  expect(view.routines).toHaveLength(1);
  expect(view.bindings).toHaveLength(1);
  expect(view.tasks).toHaveLength(1);
  expect(view.progress).toEqual(['#7 Follow up: 1/2 verified, 1 due (UTC); pending']);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(reconcile).not.toHaveBeenCalled();

  // Returned data is detached from source snapshot/tasks.
  (view.routines[0] as { objective: string }).objective = 'Mutated';
  (view.tasks[0] as { status: string }).status = 'completed';
  expect(snapshot.settings.routines[0]!.objective).toBe('Contact');
  expect(existing[0]!.status).toBe('pending');
});

it('inspectRoutines fails closed when profile is absent, aborted, or changes mid-read', async () => {
  const inspect = vi.fn(async () => []);
  const absent = await inspectRoutines(
    { inspect },
    { applied: () => undefined, now: () => 0, taskProgress: () => undefined },
  );
  expect(absent).toEqual({ applied: false, routines: [], bindings: [], tasks: [], progress: [] });
  expect(inspect).not.toHaveBeenCalled();

  const aborted = new AbortController();
  aborted.abort();
  const stale = await inspectRoutines(
    { inspect },
    {
      applied: () => ({ profileName: 'a', generation: 1, signal: aborted.signal, settings: { routines: [] } }),
      now: () => 0,
      taskProgress: () => undefined,
    },
  );
  expect(stale).toEqual({ applied: false, routines: [], bindings: [], tasks: [], progress: [] });
  expect(inspect).not.toHaveBeenCalled();

  let generation = 1;
  const changing = inspectRoutines(
    {
      inspect: async () => {
        generation = 2;
        return [];
      },
    },
    {
      applied: () => ({
        profileName: 'a',
        generation,
        signal: new AbortController().signal,
        settings: { routines: [] },
      }),
      now: () => 0,
      taskProgress: () => undefined,
    },
  );
  await expect(changing).rejects.toThrow('Applied profile changed during routine inspection.');
});

it('says the evidence check is not ready without a reviewer, also when it goes away later', async () => {
  let reviewer: object | undefined;
  const routine = mountRoutine(
    { registerCompletionHook: () => () => {}, registerCoverageHook: () => () => {} } as never,
    {
      applied: () => undefined,
      entries: () => [],
      invocation: { runExit: Effect.runPromiseExit },
      now: () => 1,
      reviewer: () => reviewer,
      taskProgress: () => undefined,
    } as never,
  );
  const request = { statement: 'Calls: 6', checks: [], since: 0, until: 2, citations: ['call-1'] };
  expect(routine.ready()).toBe(false);
  expect(await routine.check(request, new AbortController().signal)).toEqual({ state: 'unavailable' });
  reviewer = {};
  expect(routine.ready()).toBe(true);
  reviewer = undefined;
  expect(routine.ready()).toBe(false);
  reviewer = {};
  routine.dispose();
  expect(routine.ready()).toBe(false);
});

it('distinguishes expected metrics from approved sharing and ignores instruction-only routines', async () => {
  const routines = [
    { id: 'instructions', objective: 'Review', checks: ['Review'] },
    {
      id: 'delivery',
      objective: 'Deliver',
      checks: ['Receipt'],
      kpis: [
        {
          id: 'send',
          action: 'Send',
          target: 1,
          window: 'daily' as const,
          timezone: 'UTC',
          objectiveRef: { ownerType: 'position' as const, ownerId: 'seat', objectiveId: 'delivery' },
          metricRef: { sourceId: 'task_credits', metricId: 'sent' },
        },
      ],
    },
  ];
  const [plan] = planRoutines({
    profileName: 'assistant',
    generation: 1,
    signal: new AbortController().signal,
    settings: { routines },
  });
  const binding = plan!.binding;
  const task = { id: 1, subject: 'Send', status: 'pending' as const, binding };
  const tasks: (typeof task)[] = [];
  const read = routineSource({
    inspect: async () => ({ applied: true, routines, bindings: [binding], tasks, progress: [] }),
  });
  const edges = async () =>
    (await read({ authorityPartition: JSON.stringify(['w', 's']), limit: 100 })).records.flatMap((row) =>
      row.kind === 'edge' ? [row.relation] : [],
    );
  expect((await edges()).filter((r) => r === 'missingTask')).toHaveLength(1);
  tasks.push({ ...task, binding: { ...binding, metricRef: undefined } });
  expect(await edges()).toContain('staleBinding');
  tasks[0] = task;
  expect(await edges()).toEqual(expect.arrayContaining(['assigned', 'expectsMetric']));
  expect(await edges()).not.toContain('sharedMetric');
  tasks.push({ ...task, id: 2 });
  expect(await edges()).toContain('duplicateTask');
});
