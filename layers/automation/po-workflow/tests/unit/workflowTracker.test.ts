import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const engine = vi.hoisted(() => ({ subset: false, lastAsyncContext: undefined as unknown }));
vi.mock('../../src/services/workflowTracker/loadMastra', async (original) => {
  const actual = await original<typeof import('../../src/services/workflowTracker/loadMastra')>();
  const { createMastraSubset } = await import('../../src/services/workflowTracker/mastraSubset');
  const zod = await import('zod/v3');
  return {
    ...actual,
    loadMastra: (...args: Parameters<typeof actual.loadMastra>) => {
      engine.lastAsyncContext = args[1];
      return engine.subset ? { workflows: createMastraSubset(), zod } : actual.loadMastra(...args);
    },
  };
});
import { z } from 'zod/v3';

import { WORKFLOW_SESSION_PROVENANCE } from '../../src/constants/workflow';
import { workflowOutputVisible } from '../../src/services/workflowArtifacts';
import type { WorkflowJsonObject } from '../../src/services/workflowStore/type';
import {
  createWorkflowTracker,
  listDynamicWorkflowRecords,
  mountWorkflowTracker,
} from '../../src/services/workflowTracker';
import type {
  DynamicWorkflowRecord,
  WorkflowTracker,
  WorkflowTrackerOptions,
} from '../../src/services/workflowTracker/type';
import type { DynamicWorkflowSnapshot } from '../../src/types/dynamicWorkflow';
import { createTestWorkflowRuntime } from '../helpers/workflowRuntime';

interface Step {
  id: string;
}
interface Run {
  runId: string;
  start(value: { inputData: unknown }): Promise<{ status: string }>;
  cancel(): Promise<void>;
}
interface Workflow extends Step {
  then(value: Step): Workflow;
  parallel(values: Step[]): Workflow;
  branch(values: [(params: { inputData: unknown }) => unknown, Step][]): Workflow;
  foreach(value: Workflow, options?: { concurrency?: number }): Workflow;
  commit(): Workflow;
  createRun(): Promise<Run>;
}
interface Api {
  resume(recordId: string, options?: { retryUncertain?: boolean }): Promise<{ specifier: string }>;
  createStep(value: {
    id: string;
    inputSchema: unknown;
    outputSchema: unknown;
    execute: (params: { inputData: unknown; runId: string }) => unknown;
  }): Step;
  createWorkflow(value: { id: string; inputSchema: unknown; outputSchema: unknown }): Workflow;
}
const runtimes: WorkflowTracker[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});
const trackerPlatform = createNodePlatform();
async function setup(publish?: () => void, options: Partial<WorkflowTrackerOptions> = {}) {
  const runtime = await createWorkflowTracker({
    sessionId: 'session',
    publish,
    asyncContext: trackerPlatform.asyncContext,
    moduleLoader: trackerPlatform.moduleLoader,
    ...options,
  });
  runtimes.push(runtime);
  const controller = new AbortController();
  const cleanup: (() => void | Promise<void>)[] = [];
  const namespace = runtime.namespace(new AbortController().signal);
  const api = namespace.bind({
    sessionId: 'session',
    source: 'return await savedWorkflow();',
    signal: controller.signal,
    onDispose: (fn) => cleanup.push(fn),
  }) as unknown as Api;
  const workflow = (id: string) => api.createWorkflow({ id, inputSchema: z.unknown(), outputSchema: z.unknown() });
  const step = (id: string, execute: (params: { inputData: unknown; runId: string }) => unknown = (p) => p.inputData) =>
    api.createStep({ id, inputSchema: z.unknown(), outputSchema: z.unknown(), execute });
  return { runtime, api, namespace, workflow, step, controller, cleanup };
}

it('checks the dynamic workflow discovery contract', async () => {
  const { namespace } = await setup();
  assertCodemodeContract({
    exceptions: [
      {
        member: 'createWorkflow',
        fieldPath: '$.createRun.start.error',
        reason: 'Mastra forwards the user callback failure without a fixed error schema.',
      },
      ...['z.unknown', 'z.any'].flatMap((member) =>
        ['$._output', '$.parse'].map((fieldPath) => ({
          member,
          fieldPath,
          reason: 'This Zod constructor accepts arbitrary user values without narrowing them.',
        })),
      ),
    ],
    namespace: {
      ...namespace,
      bind(run) {
        const bound = namespace.bind(run);
        // z is the entire third-party Zod v3 module. Only its documented constructors are Po contracts.
        const keys = [
          'string',
          'number',
          'boolean',
          'null',
          'unknown',
          'any',
          'literal',
          'enum',
          'object',
          'array',
          'record',
          'union',
        ];
        const constructors = bound.z as Record<string, unknown>;
        return { ...bound, z: Object.fromEntries(keys.map((key) => [key, constructors[key]])) };
      },
    },
    run: { sessionId: 'session', caller: 'main', signal: new AbortController().signal, onDispose: () => {} },
  });
});
it('rolls back tracker registrations after publication fails, even if a stop throws', async () => {
  const stops: string[] = [];
  const warn = vi.fn();
  await expect(
    mountWorkflowTracker({
      sessionId: 'session',
      signal: new AbortController().signal,
      warn,
      scope: {
        on: () => () => {
          stops.push('event');
        },
        answer: () => () => {
          stops.push('answer');
          throw new Error('bad stop');
        },
        follow: () => () => {
          stops.push('namespace');
        },
      },
      publish: () => {
        throw new Error('publish failed');
      },
    }),
  ).rejects.toThrow('publish failed');
  expect(stops).toEqual(['namespace', 'answer', 'event']);
  expect(warn).toHaveBeenCalledOnce();
});

