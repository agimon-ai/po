import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { extensionTelemetryClient } from '../../../src/extension/services/ExtensionTelemetryClient.js';
import { tabRegistry } from '../../../src/extension/services/TabRegistry.js';
import { TaskPollerService } from '../../../src/extension/services/TaskPollerService.js';
import { WebSocketClient } from '../../../src/extension/services/WebSocketClient.js';
import type { TaskPush } from '../../../src/protocol/extension-messages.js';

interface TaskPollerInternals {
  executeTaskWithWebSocket(task: unknown): Promise<void>;
  handleWebSocketTask(task: TaskPush): void;
  scheduleNextPoll(): void;
  pollOnce(): Promise<boolean>;
}

let originalChrome: typeof globalThis.chrome | undefined;

function createTask(taskId: string, pageId?: string): TaskPush {
  return {
    type: 'task:push',
    id: `message-${taskId}`,
    payload: {
      taskId,
      tool: 'browser_navigate',
      arguments: pageId ? { pageId, url: `https://example.com/${taskId}` } : { url: `https://example.com/${taskId}` },
    },
  };
}

function createDialogRecoveryTask(taskId: string, pageId: string): TaskPush {
  const task = createTask(taskId, pageId);
  task.payload.tool = 'browser_handle_dialog';
  return task;
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('TaskPollerService WebSocket task lanes', () => {
  beforeEach(() => {
    originalChrome = globalThis.chrome;
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: {
        get: vi.fn(async (tabId: number) => ({
          id: tabId,
          url: `https://example.com/tab-${tabId}`,
          title: `Tab ${tabId}`,
          active: tabId === 101,
          windowId: 1,
        })),
      },
    } as unknown as typeof globalThis.chrome;
    tabRegistry.clear();
  });

  afterEach(() => {
    tabRegistry.clear();
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('reports a rejected task without blocking the next task in its lane', async () => {
    const service = new TaskPollerService();
    const internals = service as unknown as TaskPollerInternals;
    vi.spyOn(internals, 'executeTaskWithWebSocket')
      .mockRejectedValueOnce(new Error('submission failed'))
      .mockResolvedValueOnce(undefined);
    internals.handleWebSocketTask(createTask('task-1', 'page-1'));
    await vi.waitFor(() => expect(service.getState().lastError).toBe('submission failed'));
    internals.handleWebSocketTask(createTask('task-2', 'page-1'));
    await vi.waitFor(() => expect(service.getState().taskCount).toBe(1));
  });

  it('serializes tasks that target the same tab', async () => {
    tabRegistry.registerPage('page-1');
    tabRegistry.mapPageToTab('page-1', 101);

    const service = new TaskPollerService();
    const first = createDeferred();
    const second = createDeferred();
    const executeSpy = vi
      .spyOn(service as unknown as TaskPollerInternals, 'executeTaskWithWebSocket')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-1', 'page-1'));
    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-2', 'page-1'));
    await flushMicrotasks();

    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));

    first.resolve();
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));

    second.resolve();
    await flushMicrotasks();
  });

  it('allows tasks for different tabs to execute concurrently', async () => {
    tabRegistry.registerPage('page-1');
    tabRegistry.mapPageToTab('page-1', 101);
    tabRegistry.registerPage('page-2');
    tabRegistry.mapPageToTab('page-2', 202);

    const service = new TaskPollerService();
    const first = createDeferred();
    const second = createDeferred();
    const executeSpy = vi
      .spyOn(service as unknown as TaskPollerInternals, 'executeTaskWithWebSocket')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-1', 'page-1'));
    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-2', 'page-2'));
    await flushMicrotasks();

    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));

    first.resolve();
    second.resolve();
    await flushMicrotasks();
  });

  it('runs dialog recovery outside the blocked tab lane', async () => {
    tabRegistry.registerPage('page-1');
    tabRegistry.mapPageToTab('page-1', 101);

    const service = new TaskPollerService();
    const blockedClick = createDeferred();
    const dialogRecovery = createDeferred();
    const executeSpy = vi
      .spyOn(service as unknown as TaskPollerInternals, 'executeTaskWithWebSocket')
      .mockReturnValueOnce(blockedClick.promise)
      .mockReturnValueOnce(dialogRecovery.promise);

    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-click', 'page-1'));
    (service as unknown as TaskPollerInternals).handleWebSocketTask(createDialogRecoveryTask('task-dialog', 'page-1'));
    await flushMicrotasks();

    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));

    dialogRecovery.resolve();
    blockedClick.resolve();
    await flushMicrotasks();
  });

  it('uses the browser lane for tasks without a mapped tab', async () => {
    const service = new TaskPollerService();
    const first = createDeferred();
    const second = createDeferred();
    const executeSpy = vi
      .spyOn(service as unknown as TaskPollerInternals, 'executeTaskWithWebSocket')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-1'));
    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-2'));
    await flushMicrotasks();

    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));

    first.resolve();
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));

    second.resolve();
    await flushMicrotasks();
  });

  it('skips a queued task after the server cancels it', async () => {
    const service = new TaskPollerService();
    const executeSpy = vi
      .spyOn(service as unknown as TaskPollerInternals, 'executeTaskWithWebSocket')
      .mockResolvedValue(undefined);
    (service as unknown as { cancelledWebSocketTasks: Set<string> }).cancelledWebSocketTasks.add('task-1');

    (service as unknown as TaskPollerInternals).handleWebSocketTask(createTask('task-1'));
    await flushMicrotasks();

    expect(executeSpy).not.toHaveBeenCalled();
  });
});

