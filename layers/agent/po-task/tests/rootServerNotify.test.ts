/**
 * The headless adapter behind `DelegationNotifier`.
 *
 * `DelegationManager` asks for `{ triggerTurn: true, deliverAs: 'steer' }` when
 * a delegated subagent settles (`services/delegation`), and the Pi extension
 * forwards that to `pi.sendMessage` verbatim. The server plugin has to do the
 * same work by hand, and for a long time it did not: it dropped the options and
 * called `client.notify`, which writes an operator-only custom entry the model
 * never sees. A finished subagent left the cockpit agent sitting idle.
 *
 * `delegation.test.ts` covers the producer against an injected stub, so it
 * cannot see any of this. These tests cover the adapter itself.
 */

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_HOST_PROCESS_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_WAKE_RECORDS_CONTRACT, type PoWakeRecordsService, type WakeProvider } from '@agimon-ai/po-wake/wakeRecords';
import { Logger, References, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import * as delegationModule from '../src/services/delegation';

type Notify = delegationModule.DelegationNotifier;

const CONTENT = 'Subagent po-reviewer completed task #2: Trace the facet\n\nAll tasks are completed.';

function deferredWrite() {
  let resolve!: (value: undefined) => void;
  const promise = new Promise<undefined>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(sessionId = 'task-notify-session', failToolLog = false, includeHostProcess = true) {
  const session = {
    entries: () => [],
    appendCustomEntryOnce: vi.fn(async (_type: string, _data: unknown, id: string) => id),
    appendCustomEntry: vi.fn(async () => undefined),
    prompt: vi.fn(async () => undefined),
    admitPrompt: vi.fn(async () => undefined),
    activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    abort: vi.fn(),
    compact: vi.fn(),
  };
  const client = { notify: vi.fn(async () => undefined), request: vi.fn(), setStatus: vi.fn() };
  const execution = {
    cwd: process.cwd(),
    repoRoot: process.cwd(),
    sessionId,
    environment: {},
    client,
    session,
    selection: { preset: 'test', activeLayers: ['task'], domains: [], modes: [] },
    shutdown: vi.fn(),
  };
  const tools: string[] = [];
  const mountedTools: PoHeadlessTool[] = [];
  const restrictions: Array<{ excludedTools?: readonly string[]; dispose: ReturnType<typeof vi.fn> }> = [];
  const registration = () => ({ dispose: vi.fn() });
  const host = {
    context: execution,
    forOwner: () => host,
    registerTool: (tool: PoHeadlessTool) => {
      mountedTools.push(tool);
      tools.push(tool.name);
      return registration();
    },
    registerToolRestriction: (restriction: { excludedTools?: readonly string[] }) => {
      const entry = { ...restriction, dispose: vi.fn() };
      restrictions.push(entry);
      return entry;
    },
    registerResource: registration,
    registerCommand: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService;
  // A tree of one, as hub-less hosts open the session scope.
  const logs = vi.fn();
  const scope = await PoServerScope.open('session');
  await scope.serve({
    platform: {
      ...createNodePlatform(),
      ...(includeHostProcess ? {} : { hostProcess: undefined }),
      telemetry: {
        ...(failToolLog ? { minimumLogLevel: 'debug' as const } : {}),
        logger: Logger.make(({ message, fiber }) => {
          logs(message, fiber.getRef(References.CurrentLogAnnotations));
          if (failToolLog && Array.isArray(message) && message[0] === 'po_task.tool_finished') {
            throw new Error('Fixture host logger failed');
          }
        }),
        tracer: Tracer.nativeTracer,
        endpointSource: 'none' as const,
        flush: async () => undefined,
      },
    },
    host: {
      scope: 'session',
      context: {
        homeDirectory: process.cwd(),
        environment: {},
        directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => undefined), close: vi.fn() },
      },
      registerChannel: registration,
      registerApi: registration,
    } as unknown as PoServerHostService,
  });
  await scope.bind(PoHeadlessHost, host);
  const constructed = vi.spyOn(delegationModule, 'DelegationManager');
  try {
    await scope.install([serverPlugin]);
    const options = constructed.mock.calls.at(-1)?.[0] as
      | {
          notify?: Notify;
          platform?: delegationModule.DelegationPlatform;
          store: import('../src/services/taskStore').TaskStore;
        }
      | undefined;
    if (!options?.notify) throw new Error('The task server root did not supply a delegation notifier');
    let closed = false;
    const dispose = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await scope.uninstall([serverPlugin.name]);
      await scope.dispose();
    };
    return {
      scope,
      execution,
      store: options.store,
      notify: options.notify,
      platform: options.platform,
      session,
      client,
      tools,
      mountedTools,
      restrictions,
      dispose,
      logs,
    };
  } finally {
    constructed.mockRestore();
  }
}

