import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mode = vi.hoisted(() => ({ edge: true }));
vi.mock('../../../../layers/automation/po-workflow/src/services/workflowTracker/loadMastra', async (original) => {
  const desktop =
    await original<
      typeof import('../../../../layers/automation/po-workflow/src/services/workflowTracker/loadMastra')
    >();
  const edge = await import('../../../../layers/automation/po-workflow/src/services/workflowTracker/loadMastra.edge');
  return {
    loadMastra: (...args: Parameters<typeof desktop.loadMastra>) =>
      mode.edge ? edge.loadMastra(...args) : desktop.loadMastra(...args),
    decorateWorkflowNamespace: (...args: Parameters<typeof desktop.decorateWorkflowNamespace>) =>
      mode.edge ? edge.decorateWorkflowNamespace(...args) : desktop.decorateWorkflowNamespace(...args),
  };
});

import {
  createWorkflowTracker,
  listDynamicWorkflowRecords,
} from '../../../../layers/automation/po-workflow/src/services/workflowTracker';
import type { WorkflowTracker } from '../../../../layers/automation/po-workflow/src/services/workflowTracker/type';
import { createTestWorkflowRuntime } from '../../../../layers/automation/po-workflow/tests/helpers/workflowRuntime';
import { createQuickJsIsolate } from '../src/composition/isolate';

const trackers: WorkflowTracker[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(trackers.splice(0).map((tracker) => tracker.dispose()));
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});
const program = `
const {z, createStep, createWorkflow} = dynamicWorkflow;
const step = (id, execute = ({inputData}) => inputData) => createStep({id, inputSchema: z.any(), outputSchema: z.any(), execute});
const workflow = id => createWorkflow({id, inputSchema: z.any(), outputSchema: z.any()});
const item = workflow('item').then(step('agent', async ({inputData, getInitData, abortSignal}) => {
  if (abortSignal.aborted) throw new Error('unexpected abort');
  return await child({inputData, initial: getInitData()});
})).commit();
const root = workflow('root')
 .then(step('prepare', () => 2))
 .parallel([step('left', ({inputData}) => inputData + 1), step('right', ({inputData}) => inputData + 2)])
 .branch([[({inputData}) => inputData.left === 3, step('selected', () => [4, 5])], [() => false, step('skipped')]])
 .then(step('items', ({inputData}) => inputData.selected))
 .foreach(item, {concurrency: 2}).commit();
return await (await root.createRun()).start({inputData: null});`;

async function setup(edge = true, storage = false) {
  mode.edge = edge;
  const directory = mkdtempSync(join(tmpdir(), 'edge-dynamic-'));
  directories.push(directory);
  const platform = createNodePlatform({
    homeDirectory: directory,
    temporaryDirectory: directory,
  });
  const runtime = storage
    ? createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      })
    : undefined;
  const tracker = await createWorkflowTracker({
    sessionId: 'session',
    asyncContext: platform.asyncContext,
    ...(edge ? {} : { moduleLoader: platform.moduleLoader }),
    ...(runtime ? { runtime, artifactRoot: async () => directory } : {}),
  });
  trackers.push(tracker);
  const execute = async (source: string, child: (value: unknown) => unknown = (value) => value) => {
    const controller = new AbortController();
    const cleanups: (() => void | Promise<void>)[] = [];
    const namespace = tracker.namespace(controller.signal);
    const bound = namespace.bind({
      source,
      sessionId: 'session',
      signal: controller.signal,
      onDispose: (fn) => cleanups.push(fn),
    });
    try {
      if (!edge)
        return {
          ok: true,
          value: await runInNewContext(`(async () => {${source}\n})()`, { dynamicWorkflow: bound, child }),
        };
      return await createQuickJsIsolate().run({
        source,
        globals: { dynamicWorkflow: bound, child },
        guestSources: { dynamicWorkflow: namespace.guestSource! },
        signal: controller.signal,
        deadlineMs: 5000,
      });
    } finally {
      controller.abort();
      // Reverse registration order, one at a time, as disposal runs in production.
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  };
  return { tracker, execute, directory, runtime };
}