/**
 * The HTTP path is the fallback, but `start()` sets useWebSocket = false, so it
 * is what a plain extension actually runs. At a fixed 100 ms it was ten requests
 * a second for the life of the browser session.
 */
describe('TaskPollerService HTTP poll backoff', () => {
  const POLL_FLOOR_MS = 100;
  const POLL_CEILING_MS = 2_000;

  function startPolling(service: TaskPollerService): void {
    (service as unknown as { currentPollDelayMs: number }).currentPollDelayMs = POLL_FLOOR_MS;
    (service as unknown as TaskPollerInternals).scheduleNextPoll();
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('widens the gap to the ceiling while no tasks arrive', async () => {
    const service = new TaskPollerService('http://localhost:3200', POLL_FLOOR_MS);
    const pollSpy = vi.spyOn(service as unknown as TaskPollerInternals, 'pollOnce').mockResolvedValue(false);

    startPolling(service);
    // A fixed 100 ms interval would be 100 polls over this window.
    await vi.advanceTimersByTimeAsync(10_000);
    service.stop();

    expect(pollSpy.mock.calls.length).toBeLessThan(20);
  });

  it('settles at exactly one poll per ceiling window once idle', async () => {
    const service = new TaskPollerService('http://localhost:3200', POLL_FLOOR_MS);
    const pollSpy = vi.spyOn(service as unknown as TaskPollerInternals, 'pollOnce').mockResolvedValue(false);

    startPolling(service);
    await vi.advanceTimersByTimeAsync(10_000);
    const settled = pollSpy.mock.calls.length;

    await vi.advanceTimersByTimeAsync(POLL_CEILING_MS);
    service.stop();

    expect(pollSpy.mock.calls.length - settled).toBe(1);
  });

  it('drops back to the fast interval as soon as a task is handled', async () => {
    const service = new TaskPollerService('http://localhost:3200', POLL_FLOOR_MS);
    const pollSpy = vi.spyOn(service as unknown as TaskPollerInternals, 'pollOnce').mockResolvedValue(false);

    startPolling(service);
    await vi.advanceTimersByTimeAsync(10_000);

    // One task resets the delay, so the next second is polled at the floor.
    pollSpy.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(POLL_CEILING_MS);
    const beforeFastWindow = pollSpy.mock.calls.length;

    await vi.advanceTimersByTimeAsync(1_000);
    service.stop();

    expect(pollSpy.mock.calls.length - beforeFastWindow).toBeGreaterThanOrEqual(9);
  });

  it('does not resurrect the loop when stopped mid-poll', async () => {
    const service = new TaskPollerService('http://localhost:3200', POLL_FLOOR_MS);
    // A poll left in flight is the only case where stop() races the reschedule:
    // the timer has already fired, so there is nothing for stop() to clear, and
    // the pending .finally would otherwise queue a fresh one.
    let releasePoll!: (handled: boolean) => void;
    const inFlight = new Promise<boolean>((resolve) => {
      releasePoll = resolve;
    });
    const pollSpy = vi.spyOn(service as unknown as TaskPollerInternals, 'pollOnce').mockReturnValue(inFlight as never);

    startPolling(service);
    await vi.advanceTimersByTimeAsync(POLL_FLOOR_MS);
    expect(pollSpy).toHaveBeenCalledTimes(1);

    service.stop();
    releasePoll(false);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(pollSpy).toHaveBeenCalledTimes(1);
  });
});

describe('TaskPollerService WebSocket startup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to HTTP polling when the WebSocket connect fails', async () => {
    vi.spyOn(extensionTelemetryClient, 'configure').mockResolvedValue(undefined);
    vi.spyOn(extensionTelemetryClient, 'log').mockResolvedValue(undefined);
    vi.spyOn(WebSocketClient.prototype, 'connect').mockRejectedValue(new Error('refused'));
    vi.spyOn(WebSocketClient.prototype, 'disconnect').mockImplementation(() => {});
    const poller = new TaskPollerService('http://127.0.0.1:1');
    const start = vi.spyOn(poller, 'start').mockResolvedValue(undefined);

    await poller.startWithWebSocket('http://127.0.0.1:1', 'browser-1');

    expect(start).toHaveBeenCalledWith('http://127.0.0.1:1', 'browser-1');
  });

  it('ignores stale startWithWebSocket attempts superseded by stop()', async () => {
    let releaseConfigure!: () => void;
    vi.spyOn(extensionTelemetryClient, 'configure').mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseConfigure = resolve;
      }),
    );
    const connectSpy = vi.spyOn(WebSocketClient.prototype, 'connect').mockResolvedValue(undefined);
    const poller = new TaskPollerService('http://127.0.0.1:1');

    const starting = poller.startWithWebSocket('http://127.0.0.1:1', 'browser-1');
    poller.stop();
    releaseConfigure();
    await starting;

    expect(connectSpy).not.toHaveBeenCalled();
    expect(poller.getState().status).toBe('stopped');
  });

  it('caps retained cancelled WebSocket task ids and clears them on stop()', () => {
    const poller = new TaskPollerService('http://127.0.0.1:1');
    const internals = poller as unknown as {
      recordCancelledWebSocketTask(taskId: string): void;
      cancelledWebSocketTasks: Set<string>;
    };

    for (let i = 0; i < 1_050; i += 1) {
      internals.recordCancelledWebSocketTask(`task-${i}`);
    }

    expect(internals.cancelledWebSocketTasks.size).toBe(1_024);
    expect(internals.cancelledWebSocketTasks.has('task-0')).toBe(false);
    expect(internals.cancelledWebSocketTasks.has('task-1049')).toBe(true);

    poller.stop();
    expect(internals.cancelledWebSocketTasks.size).toBe(0);
  });
});