describe('task headless delegation notifier', () => {
  it.each([63, 64, 65, 66, 100, 1000])(
    'admits %i wakes before the first stalled copy completes, then drains every exact copy once',
    async (size) => {
      const test = await fixture();
      const gate = deferredWrite();
      const messages = Array.from({ length: size }, (_, i) => ({
        customType: 'po-task-notify',
        content: `notice ${i}\nfull text`,
        display: true as const,
      }));
      let next = 0;
      const peek = vi.spyOn(test.store, 'peekTranscript').mockImplementation(async () => {
        const message = messages[next];
        return (
          message && {
            ...message,
            sessionId: test.execution.sessionId,
            requestId: String(next),
            createdAt: Date.now(),
            count: messages.length - next,
          }
        );
      });
      vi.spyOn(test.store, 'ackTranscript').mockImplementation(async (id) => {
        expect(id).toBe(String(next++));
      });
      test.session.appendCustomEntryOnce.mockImplementationOnce(async () => {
        await gate.promise;
        return 'first';
      });
      vi.useFakeTimers();
      try {
        const admissions = Promise.all(
          messages.map(async (message) => test.notify(message, { triggerTurn: true, transcriptQueued: true })),
        );
        await vi.advanceTimersByTimeAsync(4000);
        // Each wake carries a stable request id (plan 6.4); the content and delivery are what this asserts.
        expect(test.session.admitPrompt.mock.calls.map((call) => call.slice(0, 2))).toEqual(
          messages.map(({ content }) => [content, 'followUp']),
        );
        expect(await admissions).toEqual(messages.map(() => 'admitted'));
        expect(test.session.appendCustomEntryOnce).toHaveBeenCalledOnce();
        expect(peek).toHaveBeenCalledOnce();
        gate.resolve(undefined);
        await vi.advanceTimersByTimeAsync(1);
        expect(test.session.appendCustomEntryOnce.mock.calls).toEqual(
          messages.map(({ customType, content }, i) => [customType, { content }, String(i)]),
        );
        expect(next).toBe(size);
        expect(test.session.appendCustomEntry).not.toHaveBeenCalled();
        expect(test.session.admitPrompt).toHaveBeenCalledTimes(size);
      } finally {
        gate.resolve(undefined);
        vi.useRealTimers();
        await test.dispose();
      }
    },
  );

  it('does not block delivery on a stalled toast', async () => {
    const test = await fixture();
    let release!: () => void;
    test.client.notify.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    void test.notify({ customType: 'po-task-notify', content: CONTENT, display: true }, { triggerTurn: true });
    await vi.waitFor(() => expect(test.client.notify).toHaveBeenCalledOnce());
    await test.dispose();
    release();

    expect(test.session.appendCustomEntry).toHaveBeenCalledOnce();
    expect(test.session.admitPrompt).toHaveBeenCalledOnce();
  });

  it('serializes transcript and toast independently without blocking model admission', async () => {
    const test = await fixture();
    const gate = deferredWrite();
    test.session.appendCustomEntry.mockImplementationOnce(() => gate.promise);
    test.client.notify.mockImplementationOnce(() => gate.promise);
    try {
      await Promise.all(
        ['one', 'two'].map(async (content) =>
          test.notify({ customType: 'po-task-notify', content, display: true }, { triggerTurn: true }),
        ),
      );
      expect(test.session.admitPrompt.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        ['one', 'followUp'],
        ['two', 'followUp'],
      ]);
      expect(test.client.notify).toHaveBeenCalledOnce();
      expect(test.session.appendCustomEntry).toHaveBeenCalledOnce();
      gate.resolve(undefined);
      await vi.waitFor(() => expect(test.session.appendCustomEntry).toHaveBeenCalledTimes(2));
      expect(test.client.notify).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(undefined);
      await test.dispose();
    }
  });

  it('does not admit a queued wake after disposal', async () => {
    const test = await fixture();
    const gate = deferredWrite();
    test.session.admitPrompt.mockImplementationOnce(() => gate.promise);
    const first = test.notify({ customType: 'po-task-notify', content: 'one', display: true });
    const second = test.notify({ customType: 'po-task-notify', content: 'two', display: true });
    await vi.waitFor(() => expect(test.session.admitPrompt).toHaveBeenCalledOnce());
    await test.dispose();
    try {
      // Disposal must release waiters even if the already-issued admission never resolves.
      expect(await second).toBe('pending');
    } finally {
      gate.resolve(undefined);
    }
    expect(await first).toBe('admitted');
    expect(test.session.admitPrompt).toHaveBeenCalledOnce();
  });

  it('wakes the model, records the full content, and keeps the toast to one line', async () => {
    const test = await fixture();

    void test.notify(
      { customType: 'po-task-notify', content: CONTENT, display: true },
      { triggerTurn: true, deliverAs: 'steer' },
    );

    // `admitPrompt` is the only call that reaches the model. `prompt(_, 'steer')`
    // would not: it is enqueue-only and parks the message on an idle lane.
    await vi.waitFor(() => expect(test.session.admitPrompt).toHaveBeenCalled());
    expect(test.session.admitPrompt).toHaveBeenCalledWith(CONTENT, 'followUp', undefined, undefined, undefined, {
      peerQueued: true,
    });
    expect(test.session.prompt).not.toHaveBeenCalled();

    // The toast is operator-facing and gets flattened to one line and capped at
    // 4096 characters upstream, so it carries the headline rather than the
    // whole result.
    expect(test.client.notify).toHaveBeenCalledWith({
      body: 'Subagent po-reviewer completed task #2: Trace the facet',
      level: 'info',
    });

    // The durable record keeps every line, under the type the TUI renderer uses.
    expect(test.session.appendCustomEntry).toHaveBeenCalledWith('po-task-notify', { content: CONTENT });
  });

  it('raises a failed run as a localizable warning tied to its task', async () => {
    const test = await fixture();
    const notice = {
      level: 'warning' as const,
      taskId: 2,
      key: 'task.notify.failed',
      fallback: 'Subagent {agent} failed task #{id}: {subject}',
      vars: { agent: 'po-reviewer', id: '2', subject: 'Trace the facet', state: 'failed' },
    };

    void test.notify(
      {
        customType: 'po-task-notify',
        content: 'Subagent po-reviewer failed task #2: Trace the facet',
        display: true,
        notice,
      },
      { triggerTurn: true, deliverAs: 'steer' },
    );

    await vi.waitFor(() => expect(test.client.notify).toHaveBeenCalledOnce());
    expect(test.client.notify).toHaveBeenCalledWith({
      body: 'Subagent po-reviewer failed task #2: Trace the facet',
      level: 'warning',
      ref: { kind: 'task', id: 'task-notify-session:2' },
      localization: { body: { key: notice.key, fallback: notice.fallback, vars: notice.vars } },
    });
  });

  it('leaves the model asleep when the producer asks for no turn', async () => {
    const test = await fixture();

    void test.notify({ customType: 'po-task-notify', content: CONTENT, display: true }, { triggerTurn: false });

    await vi.waitFor(() => expect(test.session.appendCustomEntry).toHaveBeenCalled());
    expect(test.session.admitPrompt).not.toHaveBeenCalled();
  });

  it('reports a failed wake to the operator instead of stalling later notifications', async () => {
    const test = await fixture();
    test.session.admitPrompt.mockRejectedValueOnce(new Error('lane closed'));

    void test.notify({ customType: 'po-task-notify', content: 'first', display: true }, { triggerTurn: true });
    void test.notify({ customType: 'po-task-notify', content: 'second', display: true }, { triggerTurn: true });

    await vi.waitFor(() => expect(test.session.admitPrompt).toHaveBeenCalledTimes(2));
    expect(test.client.notify).toHaveBeenCalledWith({ body: 'Error: lane closed', level: 'warning' });
    // A rejected delivery must not poison the tail the next one is chained on.
    expect(test.session.admitPrompt.mock.calls[1]?.slice(0, 2)).toEqual(['second', 'followUp']);
    expect(test.logs.mock.calls.filter(([message]) => message[0] === 'po_task.notification_failed')).toEqual([
      [['po_task.notification_failed'], { 'error.type': 'Error' }],
    ]);
    await test.dispose();
  });
});

