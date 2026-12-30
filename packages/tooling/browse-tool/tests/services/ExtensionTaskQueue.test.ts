/**
 * ExtensionTaskQueue Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExtensionTargetRecoveringError, ExtensionTaskTimeoutError } from '../../src/dataTypes/extensionTaskErrors';
import {
  DEFAULT_EXTENSION_CIRCUIT_CANCEL_TTL_MS,
  DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_BYTES,
  DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_RECORDS,
  DEFAULT_MAX_EXTENSION_PENDING_BYTES,
  DEFAULT_MAX_EXTENSION_PENDING_TASKS,
  ExtensionTaskQueue,
} from '../../src/services/ExtensionTaskQueue';

describe('ExtensionTaskQueue', () => {
  let queue: ExtensionTaskQueue;
  let telemetryLog: ReturnType<typeof vi.fn>;

  // Routing tests leave work pending until purge or cleanup. Check each outcome
  // instead of letting an admission failure look like successful cleanup.
  const detached: Promise<PromiseSettledResult<unknown>[]>[] = [];
  const queueDetached = (...args: Parameters<ExtensionTaskQueue['queueTask']>): void => {
    detached.push(Promise.allSettled([queue.queueTask(...args)]));
  };

  afterEach(async () => {
    for (const result of (await Promise.all(detached.splice(0))).flat()) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected')
        expect(result.reason).toMatchObject({ message: expect.stringMatching(/^(cleanup|closed)$/) });
    }
  });

  beforeEach(() => {
    telemetryLog = vi.fn();
    queue = new ExtensionTaskQueue(undefined, { getActiveTraceContext: () => ({}), log: telemetryLog } as never);
    vi.useFakeTimers();
  });

  describe('queueTask()', () => {
    it('should create a task and add it to the queue', async () => {
      const taskPromise = queue.queueTask('browser_navigate', {
        url: 'https://example.com',
        browserId: 'browser-1',
        pageId: 'page-1',
      });

      expect(queue.queueSize).toBe(1);
      expect(queue.pendingCount).toBe(1);

      const task = queue.getNextTask();
      expect(task).toBeDefined();
      expect(task?.tool).toBe('browser_navigate');
      expect(task?.arguments.url).toBe('https://example.com');
      expect(task?.browserId).toBe('browser-1');
      expect(task?.pageId).toBe('page-1');

      queue.submitResult({
        taskId: task!.id,
        success: true,
        result: { content: [{ type: 'text', text: 'done' }] },
      });

      const result = await taskPromise;
      expect(result.success).toBe(true);
    });

    it('should attach active telemetry context to queued tasks', async () => {
      const queueWithTelemetry = new ExtensionTaskQueue(undefined, {
        getActiveTraceContext: () => ({
          traceId: '0123456789abcdef0123456789abcdef',
          spanId: '0123456789abcdef',
        }),
      } as never);

      const taskPromise = queueWithTelemetry.queueTask('browser_navigate', { url: 'https://example.com' });
      const task = queueWithTelemetry.getNextTask();

      expect(task?.telemetry).toEqual({
        traceId: '0123456789abcdef0123456789abcdef',
        parentSpanId: '0123456789abcdef',
      });

      queueWithTelemetry.submitResult({
        taskId: task!.id,
        success: true,
        result: { content: [{ type: 'text', text: 'done' }] },
      });

      await taskPromise;
    });

    it('should timeout if result is not submitted in time', async () => {
      const taskPromise = queue.queueTask('browser_click', { selector: '#btn' }, 100);

      vi.advanceTimersByTime(150);

      await expect(taskPromise).rejects.toThrow(/timed out/);
      expect(queue.queueSize).toBe(0);
      expect(queue.pendingCount).toBe(0);
    });

    it('should use a bounded default timeout for extension work', async () => {
      const taskPromise = queue.queueTask('browser_snapshot', { pageId: 'page-1' });

      vi.advanceTimersByTime(30_000);

      await expect(taskPromise).rejects.toMatchObject({
        code: 'BROWSER_EXTENSION_TASK_TIMEOUT',
        targetKey: 'page-1',
      });
    });

    it('should reject queued work for the same target after the first timeout', async () => {
      const timedOutTask = queue.queueTask('browser_snapshot', { pageId: 'page-1' }, 100);
      const siblingTask = queue.queueTask('browser_screenshot', { pageId: 'page-1' }, 1_000);
      const otherTargetTask = queue.queueTask('browser_snapshot', { pageId: 'page-2' }, 1_000);

      vi.advanceTimersByTime(100);

      await expect(timedOutTask).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      await expect(siblingTask).rejects.toMatchObject({
        code: 'BROWSER_EXTENSION_TARGET_RECOVERING',
        targetKey: 'page-1',
      });
      expect(queue.pendingCount).toBe(1);

      queue.clearAllTasks('cleanup');
      await expect(otherTargetTask).rejects.toThrow('cleanup');
    });

    it('should cancel timed-out WebSocket work and pause only that target', async () => {
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({ totalConnections: 1, connections: [] }),
        pushTask: vi.fn().mockReturnValue(true),
        cancelTask: vi.fn().mockReturnValue(true),
      };
      queue = new ExtensionTaskQueue(webSocketHub as never, { getActiveTraceContext: () => ({}) } as never);
      const taskPromise = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);

      vi.advanceTimersByTime(100);

      const timeoutError = await taskPromise.catch((error: unknown) => error);
      expect(timeoutError).toBeInstanceOf(ExtensionTaskTimeoutError);
      expect(timeoutError).toMatchObject({
        code: 'BROWSER_EXTENSION_TASK_TIMEOUT',
        retryable: true,
        targetKey: 'page-1',
        targetState: 'recovery_required',
        retryAfterMs: 0,
      });
      expect(webSocketHub.cancelTask).toHaveBeenCalledWith('browser-1', expect.any(String), 'Timed out after 100ms');
      const recoveryError = await queue
        .queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100)
        .catch((error: unknown) => error);
      expect(recoveryError).toBeInstanceOf(ExtensionTargetRecoveringError);
      expect(recoveryError).toMatchObject({
        code: 'BROWSER_EXTENSION_TARGET_RECOVERING',
        retryable: true,
        targetKey: 'page-1',
        targetState: 'recovery_required',
        retryAfterMs: 0,
      });

      const otherTarget = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-2' }, 100);
      queue.clearAllTasks('cleanup');
      await expect(otherTarget).rejects.toThrow('cleanup');

      vi.advanceTimersByTime(10000);
      await expect(
        queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100),
      ).rejects.toBeInstanceOf(ExtensionTargetRecoveringError);

      const recoveryTaskPromise = queue.queueTask(
        'browser_handle_dialog',
        { browserId: 'browser-1', pageId: 'page-1', accept: true },
        100,
      );
      const recoveryTaskPush = webSocketHub.pushTask.mock.calls.at(-1)?.[1] as
        | { payload?: { taskId?: string } }
        | undefined;
      queue.submitResult({
        taskId: recoveryTaskPush?.payload?.taskId ?? '',
        success: true,
        result: { content: [{ type: 'text', text: 'dialog accepted' }] },
      });
      await expect(recoveryTaskPromise).resolves.toMatchObject({ success: true });

      const recoveredTarget = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      queue.clearAllTasks('recovered cleanup');
      await expect(recoveredTarget).rejects.toThrow('recovered cleanup');
    });

    it('should resolve browser target from pageId before pushing over WebSocket', async () => {
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({
          totalConnections: 2,
          connections: [
            { browserId: 'browser-1', id: 'connection-1', connectedAt: new Date() },
            { browserId: 'browser-2', id: 'connection-2', connectedAt: new Date() },
          ],
        }),
        pushTask: vi.fn().mockReturnValue(true),
      };
      const pageRegistry = {
        get: vi.fn().mockReturnValue({ id: 'page-2', browserId: 'browser-2' }),
      };
      queue = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        pageRegistry as never,
      );

      const resultPromise = queue.queueTask('browser_click', { pageId: 'page-2' });

      expect(webSocketHub.pushTask).toHaveBeenCalledWith('browser-2', expect.any(Object));
      queue.clearAllTasks('test cleanup');
      await expect(resultPromise).rejects.toThrow('test cleanup');
    });

    it('should reject ambiguous WebSocket routing when multiple browsers are connected', async () => {
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({
          totalConnections: 2,
          connections: [
            { browserId: 'browser-1', id: 'connection-1', connectedAt: new Date() },
            { browserId: 'browser-2', id: 'connection-2', connectedAt: new Date() },
          ],
        }),
        pushTask: vi.fn().mockReturnValue(true),
      };
      queue = new ExtensionTaskQueue(webSocketHub as never, { getActiveTraceContext: () => ({}) } as never);

      await expect(queue.queueTask('browser_click', {}, 10)).rejects.toThrow(/ambiguous/i);
      expect(webSocketHub.pushTask).not.toHaveBeenCalled();
    });
  });

  describe('getNextTask()', () => {
    it('should return undefined when queue is empty', () => {
      const task = queue.getNextTask();
      expect(task).toBeUndefined();
    });

    it('should return tasks in FIFO order', async () => {
      // Create promises - we expect these to be rejected when clearAllTasks is called
      const promise1 = queue.queueTask('tool1', {});
      const promise2 = queue.queueTask('tool2', {});

      const task1 = queue.getNextTask();
      const task2 = queue.getNextTask();

      expect(task1?.tool).toBe('tool1');
      expect(task2?.tool).toBe('tool2');

      queue.clearAllTasks('cleanup');

      // Wait for rejections to settle
      await expect(promise1).rejects.toThrow('cleanup');
      await expect(promise2).rejects.toThrow('cleanup');
    });

    it('should update lastPollAt timestamp', () => {
      expect(queue.getConnectionStatus().lastPollAt).toBeUndefined();

      queue.getNextTask();

      expect(queue.getConnectionStatus().lastPollAt).toBeDefined();
    });
  });

  describe('submitResult()', () => {
    it('should resolve the pending task promise', async () => {
      const taskPromise = queue.queueTask('browser_fill', { value: 'test' });
      const task = queue.getNextTask()!;

      const completedTask = queue.submitResult({
        taskId: task.id,
        success: true,
        result: { content: [{ type: 'text', text: 'filled' }] },
      });

      expect(completedTask?.id).toBe(task.id);
      const result = await taskPromise;
      expect(result.success).toBe(true);
    });

    it('should return undefined for unknown task ID', () => {
      const completedTask = queue.submitResult({
        taskId: 'unknown-id',
        success: true,
      });

      expect(completedTask).toBeUndefined();
    });

    it('should update lastResultAt timestamp', async () => {
      const taskPromise = queue.queueTask('tool', {});
      const task = queue.getNextTask()!;

      expect(queue.getConnectionStatus().lastResultAt).toBeUndefined();

      queue.submitResult({ taskId: task.id, success: true });

      expect(queue.getConnectionStatus().lastResultAt).toBeDefined();
      await taskPromise;
    });
  });

  describe('getConnectionStatus()', () => {
    it('should return disconnected when no recent polls', () => {
      const status = queue.getConnectionStatus();

      expect(status.connected).toBe(false);
      expect(status.pendingTasks).toBe(0);
    });

    it('should return connected after recent poll', () => {
      queue.getNextTask();

      const status = queue.getConnectionStatus();
      expect(status.connected).toBe(true);
    });

    it('should return disconnected after poll threshold expires', () => {
      queue.getNextTask();

      vi.advanceTimersByTime(6000);

      const status = queue.getConnectionStatus();
      expect(status.connected).toBe(false);
    });
  });

  describe('getNextTask() routing', () => {
    it('gives a polling extension only its own browser work', () => {
      queueDetached('browser_click', { browserId: 'browser-1' }, 5_000);
      queueDetached('browser_click', { browserId: 'browser-2' }, 5_000);

      expect(queue.getNextTask('browser-2')?.browserId).toBe('browser-2');
      expect(queue.getNextTask('browser-2')).toBeUndefined();
      expect(queue.getNextTask('browser-1')?.browserId).toBe('browser-1');

      queue.clearAllTasks('cleanup');
    });

    it('still serves unrouted work to a scoped poll', () => {
      queueDetached('browser_click', {}, 5_000);

      expect(queue.getNextTask('browser-1')).toBeDefined();

      queue.clearAllTasks('cleanup');
    });

    it('keeps behaving like before for a single-browser deployment', () => {
      queueDetached('browser_click', { browserId: 'browser-1' }, 5_000);

      // Extensions predating per-browser routing poll without an id.
      expect(queue.getNextTask()?.browserId).toBe('browser-1');

      queue.clearAllTasks('cleanup');
    });

    it('never hands a routed task to an unidentified poller when browsers compete', () => {
      queueDetached('browser_click', { browserId: 'browser-1' }, 5_000);
      queueDetached('browser_click', { browserId: 'browser-2' }, 5_000);
      // Running browser-1's task inside browser-2 would be worse than waiting.
      expect(queue.getNextTask()).toBeUndefined();
      expect(telemetryLog).toHaveBeenCalledTimes(1);
      expect(telemetryLog).toHaveBeenCalledWith('warn', expect.stringContaining('without a browserId'));

      queue.clearAllTasks('cleanup');
    });
  });

  describe('failPendingTasksForBrowser()', () => {
    it('fails the disconnected browser work immediately instead of waiting for timeouts', async () => {
      const poed = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 30_000);
      const survivor = queue.queueTask('browser_click', { browserId: 'browser-2', pageId: 'page-2' }, 30_000);

      queue.failPendingTasksForBrowser('browser-1', 'extension disconnected');

      await expect(poed).rejects.toThrow('extension disconnected');
      expect(queue.pendingCount).toBe(1);

      queue.clearAllTasks('cleanup');
      await expect(survivor).rejects.toThrow('cleanup');
    });

    it('leaves the circuit untouched so a reconnect can resume work', async () => {
      const poed = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 30_000);

      queue.failPendingTasksForBrowser('browser-1', 'extension disconnected');
      await expect(poed).rejects.toThrow('extension disconnected');

      // A disconnect is usually a blip, so the target must not be marked broken.
      const afterReconnect = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      vi.advanceTimersByTime(100);
      await expect(afterReconnect).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
    });
  });

  describe('purgeTargets()', () => {
    it('clears a tripped circuit so a reused target is not refused work', async () => {
      const taskPromise = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      vi.advanceTimersByTime(100);
      await expect(taskPromise).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);

      // Without the purge, this target stays tripped for the daemon's lifetime.
      await expect(
        queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100),
      ).rejects.toBeInstanceOf(ExtensionTargetRecoveringError);

      queue.purgeTargets(['browser-1', 'page-1'], 'Browser "browser-1" closed');

      const afterPurge = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      vi.advanceTimersByTime(100);
      await expect(afterPurge).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
    });

    it('rejects pending tasks belonging to the purged browser', async () => {
      const poed = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 5_000);
      const survivor = queue.queueTask('browser_click', { browserId: 'browser-2', pageId: 'page-9' }, 5_000);

      queue.purgeTargets(['browser-1', 'page-1'], 'Browser "browser-1" closed');

      await expect(poed).rejects.toThrow('Browser "browser-1" closed');
      expect(queue.pendingCount).toBe(1);

      queue.clearAllTasks('cleanup');
      await expect(survivor).rejects.toThrow('cleanup');
    });

    it('drops queued work for the purged browser without touching other browsers', async () => {
      queueDetached('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 5_000);
      queueDetached('browser_click', { browserId: 'browser-2', pageId: 'page-2' }, 5_000);
      expect(queue.queueSize).toBe(2);

      queue.purgeTargets(['browser-1', 'page-1'], 'closed');

      expect(queue.queueSize).toBe(1);
      expect(queue.getNextTask()?.browserId).toBe('browser-2');

      queue.clearAllTasks('cleanup');
    });

    it('does nothing when given no targets', () => {
      queueDetached('browser_click', { browserId: 'browser-1' }, 5_000);

      queue.purgeTargets([], 'noop');

      expect(queue.queueSize).toBe(1);
      queue.clearAllTasks('cleanup');
    });
  });

  describe('clearAllTasks()', () => {
    it('should reject all pending tasks with the given reason', async () => {
      const task1Promise = queue.queueTask('tool1', {});
      const task2Promise = queue.queueTask('tool2', {});

      queue.clearAllTasks('Server shutdown');

      await expect(task1Promise).rejects.toThrow('Server shutdown');
      await expect(task2Promise).rejects.toThrow('Server shutdown');
      expect(queue.queueSize).toBe(0);
      expect(queue.pendingCount).toBe(0);
      expect(queue.pendingByteSize).toBe(0);
    });
  });

  describe('bounds and TTLs', () => {
    it('uses plan-aligned default bounds', () => {
      expect(DEFAULT_MAX_EXTENSION_PENDING_TASKS).toBe(100);
      expect(DEFAULT_MAX_EXTENSION_PENDING_BYTES).toBe(16 * 1024 * 1024);
      expect(DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_RECORDS).toBe(1024);
      expect(DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_BYTES).toBe(1 * 1024 * 1024);
      expect(DEFAULT_EXTENSION_CIRCUIT_CANCEL_TTL_MS).toBe(10 * 60 * 1000);
    });

    it('rejects queue count overflow before enqueue or WebSocket push', async () => {
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({ totalConnections: 0, connections: [] }),
        pushTask: vi.fn().mockReturnValue(true),
        cancelTask: vi.fn().mockReturnValue(true),
      };
      const bounded = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        undefined,
        { maxQueueSize: 2 },
      );

      const p1 = bounded.queueTask('tool1', { browserId: 'browser-1' }, 5_000);
      const p2 = bounded.queueTask('tool2', { browserId: 'browser-2' }, 5_000);

      await expect(bounded.queueTask('tool3', { browserId: 'browser-3' }, 5_000)).rejects.toThrow(/full/i);
      expect(bounded.pendingCount).toBe(2);
      expect(bounded.queueSize).toBe(0);
      expect(webSocketHub.pushTask).toHaveBeenCalledTimes(2);

      bounded.clearAllTasks('cleanup');
      await expect(p1).rejects.toThrow('cleanup');
      await expect(p2).rejects.toThrow('cleanup');
    });

    it('rejects queue byte overflow before enqueue or WebSocket push', async () => {
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({ totalConnections: 0, connections: [] }),
        pushTask: vi.fn().mockReturnValue(false),
        cancelTask: vi.fn().mockReturnValue(true),
      };
      const bounded = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        undefined,
        {
          maxQueueSize: 10,
          maxPendingBytes: 1_000,
        },
      );

      const p1 = bounded.queueTask('tool1', { browserId: 'browser-1', payload: 'a'.repeat(400) }, 5_000);
      const initialBytes = bounded.pendingByteSize;
      expect(initialBytes).toBeGreaterThan(400);

      await expect(
        bounded.queueTask('tool2', { browserId: 'browser-2', payload: 'b'.repeat(700) }, 5_000),
      ).rejects.toThrow(/byte limit/i);

      expect(bounded.pendingCount).toBe(1);
      expect(bounded.queueSize).toBe(1);
      expect(bounded.pendingByteSize).toBe(initialBytes);
      expect(webSocketHub.pushTask).toHaveBeenCalledTimes(1);

      const task = bounded.getNextTask()!;
      bounded.submitResult({ taskId: task.id, success: true });
      await p1;
      expect(bounded.pendingByteSize).toBe(0);
    });

    it('reclaims pendingByteSize on timeout, failPendingTasksForBrowser, and purgeTargets', async () => {
      const timedOut = queue.queueTask('browser_click', { browserId: 'b1', pageId: 'p1', data: 'a'.repeat(200) }, 100);
      expect(queue.pendingByteSize).toBeGreaterThan(200);
      vi.advanceTimersByTime(100);
      await expect(timedOut).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      expect(queue.pendingByteSize).toBe(0);

      const failed = queue.queueTask('browser_click', { browserId: 'b2', pageId: 'p2', data: 'b'.repeat(200) }, 5_000);
      queue.failPendingTasksForBrowser('b2', 'disconnect');
      await expect(failed).rejects.toThrow('disconnect');
      expect(queue.pendingByteSize).toBe(0);

      const purged = queue.queueTask('browser_click', { browserId: 'b3', pageId: 'p3', data: 'c'.repeat(200) }, 5_000);
      queue.purgeTargets(['b3', 'p3'], 'closed');
      await expect(purged).rejects.toThrow('closed');
      expect(queue.pendingByteSize).toBe(0);
    });

    it('expires tripped circuits and cancel records after the 10m TTL', async () => {
      vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({ totalConnections: 0, connections: [] }),
        pushTask: vi.fn().mockReturnValue(true),
        cancelTask: vi.fn().mockReturnValue(true),
      };
      const bounded = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        undefined,
        {
          circuitCancelTtlMs: 10 * 60 * 1000,
        },
      );

      const first = bounded.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      vi.advanceTimersByTime(100);
      await expect(first).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      expect(bounded.circuitRecordCount).toBe(1);
      expect(bounded.cancelRecordCount).toBe(1);

      vi.advanceTimersByTime(9 * 60 * 1000);
      await expect(
        bounded.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100),
      ).rejects.toBeInstanceOf(ExtensionTargetRecoveringError);

      vi.advanceTimersByTime(60 * 1000);
      expect(bounded.circuitRecordCount).toBe(0);
      expect(bounded.cancelRecordCount).toBe(0);

      const afterTtl = bounded.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      const pushed = webSocketHub.pushTask.mock.calls.at(-1)?.[1] as { payload?: { taskId?: string } } | undefined;
      bounded.submitResult({ taskId: pushed?.payload?.taskId ?? '', success: true });
      await expect(afterTtl).resolves.toMatchObject({ success: true });
    });

    it('bounds combined circuit and cancel records by count and byte limits', async () => {
      vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));
      const webSocketHub = {
        getStats: vi.fn().mockReturnValue({ totalConnections: 0, connections: [] }),
        pushTask: vi.fn().mockReturnValue(true),
        cancelTask: vi.fn().mockReturnValue(true),
      };
      const countBounded = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        undefined,
        {
          maxCircuitCancelRecords: 3,
        },
      );

      for (let i = 1; i <= 4; i++) {
        const p = countBounded.queueTask('browser_click', { browserId: `b-${i}`, pageId: `p-${i}` }, 50);
        vi.advanceTimersByTime(50);
        await expect(p).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      }
      expect(countBounded.circuitRecordCount + countBounded.cancelRecordCount).toBeLessThanOrEqual(3);

      const byteBounded = new ExtensionTaskQueue(
        webSocketHub as never,
        { getActiveTraceContext: () => ({}) } as never,
        undefined,
        {
          maxCircuitCancelRecords: 100,
          maxCircuitCancelBytes: 220,
        },
      );
      for (let i = 1; i <= 6; i++) {
        const p = byteBounded.queueTask(
          'browser_click',
          { browserId: `browser-${i}`, pageId: `page-${'x'.repeat(20)}-${i}` },
          50,
        );
        vi.advanceTimersByTime(50);
        await expect(p).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      }
      expect(byteBounded.circuitRecordCount + byteBounded.cancelRecordCount).toBeLessThan(12);
    });

    it('clears matching cancel records on purgeTargets without touching unrelated targets', async () => {
      const p1 = queue.queueTask('browser_click', { browserId: 'browser-1', pageId: 'page-1' }, 100);
      const p2 = queue.queueTask('browser_click', { browserId: 'browser-2', pageId: 'page-2' }, 100);
      vi.advanceTimersByTime(100);
      await expect(p1).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      await expect(p2).rejects.toBeInstanceOf(ExtensionTaskTimeoutError);
      expect(queue.cancelRecordCount).toBe(2);

      queue.purgeTargets(['browser-1', 'page-1'], 'closed');
      expect(queue.cancelRecordCount).toBe(1);
      expect(queue.circuitRecordCount).toBe(1);
    });
  });
});
