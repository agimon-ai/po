import { createPoConfigService, PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import {
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundWorkProvider,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import {
  PO_CHILD_SESSION_CONTRACT,
  type PoChildSessionEvent,
  type PoChildSessionHandle,
  type PoChildSessionRequest,
  type PoChildSessionService,
  type PoFinishedChildRun,
  type PoStoredChildRun,
} from '@agimon-ai/po-core/childSession';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  PO_DELEGATION_CONTRACT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  type DelegationResult,
} from '@agimon-ai/po-session/delegation';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as teamServerPlugin } from '../../../generated/server';
import * as runtimeModule from '../../../src/services/teamRuntime';
import type { TeamExtensionRuntime } from '../../../src/services/teamRuntime';
import { TEST_SESSION_SCOPE } from '../../support/sessionScope';
import { testPath } from '../../support/testPath';

const scopes: PoServerScope[] = [];

afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => scope.dispose()));
});

interface FakeChildRecord {
  request: PoChildSessionRequest;
  settled: boolean;
  reported: boolean;
  state: 'running' | 'completed' | 'failed' | 'stopped';
  summary?: string;
  startedAt: number;
  endedAt?: number;
  stoppedReasons: string[];
  disposedCount: number;
  listeners: Set<(event: PoChildSessionEvent) => void>;
}

function createFakeChildSessionService() {
  const records = new Map<string, FakeChildRecord>();
  const startCalls: string[] = [];
  const restoreCalls: string[] = [];
  const markReportedCalls: string[] = [];
  const abandonCalls: string[] = [];

  const toEvent = (record: FakeChildRecord): PoChildSessionEvent => ({
    runId: record.request.runId,
    state: record.state,
    timestamp: record.endedAt ?? record.startedAt,
    ...(record.summary !== undefined ? { message: record.summary } : {}),
  });

  const makeHandle = (record: FakeChildRecord): PoChildSessionHandle => ({
    runId: record.request.runId,
    state: () => record.state,
    subscribe(listener) {
      record.listeners.add(listener);
      // Replay current state on subscribe, matching native handles.
      listener(toEvent(record));
      return () => {
        record.listeners.delete(listener);
      };
    },
    steer: async () => undefined,
    stop: async (reason) => {
      record.stoppedReasons.push(reason ?? 'stopped');
      record.state = 'stopped';
      record.settled = true;
      record.endedAt = Date.now();
      record.summary = reason ?? 'stopped';
      const event = toEvent(record);
      for (const listener of record.listeners) listener(event);
    },
    dispose: async () => {
      record.disposedCount += 1;
      record.listeners.clear();
    },
  });

  const service: PoChildSessionService = {
    start: async (request) => {
      startCalls.push(request.runId);
      const record: FakeChildRecord = {
        request,
        settled: false,
        reported: false,
        state: 'running',
        startedAt: Date.now(),
        stoppedReasons: [],
        disposedCount: 0,
        listeners: new Set(),
      };
      records.set(request.runId, record);
      return makeHandle(record);
    },
    restore: async (runId) => {
      restoreCalls.push(runId);
      const record = records.get(runId);
      if (!record) throw new Error(`Unknown child run ${runId}`);
      return makeHandle(record);
    },
    stored: async (): Promise<readonly PoStoredChildRun[]> =>
      [...records.values()]
        .filter((record) => !record.reported)
        .map((record) => ({ request: record.request, settled: record.settled })),
    finished: async (): Promise<readonly PoFinishedChildRun[]> =>
      [...records.values()]
        .filter((record) => record.reported && record.settled)
        .map((record) => ({
          request: record.request,
          state: record.state === 'running' ? 'completed' : record.state,
          startedAt: record.startedAt,
          endedAt: record.endedAt ?? record.startedAt,
          ...(record.summary !== undefined ? { summary: record.summary } : {}),
        })),
    markReported: async (runId) => {
      markReportedCalls.push(runId);
      const record = records.get(runId);
      if (record) record.reported = true;
    },
    abandon: async (runId) => {
      abandonCalls.push(runId);
      const record = records.get(runId);
      if (record) {
        record.state = 'stopped';
        record.settled = true;
        record.reported = true;
        record.endedAt = Date.now();
      }
    },
    get: (runId) => {
      const record = records.get(runId);
      return record ? makeHandle(record) : undefined;
    },
    close: async () => undefined,
  };

  const complete = (runId: string, summary = 'done', state: 'completed' | 'failed' | 'stopped' = 'completed') => {
    const record = records.get(runId);
    if (!record) throw new Error(`Unknown child run ${runId}`);
    record.state = state;
    record.settled = true;
    record.summary = summary;
    record.endedAt = Date.now();
    const event = toEvent(record);
    for (const listener of record.listeners) listener(event);
  };

  return { service, records, startCalls, restoreCalls, markReportedCalls, abandonCalls, complete };
}

