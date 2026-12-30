import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createPoReadinessCoordinator, PO_READINESS_CONTRACT } from '@agimon-ai/po-config/readiness';
import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import {
  createPoContextContributionsService,
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
} from '@agimon-ai/po-core/contextContributions';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { type PoServerHostService, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_DELEGATION_CONTRACT, PO_DELEGATION_FINISHED_EVENT } from '@agimon-ai/po-session/delegation';
import { Logger, References, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { DelegationManager } from '../src/services/delegation';
import { TaskStore } from '../src/services/taskStore';
import { TASK_EVENT } from '../src/types/telemetry';
import { testPath } from './testPath';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});
async function fixture(sessionId: string = crypto.randomUUID()) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'native-task-'));
  // A tree of one, as hub-less hosts open the session scope.
  const scope = await PoServerScope.open('session');
  const context = scope;
  const notifications = vi.fn();
  const readiness = createPoReadinessCoordinator({ notify: notifications });
  const contributions = createPoContextContributionsService(sessionId);
  const providers = new Set<BackgroundWorkProvider>();
  const update = vi.fn();
  const register = vi.fn((provider: BackgroundWorkProvider) => {
    providers.add(provider);
    return {
      provider: provider.provider,
      generation: crypto.randomUUID(),
      update,
      dispose: () => providers.delete(provider),
    };
  });
  await context.bind(PO_READINESS_CONTRACT, readiness);
  await context.bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, contributions);
  await context.bind(PO_BACKGROUND_WORK_CONTRACT, {
    generation: sessionId,
    register,
    snapshot: () => ({ items: [], errors: [] }),
  });
  const request = vi.fn(async (_request: unknown) => undefined);
  await context.bind(PO_DELEGATION_CONTRACT, { sessionId, generation: sessionId, request, cancel: vi.fn() });
  const execution = {
    sessionId,
    caller: 'main' as const,
    cwd: directory,
    repoRoot: directory,
    environment: { PO_TASK_STORE: path.join(directory, 'tasks.json') },
    client: { notify: vi.fn(async () => undefined), setStatus: vi.fn() },
    session: {
      appendCustomEntryOnce: vi.fn(async () => 'entry'),
      appendCustomEntry: vi.fn(async () => undefined),
      admitPrompt: vi.fn(async () => undefined),
    },
  };
  const tools: PoHeadlessTool[] = [];
  const activities: PoHeadlessActivity[] = [];
  const registration = () => ({ dispose: vi.fn() });
  const publish = vi.fn();
  const logs = vi.fn();
  const registerResource = vi.fn(registration);
  const host = {
    context: execution,
    registerTool: (tool: PoHeadlessTool) => {
      tools.push(tool);
      return registration();
    },
    registerCommand: registration,
    registerResource,
    registerHook: registration,
    registerActivity: (activity: PoHeadlessActivity) => {
      activities.push(activity);
      return registration();
    },
    forOwner: () => host,
  } as unknown as PoHeadlessHostService;
  await context.bind(PoHeadlessHost, host);
  const nodePlatform = createNodePlatform();
  type ReadTextFileResult = ReturnType<ReturnType<typeof nodePlatform.env>['readTextFile']>;
  let onReadTextFile: ((original: () => ReadTextFileResult) => ReadTextFileResult) | undefined;
  await context.serve({
    platform: {
      ...nodePlatform,
      env: (root) => {
        const base = nodePlatform.env(root);
        const originalRead = base.readTextFile.bind(base);
        vi.spyOn(base, 'readTextFile').mockImplementation((target, options) => {
          const original = () => originalRead(target, options);
          if (!onReadTextFile) return original();
          const hook = onReadTextFile;
          onReadTextFile = undefined;
          return hook(original);
        });
        return base;
      },
      telemetry: {
        tracer: Tracer.nativeTracer,
        logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
        endpointSource: 'none',
        flush: async () => undefined,
      },
    },
    host: {
      scope: 'session',
      context: { environment: execution.environment, directEvents: { publish } },
      registerChannel: registration,
      registerApi: registration,
    } as unknown as PoServerHostService,
  });
  await context.install([serverPlugin]);
  const dispose = async () => {
    await context.uninstall([serverPlugin.name]);
  };
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    await dispose?.();
    await scope.dispose();
    await readiness.dispose();
    await rm(directory, { recursive: true, force: true });
  };
  cleanup.push(stop);
  return {
    context,
    readiness,
    notifications,
    contributions,
    registerResource,
    providers,
    update,
    register,
    request,
    execution,
    tools,
    activities,
    publish,
    logs,
    stop,
    setNextReadHook: (hook: typeof onReadTextFile) => {
      onReadTextFile = hook;
    },
  };
}
async function start(f: Awaited<ReturnType<typeof fixture>>) {
  return f.activities.find(({ name }) => name === '@agimon-ai/po-task')!.start(f.execution as never);
}
async function upsert(f: Awaited<ReturnType<typeof fixture>>, subject = 'Inspect native ownership') {
  return f.tools[0]!.execute(
    'task-call',
    { action: 'upsert', tasks: [{ subject }] },
    new AbortController().signal,
    undefined,
    f.execution as never,
  );
}

