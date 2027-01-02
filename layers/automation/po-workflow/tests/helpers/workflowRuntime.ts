import { createPoDb } from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';

import type { WorkflowRunRecord } from '../../src/schemas/workflowEngine';
import { workflowRunLauncher, workflowRunOwner } from '../../src/services/piToolBridge';
import { createWorkflowHost } from '../../src/services/workflowHost';
import type { WorkflowHost } from '../../src/services/workflowHost/type';
import type { WorkflowRegistryService } from '../../src/services/WorkflowRegistryService';
import { createWorkflowRuntime } from '../../src/services/workflowRuntime';
import type { WorkflowRuntimeContext } from '../../src/services/workflowRuntime/type';
import type { WorkflowJsonObject, WorkflowStorePort } from '../../src/services/workflowStore/type';
import { openWorkflowStore } from './workflowDatabase';

/** How each test store closes its database, kept off the port so production code never sees it. */
const closers = new WeakMap<WorkflowStorePort, () => Promise<void>>();

/** A store, in memory unless given a file, whose async methods wait for the migrations, so callers can stay synchronous. */
export function createTestWorkflowStore(file = ':memory:'): WorkflowStorePort {
  const db = openNodeSqliteDatabase(file).then((database) => createPoDb({ database }));
  const opened = db.then((value) => openWorkflowStore({ db: value }));
  const store = new Proxy({} as WorkflowStorePort, {
    get: (_target, member) => {
      if (typeof member !== 'string' || member === 'then') return undefined;
      return async (...args: unknown[]) => {
        const service = (await opened) as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
        return await service[member](...args);
      };
    },
  });
  closers.set(store, async () => (await db).close());
  return store;
}

/** Closes a store from createTestWorkflowStore; other stores are left alone. */
export async function closeTestWorkflowStore(store: WorkflowStorePort): Promise<void> {
  await closers.get(store)?.();
}

/** Test hosts admit their own directories and environment, never the worker process defaults. */
export function createTestWorkflowRuntime(input: {
  cwd: string;
  homeDirectory: string;
  temporaryDirectory: string;
  baseEnvironment: Readonly<Record<string, string | undefined>>;
  workflowHost?: WorkflowHost;
  workflowStore?: WorkflowStorePort;
}): WorkflowRuntimeContext & { readonly shell: NonNullable<WorkflowRuntimeContext['shell']> } {
  const platform = createNodePlatform({
    homeDirectory: input.homeDirectory,
    temporaryDirectory: input.temporaryDirectory,
    // Keep policy tests independent of macOS native ancestor-watcher close latency.
    watch: { mode: 'polling', pollIntervalMs: 20 },
  });
  const execution = platform.env(input.cwd);
  const store = input.workflowStore ?? createTestWorkflowStore();
  const runtime = createWorkflowRuntime({
    ...input,
    fs: execution,
    shell: execution,
    path: platform.path,
    workflowStore: () => store,
    workflowHost:
      input.workflowHost ??
      createWorkflowHost({
        cwd: input.cwd,
        environment: input.baseEnvironment,
        homeDirectory: input.homeDirectory,
        temporaryDirectory: input.temporaryDirectory,
        fs: execution,
        path: platform.path,
        // Disposable process leases. Let the manager terminate its own child via its fallback.
        registries: {
          claimPort: async ({ resourceKey, port }) => ({
            leaseId: resourceKey,
            generation: 1,
            port,
            expiresAt: Infinity,
          }),
          releasePort: async () => true,
          registerProcess: async ({ resourceKey, pid, commandSummary }) => ({
            leaseId: resourceKey,
            generation: 1,
            resourceKey,
            pid,
            processStartId: String(pid),
            pgid: pid,
            isGroupLeader: true,
            commandSummary: commandSummary ?? '',
          }),
          listProcesses: async () => [],
          processStatus: async () => false,
          releaseProcess: async () => true,
          signalProcess: async () => false,
        },
        hostRuntime: platform.hostRuntime,
        hostProcess: platform.hostProcess,
        hostNetwork: platform.hostNetwork,
        hostTerminal: platform.hostTerminal,
        moduleLoader: platform.moduleLoader,
      }),
  });
  return Object.freeze({ ...runtime, shell: execution });
}

type RunState = { record: Record<string, unknown> } & Record<string, unknown>;

/**
 * Change a run's stored state through the registry's own fenced write, for fixtures that need a
 * state no public operation produces (a crashed owner's leftovers, a hand-repaired record).
 */
export async function patchRunState(
  registry: WorkflowRegistryService,
  runId: string,
  change: (state: RunState) => void,
): Promise<void> {
  const writer = registry as unknown as {
    mutate(runId: string, apply: (state: RunState) => { state: RunState; result: undefined }): Promise<void>;
  };
  await writer.mutate(runId, (state) => {
    const next = structuredClone(state);
    change(next);
    return { state: next, result: undefined };
  });
}

export function patchRunRecord(
  registry: WorkflowRegistryService,
  runId: string,
  values: Record<string, unknown>,
): Promise<void> {
  return patchRunState(registry, runId, (state) => {
    state.record = { ...state.record, ...values };
  });
}

/**
 * Store a run record as the registry would: admitted as running on first sight, then changed to
 * the given record (any stage) through the registry's fenced write.
 */
export async function seedRunRecord(registry: WorkflowRegistryService, record: WorkflowRunRecord): Promise<void> {
  const runId = record.runId;
  if (!runId) throw new Error('A seeded run record needs a runId.');
  if (!(await registry.readRunEvidence(runId))) {
    const internals = registry as unknown as { authorityId: string; store: WorkflowStorePort };
    await internals.store.admitRun({
      authorityId: internals.authorityId,
      workspaceId: record.workspace,
      runKey: record.runKey,
      runId,
      launcherSessionId: 'test-seed',
      attemptId: runId,
      requestHash: runId,
      ownerSessionId: workflowRunOwner(record) ?? '',
      runLauncherSessionId: workflowRunLauncher(record),
      configuration: {},
      context: {},
      state: { record: { ...record, stage: 'running' } } as unknown as WorkflowJsonObject,
    });
  }
  await patchRunRecord(registry, runId, { ...record });
}