it('preserves the mounted task tool validation result through a logger failure without logging private input', async () => {
  const test = await fixture('task-tool-log-failure', true);
  try {
    const tool = test.mountedTools.find((tool) => tool.name === 'task')!;
    const result = await tool.execute(
      'private-call',
      { action: 'private-action' },
      undefined,
      undefined,
      test.execution as never,
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Invalid task parameters') }],
    });
    expect(test.logs.mock.calls.filter(([message]) => message[0] === 'po_task.tool_finished')).toEqual([
      [['po_task.tool_finished'], {}],
    ]);
    expect(test.logs.mock.calls.filter(([message]) => message[0] === 'po_task.tool_finished_log_failed')).toHaveLength(
      1,
    );
  } finally {
    await test.dispose();
  }
});

describe('task code-mode registration', () => {
  async function mounted(sessionId: string) {
    const test = await fixture(sessionId);
    return { ...test, unmount: test.dispose };
  }

  it('mounts without code mode, binds late per root, withdraws the task tool once code mode is bound, and unregisters on unmount', async () => {
    const first = await mounted('first');
    const second = await mounted('second');
    try {
      expect(first.tools).toContain('task');
      expect(second.tools).toContain('task');
      expect(first.restrictions).toEqual([]);
      const registrations: Array<{
        source: string;
        namespace: PoCodemodeNamespace;
        dispose: ReturnType<typeof vi.fn>;
      }> = [];
      const register = vi.fn((source: string, namespace: PoCodemodeNamespace) => {
        const dispose = vi.fn();
        registrations.push({ source, namespace, dispose });
        return { dispose };
      });
      for (const test of [first, second]) {
        await test.scope.bind(PO_CODEMODE_CONTRACT, {
          register,
          list: () => [],
          registerScripts: () => ({ dispose: vi.fn() }),
          listScripts: () => [],
          subscribe: () => () => undefined,
        });
      }
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
      expect(first.restrictions).toMatchObject([{ excludedTools: ['task'] }]);
      expect(registrations.map(({ source, namespace }) => [source, namespace.name])).toEqual([
        ['@agimon-ai/po-task', 'tasks'],
        ['@agimon-ai/po-task', 'tasks'],
      ]);
      const run = { sessionId: 'first', signal: new AbortController().signal, onDispose: vi.fn() };
      const members = registrations[0]!.namespace.bind(run);
      expect(() => registrations[1]!.namespace.bind(run)).toThrow('another session');
      await first.unmount();
      expect(registrations[0]!.dispose).toHaveBeenCalledOnce();
      expect(first.restrictions[0]!.dispose).toHaveBeenCalledOnce();
      expect(second.restrictions[0]!.dispose).not.toHaveBeenCalled();
      expect(registrations[1]!.dispose).not.toHaveBeenCalled();
      await expect((members.snapshot as () => Promise<unknown>)()).rejects.toThrow('unavailable');
    } finally {
      await first.unmount();
      await second.unmount();
    }
  });

  it('registers its timebox provider only while a trusted assistant session publishes wake records', async () => {
    const test = await mounted('assistant');
    try {
      // An ordinary session has no wake records and still mounts its tools.
      expect(test.tools).toContain('task');
      const providers: WakeProvider[] = [];
      const unregister = vi.fn();
      const wakeRecords: PoWakeRecordsService = {
        register: (provider: WakeProvider) => {
          providers.push(provider);
          return unregister;
        },
      } as PoWakeRecordsService;
      await test.scope.bind(PO_WAKE_RECORDS_CONTRACT, wakeRecords);
      await vi.waitFor(() => expect(providers).toHaveLength(1));
      await expect(providers[0]!.records(Date.now(), 60_000)).resolves.toEqual([]);
      await test.unmount();
      expect(unregister).toHaveBeenCalledOnce();
    } finally {
      await test.unmount();
    }
  });
});
it('wakes the agent with the whole result but shows the person only its headline', async () => {
  const test = await fixture();
  const admitMessage = vi.fn(async () => undefined);
  Object.assign(test.execution.session, { admitMessage });
  await test.notify(
    { customType: 'po-task-notify', content: 'Subagent finished task #2\n\nLong output', display: true },
    { triggerTurn: true, requestId: 'task-notice:2:r' },
  );
  expect(admitMessage).toHaveBeenCalledExactlyOnceWith(
    {
      type: 'po-task-notify',
      text: 'Subagent finished task #2\n\nLong output',
      display: true,
      details: { notice: 'Subagent finished task #2' },
    },
    'followUp',
    'task-notice:2:r',
    undefined,
    { peerQueued: true },
  );
  expect(test.session.admitPrompt).not.toHaveBeenCalled();
  await test.dispose();
});