function createFakeBackgroundWork(id: string) {
  const providers = new Map<string, BackgroundWorkProvider>();
  const service: PoBackgroundWorkService = {
    generation: id,
    register(provider) {
      providers.set(provider.provider, provider);
      return {
        provider: provider.provider,
        generation: `${id}:${provider.provider}`,
        update: vi.fn(),
        dispose: () => {
          if (providers.get(provider.provider) === provider) providers.delete(provider.provider);
        },
      };
    },
    snapshot: () => ({
      items: [...providers.values()].flatMap((p) =>
        p.listActiveWork().map((item) => ({ ...item, provider: p.provider })),
      ),
      errors: [],
    }),
  };
  return { service, providers };
}

async function openTeamSession(options: {
  childSessions: ReturnType<typeof createFakeChildSessionService>;
  backgroundWork?: ReturnType<typeof createFakeBackgroundWork>;
}) {
  const sessionId = TEST_SESSION_SCOPE.rootSessionId;
  const admittedMessages: Array<{ type: string; text: string; requestId?: string }> = [];
  const admissionListeners = new Set<() => void>();
  const admissionReady = { fired: false };

  const execution = {
    cwd: process.cwd(),
    repoRoot: process.cwd(),
    sessionId,
    environment: {},
    caller: 'main',
    model: { provider: 'openai-codex', id: 'gpt-5.6-luna' },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      appendCustomEntry: vi.fn(),
      registerCheckpointBoundary: vi.fn(() => ({ appendMessage: vi.fn(), dispose: vi.fn() })),
      prompt: vi.fn(),
      admitPrompt: vi.fn(async (text: string, _mode: string, _unused: unknown, requestId?: string) => {
        admittedMessages.push({ type: 'prompt', text, requestId });
      }),
      admitMessage: vi.fn(async (msg: { type: string; text: string }, _mode: string, requestId?: string) => {
        admittedMessages.push({ type: msg.type, text: msg.text, requestId });
      }),
      registerInputAuthority: vi.fn(() => vi.fn()),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
      abort: vi.fn(),
      compact: vi.fn(),
      forkSource: vi.fn(async () => ({ kind: 'fork' as const, entryId: 'parent-entry' })),
      onAdmissionReady(listener: () => void) {
        admissionListeners.add(listener);
        // Simulate an already-running session on hot reload.
        if (admissionReady.fired) listener();
        return () => {
          admissionListeners.delete(listener);
        };
      },
    },
    selection: { preset: 'test', activeLayers: ['team'], domains: [], modes: [] },
    shutdown: vi.fn(),
  } as unknown as PoHeadlessExecutionContext;

  const registration = () => ({ dispose: vi.fn() });
  const serverHost = {
    registerApi: vi.fn(() => ({ mounted: true, ...registration() })),
    registerChannel: vi.fn(() => registration()),
    scope: 'session' as const,
    context: {
      environment: { HOME: process.cwd() },
      homeDirectory: process.cwd(),
      onNotice: vi.fn(),
      directEvents: {
        publish: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        close: vi.fn(),
      },
    },
  };

  const host = {
    get context() {
      return execution;
    },
    forOwner: () => host,
    subscribeSelection: () => () => undefined,
    registerTool: registration,
    registerResource: registration,
    registerActivity: (_activity: PoHeadlessActivity) => registration(),
    registerCommand: registration,
    registerHook: registration,
    registerToolRestriction: registration,
  };

  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  await scope.serve({
    host: serverHost as unknown as PoServerHostService,
    platform: createNodePlatform({ homeDirectory: process.cwd() }),
  });
  await scope.bind(
    PO_CONFIG_CONTRACT,
    createPoConfigService({
      settings: { projectTrust: 'ask' },
      harness: { ...readHarnessState({}, undefined, testPath), root: process.cwd(), layers: [] },
      requiresRelaunch: false,
    }),
  );
  if (options.backgroundWork) {
    await scope.bind(PO_BACKGROUND_WORK_CONTRACT, options.backgroundWork.service);
  }
  await scope.bind(PO_CHILD_SESSION_CONTRACT, options.childSessions.service);
  await scope.bind(PoHeadlessHost, host as unknown as PoHeadlessHostService);

  const runtimes: TeamExtensionRuntime[] = [];
  const runtimeSpy = vi.spyOn(runtimeModule, 'createTeamExtensionRuntime');
  const captureRuntime = () => {
    const value = runtimeSpy.mock.results.at(-1)?.value as TeamExtensionRuntime | undefined;
    if (value) runtimes.push(value);
    return value;
  };

  const failures: string[] = [];
  await scope.install([teamServerPlugin], { onPackageFailed: (f) => failures.push(f.reason) });
  captureRuntime();
  if (failures.length > 0) throw new Error(failures.join('; '));

  const fireAdmissionReady = async () => {
    admissionReady.fired = true;
    for (const listener of admissionListeners) listener();
    await new Promise((resolve) => setImmediate(resolve));
  };

  const reloadTeam = async () => {
    const prevCount = runtimeSpy.mock.results.length;
    const reloadFailures: string[] = [];
    await scope.install([{ ...teamServerPlugin }], {
      onPackageFailed: (f) => reloadFailures.push(f.reason),
    });
    if (reloadFailures.length > 0) throw new Error(reloadFailures.join('; '));
    const latest =
      runtimeSpy.mock.results.length > prevCount
        ? (runtimeSpy.mock.results.at(-1)?.value as TeamExtensionRuntime)
        : undefined;
    if (latest) runtimes.push(latest);
    return latest;
  };

  return {
    scope,
    sessionId,
    admittedMessages,
    runtimes,
    fireAdmissionReady,
    reloadTeam,
    restoreSpy: () => runtimeSpy.mockRestore(),
  };
}