describe('generated native Task lifecycle ownership', () => {
  it('mounts one store/manager and publishes the authoritative commit/context without Pi activation', async () => {
    const store = vi.spyOn(TaskStore.prototype, 'configureSession');
    const watch = vi.spyOn(TaskStore.prototype, 'onExternalChange');
    const f = await fixture();
    const release = await start(f);
    expect(f.tools.map((tool) => tool.name)).toEqual(['task']);
    expect(f.activities.map(({ name }) => name)).toEqual(['@agimon-ai/po-task', 'api:task']);
    expect(store).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenCalledOnce();
    expect(f.readiness.read('@agimon-ai/po-task')?.state).toBe('ready');
    f.publish.mockClear();
    await upsert(f);
    expect(f.publish).toHaveBeenCalledOnce();
    expect(f.contributions.snapshot().entries[0]?.text).toContain('Inspect native ownership');
    const live = await f.contributions.unstablePromptSnapshot();
    expect(live).toHaveLength(1);
    expect(f.registerResource).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'po/task-board' }));
    expect(live[0].text).toContain('Inspect native ownership');
    expect(f.update).toHaveBeenCalled();
    await release?.();
    f.publish.mockClear();
    await upsert(f, 'Inactive commit');
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.contributions.snapshot().entries[0]?.text).toBe('(no active tasks)');
    expect(await f.contributions.unstablePromptSnapshot()).toEqual([]);
    const releaseAgain = await start(f);
    expect(watch).toHaveBeenCalledTimes(2);
    expect(f.providers.size).toBe(1);
    await releaseAgain?.();
    expect(f.providers.size).toBe(0);
    await f.stop();
    expect(f.contributions.snapshot().entries).toEqual([]);
    expect(await f.contributions.unstablePromptSnapshot()).toEqual([]);
  });

  it.each(['read', 'reconcile'])('degrades %s failures without failing session start closed', async (stage) => {
    if (stage === 'read')
      vi.spyOn(TaskStore.prototype, 'readAsync').mockRejectedValueOnce(new Error('read unavailable'));
    else vi.spyOn(DelegationManager.prototype, 'reconcile').mockRejectedValueOnce(new Error('reconcile unavailable'));
    const f = await fixture();
    await expect(start(f)).resolves.toEqual(expect.any(Function));
    expect(f.readiness.read('@agimon-ai/po-task')?.state).toBe('degraded');
    expect(f.notifications).toHaveBeenCalledOnce();
    expect(f.providers.size).toBe(1);
  });

  it.each(['malformed', 'directory'])(
    'degrades actual %s store reads and retries without replacing data',
    async (kind) => {
      const read = vi.spyOn(TaskStore.prototype, 'readAsync');
      const watch = vi.spyOn(TaskStore.prototype, 'onExternalChange');
      const reconcile = vi.spyOn(DelegationManager.prototype, 'reconcile');
      const f = await fixture();
      const storePath = f.execution.environment.PO_TASK_STORE;
      const broken = '{"tasks":[{"id":1,"subject":"Keep persisted task"}]';
      if (kind === 'malformed') await writeFile(storePath, broken);
      else await mkdir(storePath);
      const release = await start(f);
      expect(f.readiness.read('@agimon-ai/po-task')?.state).toBe('degraded');
      expect(f.notifications).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
      expect(watch).toHaveBeenCalledOnce();
      expect(reconcile).toHaveBeenCalledOnce();
      expect(f.register).toHaveBeenCalledOnce();
      expect(f.providers.size).toBe(1);
      expect(f.contributions.snapshot().entries[0]?.text).toBe('(no active tasks)');
      if (kind === 'malformed') expect(await readFile(storePath, 'utf8')).toBe(broken);
      else expect((await stat(storePath)).isDirectory()).toBe(true);
      await release?.();
      await rm(storePath, { recursive: true });
      const valid = JSON.stringify({
        version: 1,
        rev: 7,
        nextId: 2,
        tasks: [{ id: 1, subject: 'Keep persisted task', status: 'pending' }],
      });
      await writeFile(storePath, valid);
      const releaseAgain = await start(f);
      expect(f.readiness.read('@agimon-ai/po-task')?.state).toBe('ready');
      expect(f.notifications).toHaveBeenCalledOnce();
      expect(f.contributions.snapshot().entries[0]?.text).toContain('Keep persisted task');
      expect(await readFile(storePath, 'utf8')).toBe(valid);
      expect(read).toHaveBeenCalledTimes(2);
      expect(watch).toHaveBeenCalledTimes(2);
      expect(f.register).toHaveBeenCalledTimes(2);
      expect(f.providers.size).toBe(1);
      await releaseAgain?.();
      expect(f.providers.size).toBe(0);
    },
  );

  it.each([false, true])(
    'isolates concurrent tool failures during startup and overlapping retry (%s)',
    async (retry) => {
      const f = await fixture();
      const other = await fixture();
      await start(other);
      if (retry) {
        await writeFile(f.execution.environment.PO_TASK_STORE, '{broken');
        await start(f);
        expect(f.notifications).toHaveBeenCalledOnce();
      }
      const valid = JSON.stringify({ version: 1, rev: 0, nextId: 1, tasks: [] });
      await writeFile(f.execution.environment.PO_TASK_STORE, valid);
      let release!: () => void;
      let entered!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.setNextReadHook(async (originalRead) => {
        const result = await originalRead();
        entered();
        await gate;
        return result;
      });
      const pending = start(f);
      await reading;
      const overlapping = retry ? start(f) : undefined;
      f.logs.mockClear();
      other.logs.mockClear();
      try {
        await writeFile(f.execution.environment.PO_TASK_STORE, '{tool-only failure');
        await f.tools[0]!.execute(
          'query-call',
          { action: 'list' },
          new AbortController().signal,
          undefined,
          f.execution as never,
        );
        await vi.waitFor(() =>
          expect(f.logs).toHaveBeenCalledWith(
            [TASK_EVENT.storeReadFailed],
            expect.objectContaining({
              'error.type': 'SyntaxError',
              'store.path': f.execution.environment.PO_TASK_STORE,
            }),
          ),
        );
        expect(other.logs).not.toHaveBeenCalledWith([TASK_EVENT.storeReadFailed], expect.anything());
      } finally {
        await writeFile(f.execution.environment.PO_TASK_STORE, valid);
        release();
      }
      await pending;
      if (overlapping) await overlapping;
      expect(f.readiness.read('@agimon-ai/po-task')?.state).toBe('ready');
      expect(f.notifications).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(other.readiness.read('@agimon-ai/po-task')?.state).toBe('ready');
      expect(other.notifications).not.toHaveBeenCalled();
      expect(await readFile(f.execution.environment.PO_TASK_STORE, 'utf8')).toBe(valid);
    },
  );

  it('tracks delegation only in its owning session and wakes once on completion', async () => {
    const f = await fixture('first-session');
    const other = await fixture('second-session');
    const release = await start(f);
    await start(other);
    await upsert(f);
    const result = await f.tools[0]!.execute(
      'assign-call',
      { action: 'assign', assignments: [{ id: 1, agent: 'explorer', model: 'external/noncurrent' }] },
      new AbortController().signal,
      undefined,
      f.execution as never,
    );
    expect(result.isError).not.toBe(true);
    expect(f.request).toHaveBeenCalledOnce();
    const request = f.request.mock.calls[0]![0] as unknown as { requestId: string; model: string };
    expect(request.model).toBe('external/noncurrent');
    expect([...f.providers][0]!.listActiveWork()).toEqual([expect.objectContaining({ sessionId: 'first-session' })]);
    expect([...other.providers][0]!.listActiveWork()).toEqual([]);
    f.context.emit(PO_DELEGATION_FINISHED_EVENT, {
      requestId: request.requestId,
      runId: 'fixture-run',
      status: 'completed',
      output: 'Done',
    });
    await vi.waitFor(() => expect(f.execution.session.admitPrompt).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.execution.session.appendCustomEntryOnce).toHaveBeenCalledOnce());
    expect(f.execution.session.appendCustomEntry).not.toHaveBeenCalled();
    expect(other.execution.session.appendCustomEntryOnce).not.toHaveBeenCalled();
    expect(other.execution.session.admitPrompt).not.toHaveBeenCalled();
    // Host calls precede two independent persistence writes. Wait for both before removing the fixture.
    const persisted = new TaskStore({
      fileSystem: createNodePlatform().env(path.dirname(f.execution.environment.PO_TASK_STORE)),
      hostProcess: process,
      path: testPath,
      storePath: f.execution.environment.PO_TASK_STORE,
    });
    try {
      await vi.waitFor(async () => {
        expect((await persisted.readAsync()).tasks[0]?.delegation?.delivery).toBe('admitted');
        expect(await persisted.peekTranscript()).toBeUndefined();
      });
    } finally {
      persisted.dispose();
    }
    await release?.();
    expect(f.providers.size).toBe(0);
    f.context.emit(PO_DELEGATION_FINISHED_EVENT, {
      requestId: request.requestId,
      runId: 'fixture-run',
      status: 'completed',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.execution.session.admitPrompt).toHaveBeenCalledOnce();
  });

  it('recovers only the committed copy on activity restart and fences a late prior owner', async () => {
    const f = await fixture('resume-session');
    const store = new TaskStore({
      fileSystem: createNodePlatform().env(path.dirname(f.execution.environment.PO_TASK_STORE)),
      hostProcess: process,
      path: testPath,
      storePath: f.execution.environment.PO_TASK_STORE,
    });
    const transcript = {
      customType: 'po-task-notify',
      requestId: 'notice-1',
      sessionId: f.execution.sessionId,
      conversationId: '7',
      display: true,
      content: 'original title\nprivate result',
    };
    await store.mutate((document) => ({ document, transcript, value: true }));
    const { session, client } = f.execution;
    let release!: (id: string) => void;
    session.appendCustomEntryOnce.mockImplementationOnce(
      () =>
        new Promise<string>((done) => {
          release = done;
        }),
    );
    const stop = await start(f);
    await vi.waitFor(() => expect(session.appendCustomEntryOnce).toHaveBeenCalledOnce());
    await stop?.();
    const again = await start(f);
    await vi.waitFor(async () => expect(await store.peekTranscript()).toBeUndefined());
    release('entry');
    expect(session.appendCustomEntryOnce.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [transcript.customType, { content: transcript.content }, 'notice-1', '7']),
    );
    expect(session.admitPrompt).not.toHaveBeenCalled();
    expect(client.notify).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    await again?.();
    store.dispose();
  });

  it('fences pending initialization before final cleanup', async () => {
    let releaseRead!: () => void;
    const read = vi.spyOn(TaskStore.prototype, 'readAsync').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return { version: 1, rev: 0, nextId: 1, tasks: [] };
    });
    const watch = vi.spyOn(TaskStore.prototype, 'onExternalChange');
    const f = await fixture();
    const pending = start(f);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const stopping = f.stop();
    // Uninstall reaches the root finalizer asynchronously; release the read once cleanup has begun.
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseRead();
    await Promise.all([pending, stopping]);
    expect(watch).not.toHaveBeenCalled();
    expect(f.providers.size).toBe(0);
  });
});