it('admits despite failed toast and transcript writes', async () => {
  const test = await fixture();
  test.client.notify.mockRejectedValueOnce(new Error('toast'));
  test.session.appendCustomEntry.mockRejectedValueOnce(new Error('transcript'));
  await test.notify({ customType: 'po-task-notify', content: CONTENT, display: true }, { triggerTurn: true });
  expect(test.session.admitPrompt).toHaveBeenCalledOnce();
  await test.dispose();
});

it('keeps admitting when best-effort unsaved warnings stop draining', async () => {
  const test = await fixture();
  const gate = deferredWrite();
  test.session.appendCustomEntry.mockImplementationOnce(() => gate.promise);
  vi.useFakeTimers();
  try {
    const sends = Array.from({ length: 66 }, async (_, i) =>
      test.notify({ customType: 'po-task-notify', content: String(i), display: true }),
    );
    await vi.advanceTimersByTimeAsync(4000);
    expect(test.session.admitPrompt).toHaveBeenCalledTimes(66);
    expect(test.session.appendCustomEntry).toHaveBeenCalledOnce();
    await Promise.all(sends);
  } finally {
    gate.resolve(undefined);
    vi.useRealTimers();
    await test.dispose();
  }
});

it.each(['admission', 'toast'] as const)('bounds a burst with stalled %s', async (lane) => {
  const test = await fixture();
  const gate = deferredWrite();
  const { admitPrompt, appendCustomEntry } = test.session;
  const toast = test.client.notify;
  ({ admission: admitPrompt, toast })[lane].mockImplementation(() => gate.promise);
  const messages = Array.from({ length: 100 }, (_, i) => String(i));
  const done = Promise.all(
    messages.map(async (content) =>
      test.notify({ customType: 'po-task-notify', content, display: true }, { triggerTurn: true }),
    ),
  );
  try {
    await vi.waitFor(() => expect(admitPrompt).toHaveBeenCalledTimes(lane === 'admission' ? 1 : 100));
    await vi.waitFor(() => expect(appendCustomEntry).toHaveBeenCalledTimes(lane === 'toast' ? 100 : 1));
    expect(toast).toHaveBeenCalledTimes(1);
    gate.resolve(undefined);
    await done;
    await vi.waitFor(() => expect(appendCustomEntry).toHaveBeenCalledTimes(100));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(lane === 'toast' ? 64 : 100));
    expect(admitPrompt.mock.calls.map((call) => call.slice(0, 2))).toEqual(
      messages.map((content) => [content, 'followUp']),
    );
    await vi.waitFor(() =>
      expect(appendCustomEntry.mock.calls).toEqual(messages.map((content) => ['po-task-notify', { content }])),
    );
  } finally {
    gate.resolve(undefined);
    await done;
    await test.dispose();
  }
});

describe('task session root host capability admission', () => {
  it('declares PO_HOST_PROCESS_CONTRACT only as an optional session host capability', () => {
    expect(serverPlugin.optionalHostCapabilities).toEqual({
      session: [PO_HOST_PROCESS_CONTRACT],
    });
    expect(serverPlugin.injects.session).not.toContain(PO_HOST_PROCESS_CONTRACT);
  });

  it('resolves PO_HOST_PROCESS_CONTRACT when bound and still mounts without it', async () => {
    const withProcess = await fixture('task-host-process-present', false, true);
    try {
      expect(withProcess.platform?.processId).toBe(process.pid);
      expect(withProcess.platform?.isProcessAlive?.(process.pid)).toBe(true);
    } finally {
      await withProcess.dispose();
    }

    const withoutProcess = await fixture('task-host-process-absent', false, false);
    try {
      expect(withoutProcess.platform?.processId).toBe(0);
      expect(withoutProcess.platform?.isProcessAlive).toBeUndefined();
    } finally {
      await withoutProcess.dispose();
    }
  });
});