const makeUnrelatedPlugin = (name: string) =>
  defineEffectServerPlugin({
    name,
    session: {
      roots: [],
      contributions: {},
    },
    provides: {
      session: [],
    },
  });

describe('po-team live work survival across plugin graph reload', () => {
  it('keeps an active child run alive and delivers its outcome once across unrelated plugin reload', async () => {
    const childSessions = createFakeChildSessionService();
    const bg = createFakeBackgroundWork('bg-v1');
    const session = await openTeamSession({ childSessions, backgroundWork: bg });
    try {
      await session.fireAdmissionReady();
      const runtime = session.runtimes[0]!;
      const runId = 'run-unrelated-1';

      await runtime.nativeRuns.start(
        session.sessionId,
        {
          runId,
          parentSessionId: session.sessionId,
          agent: 'worker',
          task: 'survive unrelated reload',
          cwd: process.cwd(),
          scope: TEST_SESSION_SCOPE,
          source: { kind: 'fresh' },
          environment: {},
        },
        { identity: 'worker', inline: false },
      );

      await session.scope.install([makeUnrelatedPlugin('unrelated-plugin')]);
      expect(bg.service.snapshot().items.some((item) => item.id === runId)).toBe(true);

      // Reload unrelated plugin in the same scope (fresh object reference forces replacement).
      await session.scope.install([makeUnrelatedPlugin('unrelated-plugin')]);

      const record = childSessions.records.get(runId)!;
      expect(record.stoppedReasons).toEqual([]);
      expect(record.disposedCount).toBe(0);
      expect(childSessions.startCalls).toEqual([runId]);
      expect(session.runtimes).toHaveLength(1);

      // Complete after unrelated reload: delivered once, marked reported once.
      childSessions.complete(runId, 'unrelated reload ok');
      await vi.waitFor(() => expect(childSessions.markReportedCalls).toEqual([runId]));
      expect(session.admittedMessages).toHaveLength(1);
      expect(session.admittedMessages[0]!.requestId).toBe(`subagent-report:${runId}`);
    } finally {
      session.restoreSpy();
    }
  });

  it('re-attaches a live ordinary child run on own replacement with no stop, duplicate start, or dropped outcome', async () => {
    const childSessions = createFakeChildSessionService();
    const session = await openTeamSession({ childSessions });
    try {
      await session.fireAdmissionReady();
      const runtime1 = session.runtimes[0]!;
      const runId = 'run-own-replace-1';

      await runtime1.nativeRuns.start(
        session.sessionId,
        {
          runId,
          parentSessionId: session.sessionId,
          agent: 'worker',
          task: 'survive team replacement',
          cwd: process.cwd(),
          scope: TEST_SESSION_SCOPE,
          source: { kind: 'fresh' },
          environment: {},
        },
        { identity: 'worker', inline: false },
      );

      // Replace po-team itself while the child is running.
      const runtime2 = await session.reloadTeam();
      expect(runtime2).toBeDefined();
      expect(runtime2 === runtime1).toBe(false);

      const record = childSessions.records.get(runId)!;
      // Gen 1 must dispose its handle without stopping the durable child.
      expect(record.stoppedReasons).toEqual([]);
      expect(record.disposedCount).toBe(1);
      expect(childSessions.startCalls).toEqual([runId]);

      // Gen 2 must restore the live child after activation.
      await vi.waitFor(() => expect(childSessions.restoreCalls).toEqual([runId]));

      // Complete after replacement: delivered exactly once by gen 2, marked reported once.
      childSessions.complete(runId, 'survived team replacement');
      await vi.waitFor(() => expect(childSessions.markReportedCalls).toEqual([runId]));
      expect(session.admittedMessages).toHaveLength(1);
      expect(session.admittedMessages[0]!.requestId).toBe(`subagent-report:${runId}`);
      expect(session.admittedMessages[0]!.text).toContain('survived team replacement');

      // A further replacement does NOT re-deliver the already-reported run.
      await session.reloadTeam();
      await Promise.resolve();
      expect(session.admittedMessages).toHaveLength(1);
      expect(childSessions.markReportedCalls).toEqual([runId]);
      expect(childSessions.startCalls).toEqual([runId]);
    } finally {
      session.restoreSpy();
    }
  });

  it('delivers an unreported child outcome once when it settles during own replacement', async () => {
    const childSessions = createFakeChildSessionService();
    const session = await openTeamSession({ childSessions });
    try {
      await session.fireAdmissionReady();
      const runtime1 = session.runtimes[0]!;
      const runId = 'run-swap-settled-1';

      await runtime1.nativeRuns.start(
        session.sessionId,
        {
          runId,
          parentSessionId: session.sessionId,
          agent: 'worker',
          task: 'settle during swap',
          cwd: process.cwd(),
          scope: TEST_SESSION_SCOPE,
          source: { kind: 'fresh' },
          environment: {},
        },
        { identity: 'worker', inline: false },
      );

      // Simulate completion whose markReported has not happened yet when gen 1 closes.
      const record = childSessions.records.get(runId)!;
      record.listeners.clear();
      record.state = 'completed';
      record.settled = true;
      record.summary = 'finished during swap';
      record.endedAt = Date.now();

      await session.reloadTeam();
      await vi.waitFor(() => expect(childSessions.markReportedCalls).toEqual([runId]));
      expect(session.admittedMessages).toHaveLength(1);
      expect(session.admittedMessages[0]!.text).toContain('finished during swap');
      expect(record.stoppedReasons).toEqual([]);
      expect(childSessions.startCalls).toEqual([runId]);
    } finally {
      session.restoreSpy();
    }
  });

  it('stops an awaited inline child on own replacement and abandons it on restore without replaying', async () => {
    const childSessions = createFakeChildSessionService();
    const session = await openTeamSession({ childSessions });
    try {
      await session.fireAdmissionReady();
      const runtime1 = session.runtimes[0]!;
      const runId = 'run-awaited-1';

      await runtime1.nativeRuns.start(
        session.sessionId,
        {
          runId,
          parentSessionId: session.sessionId,
          agent: 'worker',
          task: 'awaited inline work',
          cwd: process.cwd(),
          scope: TEST_SESSION_SCOPE,
          source: { kind: 'fresh' },
          environment: {},
        },
        { identity: 'worker', inline: true, awaited: true },
      );

      await session.reloadTeam();

      const record = childSessions.records.get(runId)!;
      expect(record.stoppedReasons).toHaveLength(1);
      // Gen 1's pluginScope is already closed during finalizer teardown, so gen 2 marks the
      // stopped awaited run reported via abandon() during restore without re-attaching or replaying it.
      await vi.waitFor(() => expect(childSessions.abandonCalls).toEqual([runId]));
      expect(childSessions.restoreCalls).toEqual([]);
      expect(session.admittedMessages).toHaveLength(0);
    } finally {
      session.restoreSpy();
    }
  });

  it('preserves a live teamTask delegation across own replacement with no false failure or duplicate outcome', async () => {
    const childSessions = createFakeChildSessionService();
    const session = await openTeamSession({ childSessions });
    try {
      await session.fireAdmissionReady();
      const delegation = session.scope.resolve(PO_DELEGATION_CONTRACT);
      expect(delegation).toBeDefined();

      const finished: DelegationResult[] = [];
      const started: string[] = [];
      session.scope.on(PO_DELEGATION_FINISHED_EVENT, (result) => finished.push(result));
      session.scope.on(PO_DELEGATION_STARTED_EVENT, (event) => started.push(event.runId));

      const runtime1 = session.runtimes[0]!;
      const runId = 'run-task-delegation-1';
      vi.spyOn(runtime1.spawnPlanner, 'spawn').mockImplementationOnce(async (req) => {
        await runtime1.nativeRuns.start(
          session.sessionId,
          {
            runId,
            parentSessionId: session.sessionId,
            agent: 'worker',
            task: 'team task work',
            cwd: process.cwd(),
            scope: TEST_SESSION_SCOPE,
            source: { kind: 'fresh' },
            environment: {},
            meta: {
              identity: 'worker',
              inline: false,
              delivery: 'silent',
              ...(req.single?.teamTask
                ? {
                    teamTask: {
                      id: req.single.teamTask.id,
                      subject: req.single.teamTask.subject,
                      ...(req.single.teamTask.requestId ? { requestId: req.single.teamTask.requestId } : {}),
                    },
                  }
                : {}),
            },
          },
          {
            identity: 'worker',
            inline: false,
            delivery: 'silent',
            teamTask: req.single?.teamTask,
          },
        );
        return {
          outcomes: [
            { agent: 'worker', task: 'team task work', childIndex: 0, runId, identity: 'worker', inline: false },
          ],
        };
      });

      const requestPromise = delegation!
        .request({
          requestId: 'req-task-1',
          taskId: 't1',
          agent: 'worker',
          prompt: 'team task work',
          cwd: process.cwd(),
          runMode: 'detached',
          teamTask: { id: 't1', subject: 'Team task' },
        })
        .catch(() => undefined);

      await vi.waitFor(() => expect(started).toEqual([runId]));

      // Replace po-team while the detached teamTask delegation is in flight.
      await session.reloadTeam();
      await requestPromise;

      const record = childSessions.records.get(runId)!;
      expect(record.stoppedReasons).toEqual([]);
      // Gen 1 must NOT emit a false failure when retired during reload.
      expect(finished).toEqual([]);
      await vi.waitFor(() => expect(childSessions.restoreCalls).toEqual([runId]));

      // Complete the child run after replacement: gen 2 emits PO_DELEGATION_FINISHED_EVENT exactly once.
      childSessions.complete(runId, 'task completed after reload');
      await vi.waitFor(() => expect(finished).toHaveLength(1));
      expect(finished[0]).toMatchObject({
        requestId: 'req-task-1',
        runId,
        status: 'completed',
        output: 'task completed after reload',
      });
      // Task owns markReported for original teamTask legs.
      expect(childSessions.markReportedCalls).toEqual([]);
      expect(session.admittedMessages).toHaveLength(0);
    } finally {
      session.restoreSpy();
    }
  }, 15_000);

  it('emits a teamTask outcome once when it settles during the own replacement window', async () => {
    const childSessions = createFakeChildSessionService();
    const session = await openTeamSession({ childSessions });
    try {
      await session.fireAdmissionReady();
      const delegation = session.scope.resolve(PO_DELEGATION_CONTRACT);
      expect(delegation).toBeDefined();

      const finished: DelegationResult[] = [];
      const started: string[] = [];
      session.scope.on(PO_DELEGATION_FINISHED_EVENT, (result) => finished.push(result));
      session.scope.on(PO_DELEGATION_STARTED_EVENT, (event) => started.push(event.runId));

      const runtime1 = session.runtimes[0]!;
      const runId = 'run-task-delegation-swap-1';
      vi.spyOn(runtime1.spawnPlanner, 'spawn').mockImplementationOnce(async (req) => {
        await runtime1.nativeRuns.start(
          session.sessionId,
          {
            runId,
            parentSessionId: session.sessionId,
            agent: 'worker',
            task: 'team task settle during swap',
            cwd: process.cwd(),
            scope: TEST_SESSION_SCOPE,
            source: { kind: 'fresh' },
            environment: {},
            meta: {
              identity: 'worker',
              inline: false,
              delivery: 'silent',
              ...(req.single?.teamTask
                ? {
                    teamTask: {
                      id: req.single.teamTask.id,
                      subject: req.single.teamTask.subject,
                      ...(req.single.teamTask.requestId ? { requestId: req.single.teamTask.requestId } : {}),
                    },
                  }
                : {}),
            },
          },
          {
            identity: 'worker',
            inline: false,
            delivery: 'silent',
            teamTask: req.single?.teamTask,
          },
        );
        return {
          outcomes: [
            {
              agent: 'worker',
              task: 'team task settle during swap',
              childIndex: 0,
              runId,
              identity: 'worker',
              inline: false,
            },
          ],
        };
      });

      const requestPromise = delegation!
        .request({
          requestId: 'req-task-swap-1',
          taskId: 't2',
          agent: 'worker',
          prompt: 'team task settle during swap',
          cwd: process.cwd(),
          runMode: 'detached',
          teamTask: { id: 't2', subject: 'Team task swap' },
        })
        .catch(() => undefined);

      await vi.waitFor(() => expect(started).toEqual([runId]));

      // Simulate completion before gen 2 mounts (still unreported by po-task).
      const record = childSessions.records.get(runId)!;
      record.listeners.clear();
      record.state = 'completed';
      record.settled = true;
      record.summary = 'task settled during swap';
      record.endedAt = Date.now();

      await session.reloadTeam();
      await requestPromise;

      await vi.waitFor(() => expect(finished).toHaveLength(1));
      expect(finished[0]).toMatchObject({
        requestId: 'req-task-swap-1',
        runId,
        status: 'completed',
        output: 'task settled during swap',
      });
      expect(childSessions.restoreCalls).toEqual([runId]);
      expect(childSessions.markReportedCalls).toEqual([]);
      expect(session.admittedMessages).toHaveLength(0);
    } finally {
      session.restoreSpy();
    }
  }, 15_000);
});