describe('guest dynamic workflows', () => {
  it.each([false, true])('runs the identical then/parallel/branch/foreach program on edge=%s', async (edge) => {
    const { tracker, execute } = await setup(edge);
    const result = await execute(program);
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'success',
        result: [
          { inputData: 4, initial: 4 },
          { inputData: 5, initial: 5 },
        ],
      },
    });
    const root = tracker.snapshot().runs[0]!;
    expect(root.status).toBe('completed');
    expect(root.groups.find((group) => group.label === 'item')?.counts.completed).toBe(2);
    expect(root.groups[0]!.items[0]!.phases.find((phase) => phase.label === 'skipped')?.status).toBe('skipped');
  });

  it('journals guest outputs and replays them after rebuilding the guest definitions', async () => {
    const { execute, runtime } = await setup(true, true);
    const child = vi.fn((value) => value);
    expect(await execute(program, child)).toMatchObject({ ok: true, value: { status: 'success' } });
    const store = runtime!.workflowStore!()!;
    const { recordId, record } = (await listDynamicWorkflowRecords(runtime!, 'session'))[0]!;
    expect(record.status).toBe('completed');
    expect(await store.listDynamicSteps(recordId)).toHaveLength(7);
    const stored = (await store.readDynamicRun(recordId))!;
    await store.updateDynamicRun({ recordId, status: 'interrupted', state: stored.state, revision: stored.revision });
    expect(
      await execute(`await dynamicWorkflow.resume(${JSON.stringify(recordId)});\n${program}`, child),
    ).toMatchObject({ ok: true, value: { status: 'success' } });
    expect(child).toHaveBeenCalledTimes(2);
  });

  it('links only a sole running phase and keeps overlapping children unlinked', async () => {
    for (const parallel of [false, true]) {
      const { tracker, execute } = await setup();
      let serial = 0;
      const source = `const {z,createStep,createWorkflow} = dynamicWorkflow;
      const step = id => createStep({id, inputSchema:z.any(), outputSchema:z.any(), execute: async () => await child(null)});
      const root = createWorkflow({id:'root',inputSchema:z.any(),outputSchema:z.any()});
      ${parallel ? "root.parallel([step('a'), step('b')]);" : "root.then(step('a'));"}
      return await (await root.commit().createRun()).start({inputData:null});`;
      expect(
        await execute(source, () => {
          const runId = `child-${++serial}`;
          tracker.inlineRun({ sessionId: 'session', runId, status: 'running' });
          tracker.inlineRun({ sessionId: 'session', runId, status: 'completed' });
          return null;
        }),
      ).toMatchObject({ ok: true, value: { status: 'success' } });
      const snapshot = tracker.snapshot();
      const agents = snapshot.runs[0]!.groups[0]!.items[0]!.phases.flatMap((phase) => phase.agents);
      if (parallel) {
        expect(agents).toEqual([]);
        expect(snapshot.unlinkedAgents).toHaveLength(2);
      } else {
        expect(agents).toEqual([{ runId: 'child-1', status: 'completed' }]);
        expect(snapshot.unlinkedAgents).toBeUndefined();
      }
    }
  });

  it('refuses unsupported APIs and malformed lifecycle events without leaving a run active', async () => {
    const { execute, tracker } = await setup();
    for (const expression of [
      'createWorkflow({id: "w", inputSchema:z.any(), outputSchema:z.any(), retries:2})',
      'createWorkflow({id: "w", inputSchema:z.any(), outputSchema:z.any()}).stream()',
    ]) {
      expect(await execute(`const {z, createWorkflow} = dynamicWorkflow; ${expression}`)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining('not supported') },
      });
    }
    const namespace = tracker.namespace(new AbortController().signal);
    const members = namespace.bind({
      sessionId: 'session',
      signal: new AbortController().signal,
      onDispose() {},
    }) as Record<string, (v: unknown) => Promise<unknown>>;
    await expect(members.finish!({ runId: 'missing', result: { status: 'success' } })).rejects.toThrow('Unknown');
    await expect(members.step!({ runId: 'missing', stepId: 'unknown' })).rejects.toThrow('Unknown');
  });
});