describe.each(['desktop', 'subset'])('%s tracker', (implementation) => {
  beforeEach(() => {
    engine.subset = implementation === 'subset';
  });

  describe('tracked Mastra execution', () => {
    it('validates its own API boundary and refuses mutation after commit', async () => {
      const { api, workflow, step, runtime } = await setup();
      const base = { inputSchema: z.unknown(), outputSchema: z.unknown() };
      expect(() => api.createWorkflow(null as unknown as Parameters<Api['createWorkflow']>[0])).toThrow(
        'must be an object',
      );
      expect(() => api.createWorkflow({ ...base, id: '' })).toThrow('non-empty');
      expect(() =>
        api.createWorkflow({ ...base, id: 'x', description: 5 } as Parameters<Api['createWorkflow']>[0]),
      ).toThrow('description');
      expect(() => api.createWorkflow({ id: 'x', inputSchema: {}, outputSchema: z.unknown() })).toThrow('Zod');
      expect(() => api.createStep({ ...base, id: 'x', execute: undefined as unknown as () => unknown })).toThrow(
        'function',
      );
      const uncommitted = workflow('uncommitted');
      await expect(uncommitted.createRun()).rejects.toThrow('Commit');
      expect(() => workflow('outer').then(uncommitted)).toThrow('Commit nested');
      const duplicate = step('same');
      expect(() => workflow('duplicates').parallel([duplicate, duplicate])).toThrow('distinct step ids');
      expect(() => workflow('empty').parallel([])).toThrow('non-empty');
      expect(() => workflow('empty-branch').branch([])).toThrow('predicate/step');
      expect(() =>
        workflow('bad-branch').branch([[null, duplicate]] as unknown as Parameters<Workflow['branch']>[0]),
      ).toThrow('predicate');
      const committed = workflow('committed').then(step('phase')).commit();
      expect(() => committed.then(step('late'))).toThrow('already committed');
      runtime.inlineRun({ sessionId: 'session', runId: 'outside', status: 'running' });
      runtime.inlineRun({ sessionId: 'session', runId: 'outside', status: 'completed' });
      expect(runtime.snapshot().runs).toEqual([]);
    });

    it('loads Mastra only at first constructor use, once per tracker', async () => {
      const spy = vi.spyOn(trackerPlatform.moduleLoader, 'createRequire');
      const { workflow } = await setup();
      expect(spy).toHaveBeenCalledTimes(0);
      workflow('first');
      workflow('second');
      expect(spy).toHaveBeenCalledTimes(engine.subset ? 0 : 1);
      spy.mockRestore();
    });

    it('assigns graph-position identity when a step is reused across parallel and sequential nested workflows', async () => {
      const { runtime, workflow, step } = await setup();
      let sequence = 0;
      const shared = step('shared', ({ inputData }) => {
        const child = `child-${++sequence}`;
        runtime.inlineRun({ sessionId: 'session', runId: child, status: 'running' });
        runtime.inlineRun({ sessionId: 'session', runId: child, status: 'completed' });
        return inputData;
      });
      const a = workflow('a').then(shared).commit();
      const b = workflow('b').then(shared).commit();
      for (const parallel of [true, false]) {
        const root = workflow(parallel ? 'parallel-root' : 'sequential-root');
        (parallel ? root.parallel([a, b]) : root.then(a).then(b)).commit();
        expect(await (await root.createRun()).start({ inputData: null })).toMatchObject({ status: 'success' });
        const phases = runtime.snapshot().runs.at(-1)!.groups[0]!.items[0]!.phases;
        expect(phases).toHaveLength(2);
        expect(new Set(phases.map((p) => p.key)).size).toBe(2);
        expect(phases.every((p) => p.executionStatus === 'completed' && p.agents.length === 1)).toBe(true);
        expect(new Set(phases.flatMap((p) => p.agents.map((a) => a.runId))).size).toBe(2);
      }
    });

    it('reconciles step input validation failures before execute, including foreach items', async () => {
      const { runtime, workflow, step, api } = await setup();
      let called = false;
      const invalid = api.createStep({
        id: 'invalid',
        inputSchema: z.number(),
        outputSchema: z.unknown(),
        execute: () => {
          called = true;
          return null;
        },
      });
      const item = workflow('item').then(invalid).then(step('later')).commit();
      const root = workflow('root').foreach(item).commit();
      expect(await (await root.createRun()).start({ inputData: ['not-a-number', 'queued'] })).toMatchObject({
        status: 'failed',
      });
      expect(called).toBe(false);
      const items = runtime.snapshot().runs[0]!.groups[0]!.items;
      expect(items[0]!.phases.map((p) => p.executionStatus)).toEqual(['failed', 'skipped']);
      expect(items[0]!.phases[0]!.error).toContain('input validation failed');
      expect(items[1]!.status).toBe('skipped');
    });

    it('preserves Mastra 1.78 output-schema behavior rather than adding another validation engine', async () => {
      const { runtime, workflow, api } = await setup();
      const mismatch = api.createStep({
        id: 'mismatch',
        inputSchema: z.unknown(),
        outputSchema: z.number(),
        execute: () => 'still-a-string',
      });
      const root = workflow('root').then(mismatch).commit();
      expect(await (await root.createRun()).start({ inputData: null })).toMatchObject({
        status: 'success',
        result: 'still-a-string',
      });
      expect(runtime.snapshot().runs[0]!.groups[0]!.items[0]!.phases[0]!.executionStatus).toBe('completed');
    });

    it('observes exact resolver input, stable duplicate item indices, phases and live child links at concurrency three', async () => {
      const { runtime, workflow, step } = await setup();
      let active = 0,
        peak = 0;
      const phase = (id: string) =>
        step(id, async ({ inputData }) => {
          const child = `child-${id}-${active}-${Math.random()}`;
          runtime.inlineRun({ sessionId: 'other', runId: 'ignored', status: 'running' });
          runtime.inlineRun({ sessionId: 'session', runId: child, status: 'running' });
          const live = runtime
            .snapshot()
            .runs[0]!.groups.flatMap((g) => g.items)
            .flatMap((i) => i.phases)
            .find((p) => p.agents.some((a) => a.runId === child));
          expect(live?.executionStatus).toBe('running');
          expect(live?.label).toBe(id);
          active++;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, id === 'gather' ? 7 : 2));
          active--;
          runtime.inlineRun({ sessionId: 'session', runId: child, status: 'completed' });
          return inputData;
        });
      const item = workflow('item').then(phase('gather')).then(phase('check')).commit();
      const root = workflow('root')
        .then(step('prepare', () => ['same', 'same', 'third', 'fourth', 'fifth', 'sixth']))
        .foreach(item, { concurrency: 3 })
        .commit();
      expect(await (await root.createRun()).start({ inputData: null })).toMatchObject({ status: 'success' });
      expect(peak).toBe(3);
      const snapshot = runtime.snapshot();
      const group = snapshot.runs[0]!.groups.find((g) => g.label === 'item')!;
      expect(group.total).toBe(6);
      expect(group.items.map((i) => i.index)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(new Set(group.items.map((i) => i.key)).size).toBe(6);
      expect(group.items.every((i) => i.status === 'completed' && i.phases.every((p) => p.agents.length === 1))).toBe(
        true,
      );
      expect(group.counts.completed).toBe(6);
      expect(JSON.stringify(snapshot)).not.toContain('same');
      snapshot.runs.splice(0);
      expect(runtime.snapshot().runs).toHaveLength(1);
    });

    it('runs dynamicWorkflow.agent only from a main-agent step and links its child session to the phase', async () => {
      const run = vi.fn(async (_input: unknown, options: { onStarted?: (id: string, hash: string) => void }) => {
        options.onStarted?.('child-session', 'hash');
        return { sessionId: 'child-session', status: 'failed' as const, output: '', error: 'boom' };
      });
      const { runtime, namespace } = await setup(undefined, { agentRun: () => ({ run }) });
      const bind = (caller?: 'main' | 'child') =>
        namespace.bind({
          sessionId: 'session',
          source: 'return 1;',
          signal: new AbortController().signal,
          onDispose: () => undefined,
          ...(caller === undefined ? {} : { caller }),
        }) as unknown as Api & { agent(input: unknown): Promise<unknown> };
      const main = bind('main');
      await expect(main.agent({ task: 'outside' })).rejects.toThrow('inside a running createStep');
      await expect(bind('child').agent({ task: 'x' })).rejects.toThrow('main agent');
      const ask = main.createStep({
        id: 'ask',
        inputSchema: z.unknown(),
        outputSchema: z.unknown(),
        execute: () => main.agent({ task: 'review', preset: 'p', profile: null }),
      });
      const root = main
        .createWorkflow({ id: 'root', inputSchema: z.unknown(), outputSchema: z.unknown() })
        .then(ask)
        .commit();
      expect(await (await root.createRun()).start({ inputData: null })).toMatchObject({
        status: 'success',
        result: { status: 'failed', error: 'boom' },
      });
      expect(run.mock.calls[0]![1]).toMatchObject({ requireCodeMode: true });
      expect(run.mock.calls[0]![0]).toEqual({ task: 'review', preset: 'p', profile: null });
      const phase = runtime.snapshot().runs[0]!.groups[0]!.items[0]!.phases[0]!;
      expect(phase.agents).toEqual([{ runId: 'child-session', status: 'failed', session: true }]);
    });

    it('retains parallel and branch shape, skipped branches and child failure separate from Mastra success', async () => {
      const { runtime, workflow, step } = await setup();
      const left = step('left', ({ inputData }) => {
        runtime.inlineRun({ sessionId: 'session', runId: 'failed-child', status: 'running' });
        runtime.inlineRun({ sessionId: 'session', runId: 'failed-child', status: 'failed' });
        return inputData;
      });
      const root = workflow('root')
        .parallel([left, step('right')])
        .branch([
          [() => true, step('selected')],
          [() => false, step('not-selected')],
        ])
        .then(step('later'))
        .commit();
      expect(await (await root.createRun()).start({ inputData: 'ok' })).toMatchObject({ status: 'success' });
      const run = runtime.snapshot().runs[0]!;
      expect(run.executionStatus).toBe('completed');
      expect(run.status).toBe('failed');
      expect(run.shape.children.map((s) => s.kind)).toEqual(['parallel', 'branch', 'step']);
      const phases = run.groups[0]!.items[0]!.phases;
      expect(phases.find((p) => p.label === 'left')).toMatchObject({ status: 'failed', executionStatus: 'completed' });
      expect(phases.find((p) => p.label === 'not-selected')?.status).toBe('skipped');
      expect(phases.find((p) => p.label === 'later')?.status).toBe('completed');
    });

    it('tracks nested foreach and workflow steps without marking later phases skipped', async () => {
      const { runtime, workflow, step } = await setup();
      const inner = workflow('inner').then(step('inner-phase')).commit();
      const item = workflow('item')
        .then(inner)
        .then(step('after-inner'))
        .then(step('array', () => [1, 2]))
        .foreach(workflow('subitem').then(step('subphase')).commit(), { concurrency: 2 })
        .commit();
      const root = workflow('root').foreach(item, { concurrency: 2 }).commit();
      expect(await (await root.createRun()).start({ inputData: ['a', 'b'] })).toMatchObject({ status: 'success' });
      const groups = runtime.snapshot().runs[0]!.groups;
      expect(groups.map((g) => g.total)).toEqual([2, 2, 2]);
      expect(
        groups
          .flatMap((g) => g.items)
          .flatMap((i) => i.phases)
          .every((p) => p.status === 'completed'),
      ).toBe(true);
    });

    it('reports undefined callback and nonboolean branch failures; rejects unsupported and cross-bind inputs', async () => {
      const { runtime, workflow, step, api, namespace } = await setup();
      const root = workflow('undefined')
        .then(step('bad', () => undefined))
        .then(step('never'))
        .commit();
      expect(await (await root.createRun()).start({ inputData: 'x' })).toMatchObject({ status: 'failed' });
      expect(runtime.snapshot().runs[0]!.groups[0]!.items[0]!.phases.map((p) => p.status)).toEqual([
        'failed',
        'skipped',
      ]);
      const branch = workflow('branch')
        .branch([[() => undefined, step('not-run')]])
        .commit();
      await expect((await branch.createRun()).start({ inputData: null })).rejects.toThrow('must return a boolean');
      expect(runtime.snapshot().runs[1]).toMatchObject({ executionStatus: 'completed', status: 'failed' });
      expect(() => workflow('bare').foreach(step('bare') as Workflow, { concurrency: 2 })).toThrow(
        'committed tracked item workflow',
      );
      expect(() => workflow('bad-concurrency').foreach(workflow('nested').commit(), { concurrency: 0 })).toThrow(
        'positive integer',
      );
      expect(() =>
        namespace.bind({ sessionId: 'other', signal: new AbortController().signal, onDispose() {} }),
      ).toThrow('another session');
      expect(() =>
        api.createWorkflow({
          id: 'unsupported',
          inputSchema: z.unknown(),
          outputSchema: z.unknown(),
          storage: {},
        } as Parameters<Api['createWorkflow']>[0]),
      ).toThrow('storage');
      expect('stream' in root).toBe(false);
      expect(() => workflow('foreign').then({ id: 'not-tracked' })).toThrow('Only steps');
    });

    it('cancels active runs on exec disposal and refuses late use', async () => {
      const { runtime, workflow, step, cleanup } = await setup();
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const root = workflow('held')
        .then(
          step('wait', async () => {
            entered();
            await held;
            return null;
          }),
        )
        .commit();
      const run = await root.createRun();
      const result = run.start({ inputData: null });
      await ready;
      let disposed = false;
      const disposing = Promise.allSettled(
        cleanup.map(async (fn) => {
          await fn();
        }),
      ).then(() => {
        disposed = true;
      });
      expect(disposed).toBe(false);
      expect(runtime.snapshot().runs[0]!.executionStatus).toBe('running');
      await disposing;
      await result;
      const settled = runtime.snapshot();
      release();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(runtime.snapshot()).toEqual(settled);
      expect(runtime.snapshot().runs[0]!.status).toBe('stopped');
      await expect(run.start({ inputData: null })).rejects.toThrow('disposed');
    });

    it.each(['signal', 'run'] as const)(
      'aborts an uncooperative guest callback without hanging cleanup (%s)',
      async (mode) => {
        const { runtime, workflow, step, controller, cleanup } = await setup();
        let entered!: () => void;
        const ready = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const root = workflow('forever')
          .then(
            step('wait', () => {
              entered();
              return new Promise<never>(() => {});
            }),
          )
          .commit();
        const live = await root.createRun();
        const started = live.start({ inputData: null });
        await ready;
        if (mode === 'signal') controller.abort(new Error('test stop'));
        else void live.cancel();
        expect(runtime.snapshot().runs[0]!.executionStatus).toBe('running');
        let timeout: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all([
            started,
            ...cleanup.map(async (fn) => {
              await fn();
            }),
          ]),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('cleanup hung')), 500);
          }),
        ]).finally(() => clearTimeout(timeout));
        const native = await started;
        expect(['failed', 'canceled', 'cancelled']).toContain(native.status);
        expect(runtime.snapshot().runs[0]).toMatchObject({
          status: 'stopped',
          executionStatus: native.status === 'failed' ? 'failed' : 'stopped',
        });
        expect(runtime.snapshot().runs[0]!.groups[0]!.items[0]!.phases[0]).toMatchObject({
          status: 'stopped',
          executionStatus: 'failed',
        });
      },
    );

    it('does not invoke a scheduled guest callback after same-tick cancellation', async () => {
      let current: Awaited<ReturnType<typeof setup>> | undefined;
      current = await setup(() => {
        if (current?.runtime.snapshot().runs[0]?.groups[0]?.items[0]?.phases[0]?.executionStatus === 'running') {
          queueMicrotask(() => current!.controller.abort(new Error('scheduled stop')));
        }
      });
      let called = false;
      const root = current
        .workflow('scheduled')
        .then(
          current.step('phase', () => {
            called = true;
            return null;
          }),
        )
        .commit();
      await (await root.createRun()).start({ inputData: null });
      expect(called).toBe(false);
      expect(current.runtime.snapshot().runs[0]!.status).toBe('stopped');
    });

    it('admits known child terminal events, but no new children, during session disposal', async () => {
      const { runtime, workflow, step } = await setup();
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const root = workflow('dispose')
        .then(
          step('phase', () => {
            runtime.inlineRun({ sessionId: 'session', runId: 'known', status: 'running' });
            entered();
            return new Promise<never>(() => {});
          }),
        )
        .commit();
      const started = (await root.createRun()).start({ inputData: null });
      await ready;
      const disposing = runtime.dispose();
      runtime.inlineRun({ sessionId: 'session', runId: 'known', status: 'stopped' });
      runtime.inlineRun({ sessionId: 'session', runId: 'late-new', status: 'running' });
      await disposing;
      await started;
      const phase = runtime.snapshot().runs[0]!.groups[0]!.items[0]!.phases[0]!;
      expect(phase.agents).toEqual([{ runId: 'known', status: 'stopped' }]);
      expect(phase).toMatchObject({ status: 'stopped', executionStatus: 'failed' });
    });

    it('retains only 20 terminal roots, publishes bounded rows and full aggregate counts', async () => {
      const { runtime, workflow, step } = await setup();
      const item = workflow('item').then(step('phase')).commit();
      const root = workflow('large').foreach(item, { concurrency: 50 }).commit();
      expect(
        await (await root.createRun()).start({ inputData: Array.from({ length: 1003 }, () => null) }),
      ).toMatchObject({ status: 'success' });
      const group = runtime.snapshot().runs[0]!.groups[0]!;
      expect(group).toMatchObject({ total: 1003, truncated: true, counts: { completed: 1003 } });
      expect(group.items).toHaveLength(1000);
      const small = workflow('small').then(step('small-phase')).commit();
      for (let i = 0; i < 21; i++) await (await small.createRun()).start({ inputData: null });
      expect(runtime.snapshot().runs).toHaveLength(20);
    }, 30000);

    it('keeps execution independent of publisher errors', async () => {
      const { workflow, step } = await setup(() => {
        throw new Error('observer');
      });
      expect(
        await (await workflow('observed').then(step('phase')).commit().createRun()).start({ inputData: null }),
      ).toMatchObject({ status: 'success' });
    });
  });

  describe('dynamic workflow journal', () => {
    function storage() {
      const directory = mkdtempSync(join(tmpdir(), 'dynamic-journal-'));
      directories.push(directory);
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      return { directory, runtime, artifactRoot: async () => directory, store: runtime.workflowStore!()! };
    }
    it.each(['live', 'fenced', 'detached', 'aborted', 'late success'])(
      'handles recovery after admission: %s',
      async (state) => {
        const saved = storage();
        const controller = new AbortController();
        let ready!: () => void;
        let resolve!: (value: number) => void;
        let reject!: (error: Error) => void;
        const pending = new Promise<number>((yes, no) => {
          resolve = yes;
          reject = no;
        });
        const highWater = vi.fn(() => pending);
        const list = vi.fn(async () => []);
        const store = { ...saved.store, maxDynamicRunRevision: highWater, listDynamicRuns: list };
        const warn = vi.fn(() => {
          if (state === 'fenced') throw new Error('Host activation ended.');
        });
        const fallback = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const runExit = vi.fn((effect: Effect.Effect<unknown, unknown>, options?: { signal?: AbortSignal }) =>
          Effect.runPromiseExit(effect, options),
        );
        const detach = await mountWorkflowTracker({
          sessionId: 'session',
          runtime: { ...saved.runtime, invocation: { runExit } as never, workflowStore: () => store },
          signal: controller.signal,
          warn,
          agent: {
            context: {
              session: {
                onAdmissionReady(callback: () => void) {
                  ready = callback;
                  return () => {};
                },
              },
            },
          } as unknown as Parameters<typeof mountWorkflowTracker>[0]['agent'],
          scope: { on: () => () => {}, answer: () => () => {}, follow: () => () => {} },
        });
        try {
          ready();
          await vi.waitFor(() => expect(highWater).toHaveBeenCalledOnce());
          if (state === 'detached' || state === 'late success') await detach();
          if (state === 'aborted') controller.abort();
          if (state === 'late success') resolve(1);
          else reject(new Error('recovery failed'));
          await new Promise((done) => setTimeout(done, 0));
          if (state === 'live' || state === 'fenced') {
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('recovery failed'));
          } else {
            ready();
            expect(warn).not.toHaveBeenCalled();
            expect(highWater).toHaveBeenCalledOnce();
          }
          expect(list).not.toHaveBeenCalled();
          expect(fallback).not.toHaveBeenCalled();
          if (state === 'fenced') {
            expect(runExit).toHaveBeenCalled();
          }
        } finally {
          fallback.mockRestore();
          await detach();
        }
      },
    );
    const records = (saved: ReturnType<typeof storage>) => listDynamicWorkflowRecords(saved.runtime, 'session');
    async function save(saved: ReturnType<typeof storage>, recordId: string, record: DynamicWorkflowRecord) {
      await saved.store.updateDynamicRun({
        recordId,
        status: record.status,
        state: { roots: record.roots, runs: record.runs } as unknown as WorkflowJsonObject,
        revision: record.revision,
      });
    }
    async function interrupted(saved: ReturnType<typeof storage>) {
      const { recordId, record } = (await records(saved))[0]!;
      const folder = join(saved.directory, 'workflow', 'dynamic', recordId);
      record.status = 'interrupted';
      await save(saved, recordId, record);
      return { recordId, folder, record };
    }
    it('memoizes foreach paths separately and resumes only in the armed binding', async () => {
      const saved = storage();
      const called = vi.fn(({ inputData }: { inputData: unknown }) => inputData);
      const execute = async (test: Awaited<ReturnType<typeof setup>>) => {
        const item = test.workflow('item').then(test.step('leaf', called)).commit();
        return (await test.workflow('root').foreach(item, { concurrency: 2 }).commit().createRun()).start({
          inputData: ['a', 'b'],
        });
      };
      await execute(await setup(undefined, saved));
      const { recordId, folder } = await interrupted(saved);
      expect((await saved.store.readDynamicRun(recordId))?.source).toBe('return await savedWorkflow();');
      const journal = await saved.store.listDynamicSteps(recordId);
      expect(journal).toHaveLength(2);
      expect(journal.every((entry) => entry.kind === 'output' && entry.state === 'completed')).toBe(true);
      expect(journal.map((entry) => JSON.parse(entry.path))).toEqual(
        expect.arrayContaining([
          [{ workflowId: 'root' }, { workflowId: 'item' }, { foreachIndex: 0 }, { stepId: 'leaf' }],
          [{ workflowId: 'root' }, { workflowId: 'item' }, { foreachIndex: 1 }, { stepId: 'leaf' }],
        ]),
      );
      const resumed = await setup(undefined, saved);
      await expect(resumed.api.resume(recordId)).resolves.toEqual({ specifier: join(folder, 'source.ts') });
      await execute(resumed);
      expect(called).toHaveBeenCalledTimes(2);
      expect(resumed.runtime.snapshot().runs[0]?.status).toBe('completed');
      await execute(await setup(undefined, saved));
      expect(called).toHaveBeenCalledTimes(4);
    });
    it('replays completed outputs and refuses an interrupted step until its retry is acknowledged', async () => {
      const saved = storage();
      const completed = vi.fn(() => 'saved');
      const repeated = vi.fn(() => 'done');
      const first = await setup(undefined, { ...saved, closeReason: () => 'host_shutdown' });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const root = first
        .workflow('root')
        .then(first.step('complete', completed))
        .then(
          first.step('interrupt', () => {
            enter();
            return new Promise(() => undefined);
          }),
        )
        .commit();
      const started = (await root.createRun()).start({ inputData: 'x' });
      await entered;
      first.controller.abort();
      expect(['failed', 'canceled', 'cancelled']).toContain((await started).status);
      const entries = await records(saved);
      expect(entries[0]?.record.status).toBe('interrupted');
      const steps = await saved.store.listDynamicSteps(entries[0]!.recordId);
      expect(steps.map((step) => [JSON.parse(step.path).at(-1).stepId, step.state])).toEqual([
        ['complete', 'completed'],
        ['interrupt', 'started'],
      ]);
      const rerun = async (options?: { retryUncertain: boolean }) => {
        const resumed = await setup(undefined, saved);
        await resumed.api.resume(entries[0]!.recordId, options);
        const next = resumed
          .workflow('root')
          .then(resumed.step('complete', completed))
          .then(resumed.step('interrupt', repeated))
          .commit();
        return (await next.createRun()).start({ inputData: 'x' });
      };
      // Whether the interrupted effect happened is unknown, so replay stops before it.
      await expect(rerun()).resolves.toMatchObject({ status: 'failed' });
      expect(repeated).not.toHaveBeenCalled();
      expect((await records(saved))[0]?.record.status).toBe('interrupted');
      await expect(rerun({ retryUncertain: true })).resolves.toMatchObject({ status: 'success' });
      expect(completed).toHaveBeenCalledTimes(1);
      expect(repeated).toHaveBeenCalledTimes(1);
      for (const name of ['source.ts'])
        expect(workflowOutputVisible(`dynamic/${entries[0]!.recordId}/${name}`, 'file')).toBe(false);
      expect(workflowOutputVisible('dynamic', 'directory')).toBe(false);
    });
    it('hands a repeated step the team.run its interrupted execution started, for the same ask only', async () => {
      const saved = storage();
      const first = await setup(undefined, { ...saved, closeReason: () => 'host_shutdown' });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const root = first
        .workflow('root')
        .then(
          first.step('agent', () => {
            first.runtime.inlineRun({ sessionId: 'session', runId: 'run-1', status: 'running', promptHash: 'ask' });
            enter();
            return new Promise(() => undefined);
          }),
        )
        .commit();
      const started = (await root.createRun()).start({ inputData: 'x' });
      await entered;
      first.controller.abort();
      expect(['failed', 'canceled', 'cancelled']).toContain((await started).status);
      const entries = await records(saved);
      expect(
        (await saved.store.listDynamicSteps(entries[0]!.recordId)).find((step) => step.kind === 'agent'),
      ).toMatchObject({ state: 'completed', promptHash: 'ask', result: 'run-1' });
      const resumed = await setup(undefined, saved);
      await resumed.api.resume(entries[0]!.recordId, { retryUncertain: true });
      const answers: (string | undefined)[] = [];
      const next = resumed
        .workflow('root')
        .then(
          resumed.step('agent', () => {
            answers.push(
              resumed.runtime.previousInlineRun('session', 'ask'),
              resumed.runtime.previousInlineRun('session', 'edited ask'),
              resumed.runtime.previousInlineRun('another session', 'ask'),
            );
            return 'done';
          }),
        )
        .commit();
      await (await next.createRun()).start({ inputData: 'x' });
      expect(answers).toEqual(['run-1', undefined, undefined]);
      // Outside a step there is no earlier call to continue.
      expect(resumed.runtime.previousInlineRun('session', 'ask')).toBeUndefined();
    });
    it('keeps the saved source immutable while a changed script still replays completed steps', async () => {
      const saved = storage();
      const original = await setup(undefined, saved);
      await (
        await original.workflow('root').then(original.step('leaf')).commit().createRun()
      ).start({ inputData: 'x' });
      const { recordId, folder } = await interrupted(saved);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'source.ts'), 'modified');
      const resumed = await setup(undefined, saved);
      await resumed.api.resume(recordId);
      // The import export is rewritten from the database, so a local edit never replaces the saved source.
      expect(readFileSync(join(folder, 'source.ts'), 'utf8')).toBe('return await savedWorkflow();');
      const kept = vi.fn(() => 'x');
      const added = vi.fn(() => 'y');
      const root = resumed
        .workflow('root')
        .then(resumed.step('leaf', kept))
        .then(resumed.step('added', added))
        .commit();
      await (await root.createRun()).start({ inputData: 'x' });
      expect(kept).not.toHaveBeenCalled();
      expect(added).toHaveBeenCalledOnce();
    });
    it.each(['workflowId', 'input', 'ordinal'])('rejects %s mismatch before any callback', async (mismatch) => {
      const saved = storage();
      const original = await setup(undefined, saved);
      await (
        await original.workflow('root').then(original.step('leaf')).commit().createRun()
      ).start({ inputData: 'x' });
      const { recordId, record } = await interrupted(saved);
      if (mismatch === 'ordinal') {
        record.roots[0]!.ordinal = 1;
        await save(saved, recordId, record);
      }
      const resumed = await setup(undefined, saved);
      const callback = vi.fn(() => 'x');
      await resumed.api.resume(recordId);
      const root = resumed
        .workflow(mismatch === 'workflowId' ? 'changed' : 'root')
        .then(resumed.step('leaf', callback))
        .commit();
      await expect(
        (await root.createRun()).start({ inputData: mismatch === 'input' ? 'changed' : 'x' }),
      ).rejects.toThrow('root mismatch');
      expect(callback).not.toHaveBeenCalled();
    });
    it('admits once across concurrent and repeated starts, restores stopped metadata and advances the saved revision', async () => {
      const saved = storage();
      const original = await setup(undefined, saved);
      await (
        await original.workflow('root').then(original.step('leaf')).commit().createRun()
      ).start({ inputData: 'x' });
      const { recordId, record } = await interrupted(saved);
      const requests = new Set<string>();
      const admitPrompt = vi.fn(async (_text, _delivery, _origin, requestId) => {
        requests.add(requestId);
      });
      const execution = { session: { admitPrompt } } as unknown as PoHeadlessExecutionContext;
      const restarted = await setup(undefined, saved);
      await Promise.all([restarted.runtime.start(execution), restarted.runtime.start(execution)]);
      expect(admitPrompt).toHaveBeenCalledWith(
        expect.stringContaining(`dynamicWorkflow.resume('${recordId}')`),
        'followUp',
        undefined,
        `dynamic-resume:${recordId}`,
      );
      await restarted.runtime.start(execution);
      expect(admitPrompt).toHaveBeenCalledTimes(1);
      expect(requests).toEqual(new Set([`dynamic-resume:${recordId}`]));
      expect(restarted.runtime.snapshot().revision).toBeGreaterThan(record.revision);
      expect(restarted.runtime.snapshot().runs[0]).toMatchObject({
        status: 'stopped',
        error: 'Interrupted by a Po restart; the agent was asked to resume it.',
      });
      // A separate mount retries the same durable admission id, not a new prompt identity.
      await (await setup(undefined, saved)).runtime.start(execution);
      expect(requests.size).toBe(1);
      const child = await setup(undefined, saved);
      await child.runtime.start({
        ...execution,
        sessionContext: { provenance: WORKFLOW_SESSION_PROVENANCE },
      } as PoHeadlessExecutionContext);
      expect(child.runtime.snapshot().runs).toEqual([]);
      expect(admitPrompt).toHaveBeenCalledTimes(2);
    });
    it('asks the agent to resume behind a one-line notice', async () => {
      const saved = storage();
      const original = await setup(undefined, saved);
      await (
        await original.workflow('root').then(original.step('leaf')).commit().createRun()
      ).start({ inputData: 'x' });
      const { recordId } = await interrupted(saved);
      const admitMessage = vi.fn(async () => undefined);
      const admitPrompt = vi.fn();
      const restarted = await setup(undefined, saved);
      await restarted.runtime.start({
        session: { admitMessage, admitPrompt },
      } as unknown as PoHeadlessExecutionContext);
      expect(admitMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: expect.stringContaining(`dynamicWorkflow.resume('${recordId}')`),
          details: { notice: 'Workflow interrupted by a restart · resuming' },
        }),
        'followUp',
        `dynamic-resume:${recordId}`,
      );
      expect(admitPrompt).not.toHaveBeenCalled();
    });
    it('does not enqueue a resume prompt after disposal during source export', async () => {
      const saved = storage();
      const original = await setup(undefined, saved);
      await (
        await original.workflow('root').then(original.step('leaf')).commit().createRun()
      ).start({ inputData: 'x' });
      await interrupted(saved);
      const admitPrompt = vi.fn();
      const restarted = await setup(undefined, {
        ...saved,
        artifactRoot: async () => {
          await restarted.runtime.dispose();
          return saved.directory;
        },
      });
      await restarted.runtime.start({ session: { admitPrompt } } as unknown as PoHeadlessExecutionContext);
      expect(admitPrompt).not.toHaveBeenCalled();
    });
    it.each([undefined, 'released', 'host_shutdown'] as const)(
      'records cancellation for close reason %s',
      async (reason) => {
        const saved = storage();
        const test = await setup(undefined, { ...saved, closeReason: () => reason });
        let entered!: () => void;
        const active = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const root = test
          .workflow('root')
          .then(
            test.step('wait', () => {
              entered();
              return new Promise(() => undefined);
            }),
          )
          .commit();
        const started = (await root.createRun()).start({ inputData: 'x' });
        await active;
        test.controller.abort();
        expect(['failed', 'canceled', 'cancelled']).toContain((await started).status);
        const entries = await records(saved);
        expect(entries[0]?.record.status).toBe(reason ? 'interrupted' : 'stopped');
        expect(test.runtime.snapshot().runs[0]?.status).toBe('stopped');
      },
    );
    it('does not memoize non-serializable outputs and skips malformed records', async () => {
      const saved = storage();
      const first = await setup(undefined, saved);
      const called = vi.fn(() => ({ value: 1n }));
      const execute = async (test: Awaited<ReturnType<typeof setup>>) =>
        (await test.workflow('root').then(test.step('leaf', called)).commit().createRun()).start({ inputData: 'x' });
      await execute(first);
      const { recordId, record } = await interrupted(saved);
      expect(await saved.store.listDynamicSteps(recordId)).toEqual([]);
      const resumed = await setup(undefined, saved);
      await resumed.api.resume(recordId);
      await execute(resumed);
      expect(called).toHaveBeenCalledTimes(2);
      const existing = (await saved.store.readDynamicRun(recordId))!;
      for (const [id, state] of [
        ['invalid', {}],
        ['invalid-roots', { roots: [null] }],
        ['invalid-runs', { roots: record.roots, runs: [null] }],
      ] as const)
        await saved.store.createDynamicRun({
          recordId: id,
          authorityId: existing.authorityId,
          ownerSessionId: 'session',
          source: 'x',
          sourceHash: 'x',
          state: state as unknown as WorkflowJsonObject,
          revision: 0,
        });
      expect(await records(saved)).toHaveLength(1);
    });
    it('selectively recovers only resumable records and preserves revision high-water mark', async () => {
      const saved = storage();
      const authorityId = join(saved.runtime.homeDirectory, '.workflow-mcp');
      await saved.store.createDynamicRun({
        recordId: 'terminal-high',
        authorityId,
        ownerSessionId: 'session',
        source: 'terminal();',
        sourceHash: 'h-term',
        state: { roots: [] },
        revision: 50,
      });
      await saved.store.updateDynamicRun({
        recordId: 'terminal-high',
        status: 'completed',
        state: { roots: [] },
        revision: 50,
      });
      for (const [id, rev] of [
        ['rec-a', 3],
        ['rec-b', 5],
      ] as const) {
        await saved.store.createDynamicRun({
          recordId: id,
          authorityId,
          ownerSessionId: 'session',
          source: `return ${JSON.stringify(id)};`,
          sourceHash: `h-${id}`,
          state: {
            roots: [{ workflowId: id, ordinal: 0, inputHash: 'in', status: 'interrupted', runKey: `run-${id}` }],
            runs: [
              {
                key: `run-${id}`,
                workflowId: id,
                label: id,
                status: 'running',
                executionStatus: 'running',
                startedAt: 1,
                shape: { key: `s-${id}`, label: id, kind: 'sequence', children: [] },
                groups: [],
              },
            ],
          },
          revision: rev,
        });
        await saved.store.updateDynamicRun({
          recordId: id,
          status: 'interrupted',
          state: {
            roots: [{ workflowId: id, ordinal: 0, inputHash: 'in', status: 'interrupted', runKey: `run-${id}` }],
            runs: [
              {
                key: `run-${id}`,
                workflowId: id,
                label: id,
                status: 'running',
                executionStatus: 'running',
                startedAt: 1,
                shape: { key: `s-${id}`, label: id, kind: 'sequence', children: [] },
                groups: [],
              },
            ],
          },
          revision: rev,
        });
      }
      const maxCalls: unknown[][] = [];
      const listCalls: unknown[][] = [];
      const updateCalls: { recordId: string; revision: number }[] = [];
      const wrappedStore = new Proxy(saved.store, {
        get(target, prop) {
          if (prop === 'maxDynamicRunRevision') {
            return (...args: Parameters<typeof target.maxDynamicRunRevision>) => {
              maxCalls.push(args);
              return target.maxDynamicRunRevision(...args);
            };
          }
          if (prop === 'listDynamicRuns') {
            return (...args: Parameters<typeof target.listDynamicRuns>) => {
              listCalls.push(args);
              return target.listDynamicRuns(...args);
            };
          }
          if (prop === 'updateDynamicRun') {
            return (...args: Parameters<typeof target.updateDynamicRun>) => {
              updateCalls.push({ recordId: args[0].recordId, revision: args[0].revision });
              return target.updateDynamicRun(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const wrappedRuntime = { ...saved.runtime, workflowStore: () => wrappedStore };
      const admitPrompt = vi.fn();
      const frames: DynamicWorkflowSnapshot[] = [];
      const tracker = await createWorkflowTracker({
        sessionId: 'session',
        runtime: wrappedRuntime,
        artifactRoot: async () => saved.directory,
        publish: (frame) => frames.push(frame),
        asyncContext: trackerPlatform.asyncContext,
        moduleLoader: trackerPlatform.moduleLoader,
      });
      runtimes.push(tracker);
      await tracker.start({ session: { admitPrompt } } as unknown as PoHeadlessExecutionContext);
      expect(maxCalls).toHaveLength(1);
      expect(listCalls).toEqual([[expect.any(String), 'session', ['running', 'interrupted']]]);
      // One batched recovery write per resumable record, never revisiting earlier records.
      expect(updateCalls).toHaveLength(2);
      expect(updateCalls.map((arg) => arg.revision)).toEqual([51, 51]);
      expect(frames).toHaveLength(1);
      expect(frames[0]?.revision).toBe(51);
      expect(admitPrompt).toHaveBeenCalledTimes(2);
    });
    it('persists only dirty records and bounds roots over 100 sequential workflows with delayed storage', async () => {
      const saved = storage();
      const writesByRecord = new Map<string, number>();
      let totalWrites = 0;
      const wrappedStore = new Proxy(saved.store, {
        get(target, prop) {
          if (prop === 'updateDynamicRun') {
            return async (...args: Parameters<typeof target.updateDynamicRun>) => {
              totalWrites++;
              writesByRecord.set(args[0].recordId, (writesByRecord.get(args[0].recordId) ?? 0) + 1);
              await Promise.resolve();
              return target.updateDynamicRun(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const wrappedRuntime = { ...saved.runtime, workflowStore: () => wrappedStore };
      const frames: DynamicWorkflowSnapshot[] = [];
      const tracker = await createWorkflowTracker({
        sessionId: 'session',
        runtime: wrappedRuntime,
        artifactRoot: async () => saved.directory,
        publish: (frame) => frames.push(frame),
        asyncContext: trackerPlatform.asyncContext,
        moduleLoader: trackerPlatform.moduleLoader,
      });
      runtimes.push(tracker);
      const namespace = tracker.namespace(new AbortController().signal);
      for (let i = 0; i < 100; i++) {
        const controller = new AbortController();
        const disposers: (() => void | Promise<void>)[] = [];
        const api = namespace.bind({
          sessionId: 'session',
          source: `return 'workflow-${i}'; ${'x'.repeat(256)}`,
          signal: controller.signal,
          onDispose: (fn) => disposers.push(fn),
        }) as unknown as Api;
        const wf = api
          .createWorkflow({ id: `wf-${i}`, inputSchema: z.unknown(), outputSchema: z.unknown() })
          .then(
            api.createStep({
              id: `step-${i}`,
              inputSchema: z.unknown(),
              outputSchema: z.unknown(),
              execute: ({ inputData }) => inputData,
            }),
          )
          .commit();
        await (await wf.createRun()).start({ inputData: i });
        for (const fn of disposers) await fn();
      }
      expect(writesByRecord.size).toBe(100);
      const maxPerRecord = Math.max(...writesByRecord.values());
      // Constant writes per workflow regardless of how many workflows ran before it.
      expect(maxPerRecord).toBeLessThanOrEqual(6);
      expect(totalWrites).toBeLessThanOrEqual(600);
      expect(tracker.snapshot().runs.length).toBeLessThanOrEqual(20);
    });
    it('resumes via primary-key lookup and tolerates late child updates after terminal release', async () => {
      const saved = storage();
      let updateCount = 0;
      const listCalls: unknown[][] = [];
      const readCalls: string[] = [];
      const wrappedStore = new Proxy(saved.store, {
        get(target, prop) {
          if (prop === 'updateDynamicRun') {
            return (...args: Parameters<typeof target.updateDynamicRun>) => {
              updateCount++;
              return target.updateDynamicRun(...args);
            };
          }
          if (prop === 'listDynamicRuns') {
            return (...args: Parameters<typeof target.listDynamicRuns>) => {
              listCalls.push(args);
              return target.listDynamicRuns(...args);
            };
          }
          if (prop === 'readDynamicRun') {
            return (...args: Parameters<typeof target.readDynamicRun>) => {
              readCalls.push(args[0]);
              return target.readDynamicRun(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const wrappedSaved = { ...saved, runtime: { ...saved.runtime, workflowStore: () => wrappedStore } };
      const first = await setup(undefined, wrappedSaved);
      const wf = first
        .workflow('root')
        .then(
          first.step('leaf', () => {
            first.runtime.inlineRun({ sessionId: 'session', runId: 'child-1', status: 'running' });
            return 'done';
          }),
        )
        .commit();
      await (await wf.createRun()).start({ inputData: 'x' });
      for (const fn of first.cleanup) await fn();
      updateCount = 0;
      first.runtime.inlineRun({ sessionId: 'session', runId: 'child-1', status: 'completed' });
      expect(updateCount).toBe(0);
      const agent = first.runtime.snapshot().runs[0]?.groups[0]?.items[0]?.phases[0]?.agents[0];
      expect(agent?.status).toBe('completed');
      const savedRecord = (await records(saved))[0]!;
      await saved.store.updateDynamicRun({
        recordId: savedRecord.recordId,
        status: 'interrupted',
        state: { roots: savedRecord.record.roots, runs: savedRecord.record.runs },
        revision: savedRecord.record.revision,
      });
      listCalls.length = 0;
      readCalls.length = 0;
      const resumed = await setup(undefined, wrappedSaved);
      await resumed.api.resume(savedRecord.recordId);
      expect(readCalls).toEqual([savedRecord.recordId]);
      expect(listCalls).toHaveLength(0);
    });
    it('never publishes frames above a failed durable write', async () => {
      const saved = storage();
      let call = 0;
      const wrappedStore = new Proxy(saved.store, {
        get(target, prop) {
          if (prop === 'updateDynamicRun') {
            return async (...args: Parameters<typeof target.updateDynamicRun>) => {
              call++;
              if (call === 1) {
                await Promise.resolve();
                throw new Error('disk full');
              }
              return target.updateDynamicRun(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const wrappedSaved = { ...saved, runtime: { ...saved.runtime, workflowStore: () => wrappedStore } };
      const frames: DynamicWorkflowSnapshot[] = [];
      const test = await setup(() => frames.push(test.runtime.snapshot()), wrappedSaved);
      const wf = test
        .workflow('root')
        .then(test.step('leaf', () => 'ok'))
        .commit();
      await expect((await wf.createRun()).start({ inputData: 'x' })).rejects.toThrow('disk full');
      expect(frames).toHaveLength(0);
      const index = runtimes.indexOf(test.runtime);
      if (index !== -1) runtimes.splice(index, 1);
      await expect(test.runtime.dispose()).rejects.toThrow('disk full');
    });
  });
});

describe('asyncContext forwarding through loadMastra', () => {
  it('forwards config.asyncContext from createWorkflowTracker to loadMastra', async () => {
    engine.lastAsyncContext = undefined;
    const platform = createNodePlatform();
    const tracker = await createWorkflowTracker({
      sessionId: 'ctx-session',
      moduleLoader: platform.moduleLoader,
      asyncContext: platform.asyncContext,
    });
    try {
      const controller = new AbortController();
      const bound = tracker.namespace(controller.signal).bind({
        source: '',
        sessionId: 'ctx-session',
        signal: controller.signal,
        onDispose: () => {},
      }) as { createWorkflow: (options: Record<string, unknown>) => unknown };
      bound.createWorkflow({ id: 'probe', inputSchema: z.any(), outputSchema: z.any() });
      expect(engine.lastAsyncContext).toBe(platform.asyncContext);
    } finally {
      await tracker.dispose();
    }
  });

  it('forwards asyncContext through loadMastra.edge to createEdgeLifecycle', async () => {
    const { loadMastra: loadEdgeMastra } = await import('../../src/services/workflowTracker/loadMastra.edge');
    const asyncContext = createNodePlatform().asyncContext;
    const carrier = asyncContext.create<string>();
    const loaded = loadEdgeMastra(undefined, asyncContext);
    expect(loaded.edge).toBe(true);
    const workflows = loaded.workflows as ReturnType<
      typeof import('../../src/services/workflowTracker/edgeLifecycle').createEdgeLifecycle
    >;
    const workflow = workflows.createWorkflow({ id: 'edge-ctx' });
    const run = await workflow.createRun();
    const result = carrier.run('owner-1', () => run.start({}));
    try {
      await run.ready.promise;
      await run.context!(async () => {
        await Promise.resolve();
        expect(carrier.current()).toBe('owner-1');
      });
      expect(carrier.current()).toBeUndefined();
    } finally {
      await run.cancel();
      await result;
    }
  });
});
