import { Effect } from 'effect';
/**
 * Extension Task Queue Service
 *
 * DESIGN PATTERNS:
 * - Service Layer Pattern for encapsulating task queue logic
 * - Promise-based async flow for task result waiting
 * - Observer pattern for connection status tracking
 *
 * CODING STANDARDS:
 * - Use typed interfaces for tasks and results
 * - Implement timeout handling for reliability
 * - Use Maps for efficient task lookup
 *
 * AVOID:
 * - Unbounded queues (implement limits)
 * - Missing timeout cleanup
 * - Memory leaks from unresolved promises
 */

import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';

const textEncoder = new TextEncoder();
import { ExtensionTargetRecoveringError, ExtensionTaskTimeoutError } from '../dataTypes/extensionTaskErrors.js';
import type { TaskPush, TaskTelemetryContext } from '../protocol/extension-messages.js';
import type { IPageRegistry } from './PageRegistry.js';
import type { ITelemetryService } from './TelemetryService.js';
import type { WebSocketHub } from './WebSocketHub.js';

const DEFAULT_EXTENSION_TASK_TIMEOUT_MS = 30_000;

export const DEFAULT_MAX_EXTENSION_PENDING_TASKS = 100;
export const DEFAULT_MAX_EXTENSION_PENDING_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_RECORDS = 1024;
export const DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_BYTES = 1 * 1024 * 1024;
export const DEFAULT_EXTENSION_CIRCUIT_CANCEL_TTL_MS = 10 * 60 * 1000;

export interface ExtensionTaskQueueOptions {
  maxQueueSize?: number;
  maxPendingBytes?: number;
  maxCircuitCancelRecords?: number;
  maxCircuitCancelBytes?: number;
  circuitCancelTtlMs?: number;
}

/**
 * Task representing an MCP tool execution request
 */
export interface ExtensionTask {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  createdAt: Date;
  timeoutMs: number;
  browserId?: string;
  pageId?: string;
  telemetry?: TaskTelemetryContext;
}

/**
 * Result from extension tool execution
 */
export interface ExtensionTaskResult {
  taskId: string;
  success: boolean;
  result?: {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
  error?: string;
}

/**
 * Connection status for extension
 */
export interface ExtensionConnectionStatus {
  connected: boolean;
  lastPollAt?: Date;
  lastResultAt?: Date;
  pendingTasks: number;
}

interface PendingTask {
  task: ExtensionTask;
  bytes: number;
  resolve: (result: ExtensionTaskResult) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

interface CircuitRecord {
  createdAt: number;
  bytes: number;
}

interface CancelRecord {
  browserId?: string;
  targetKey?: string;
  reason: string;
  createdAt: number;
  bytes: number;
}

function estimateValueBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (value === null || value === undefined) {
    return 4;
  }
  if (typeof value === 'string') {
    return textEncoder.encode(value).byteLength + 2;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return 8;
  }
  if (typeof value === 'bigint') {
    return textEncoder.encode(value.toString()).byteLength + 2;
  }
  if (value instanceof Date) {
    return 26;
  }
  if (typeof value !== 'object') {
    return 8;
  }
  if (seen.has(value)) {
    return 16;
  }
  try {
    return textEncoder.encode(JSON.stringify(value)).byteLength;
  } catch {
    seen.add(value);
    if (Array.isArray(value)) {
      let bytes = 2;
      for (const item of value) {
        bytes += estimateValueBytes(item, seen) + 1;
      }
      return bytes;
    }
    let bytes = 2;
    for (const [key, entry] of Object.entries(value)) {
      bytes += textEncoder.encode(key).byteLength + 4 + estimateValueBytes(entry, seen);
    }
    return bytes;
  }
}

export class ExtensionTaskQueue {
  private readonly recoveryTools = new Set(['browser_close_page', 'browser_handle_dialog', 'browser_reload']);
  private pendingTasks = new Map<string, PendingTask>();
  private pendingBytes = 0;
  private taskQueue: ExtensionTask[] = [];
  private lastPollAt?: Date;
  private lastResultAt?: Date;
  private readonly maxQueueSize: number;
  private readonly maxPendingBytes: number;
  private readonly maxCircuitCancelRecords: number;
  private readonly maxCircuitCancelBytes: number;
  private readonly circuitCancelTtlMs: number;
  private readonly defaultTimeoutMs = Math.min(DEFAULT_TOOL_TIMEOUT_MS, DEFAULT_EXTENSION_TASK_TIMEOUT_MS);
  private targetCircuits = new Map<string, CircuitRecord>();
  private circuitBytes = 0;
  private cancelRecords = new Map<string, CancelRecord>();
  private cancelBytes = 0;
  /** Guards the deprecation notice so it is logged once, not once per poll. */
  private warnedAboutUnscopedPolling = false;

  constructor(
    private webSocketHub: WebSocketHub | undefined,
    private telemetry: ITelemetryService,
    private pageRegistry?: IPageRegistry,
    options: ExtensionTaskQueueOptions = {},
  ) {
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_EXTENSION_PENDING_TASKS;
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_EXTENSION_PENDING_BYTES;
    this.maxCircuitCancelRecords = options.maxCircuitCancelRecords ?? DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_RECORDS;
    this.maxCircuitCancelBytes = options.maxCircuitCancelBytes ?? DEFAULT_MAX_EXTENSION_CIRCUIT_CANCEL_BYTES;
    this.circuitCancelTtlMs = options.circuitCancelTtlMs ?? DEFAULT_EXTENSION_CIRCUIT_CANCEL_TTL_MS;
  }

  /**
   * Queue a task for extension execution and wait for result.
   * Extracts browserId from args if not provided.
   * If WebSocket is available, pushes directly via WebSocket.
   * Otherwise falls back to HTTP polling queue.
   */
  async queueTask(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number = this.defaultTimeoutMs,
    browserId?: string,
  ): Promise<ExtensionTaskResult> {
    this.pruneExpiredRecords();

    if (this.pendingTasks.size >= this.maxQueueSize) {
      throw new Error(`Task queue full (max ${this.maxQueueSize} tasks)`);
    }

    const pageId = typeof args.pageId === 'string' ? args.pageId : undefined;
    const effectiveBrowserId =
      browserId ?? (args.browserId as string | undefined) ?? this.resolveBrowserIdFromPage(pageId);
    const fallbackBrowserId = effectiveBrowserId ? undefined : this.resolveSingleConnectionBrowserId();
    const targetKey = pageId ?? effectiveBrowserId ?? fallbackBrowserId;
    if (targetKey && this.targetCircuits.has(targetKey) && !this.recoveryTools.has(tool)) {
      throw new ExtensionTargetRecoveringError({ targetKey });
    }

    const task: ExtensionTask = {
      id: crypto.randomUUID(),
      tool,
      arguments: args,
      createdAt: new Date(),
      timeoutMs,
      browserId: effectiveBrowserId ?? fallbackBrowserId,
      pageId,
      telemetry: this.getTaskTelemetryContext(),
    };

    const taskBytes = estimateValueBytes(task);
    if (this.pendingBytes + taskBytes > this.maxPendingBytes) {
      throw new Error(`Task queue byte limit exceeded (max ${this.maxPendingBytes} bytes)`);
    }

    return Effect.runPromise(
      Effect.callback<ExtensionTaskResult, { readonly _tag: 'TaskError'; readonly error: unknown }>((resume) => {
        const timeoutId = setTimeout(() => {
          const timedOutPending = this.pendingTasks.get(task.id);
          if (timedOutPending) {
            this.pendingTasks.delete(task.id);
            this.pendingBytes = Math.max(0, this.pendingBytes - timedOutPending.bytes);
          }
          const queueIndex = this.taskQueue.findIndex((t) => t.id === task.id);
          if (queueIndex !== -1) {
            this.taskQueue.splice(queueIndex, 1);
          }
          if (targetKey) {
            this.recordTargetCircuit(targetKey);
            this.rejectPendingTasksForTarget(targetKey, task.id);
          }
          const targetBrowserId = effectiveBrowserId ?? fallbackBrowserId;
          if (targetBrowserId) {
            const reason = `Timed out after ${timeoutMs}ms`;
            this.recordCancel(task.id, targetBrowserId, targetKey, reason);
            this.webSocketHub?.cancelTask(targetBrowserId, task.id, reason);
          }
          resume(
            Effect.fail({
              _tag: 'TaskError',
              error: new ExtensionTaskTimeoutError({
                message: `Task ${task.id} timed out after ${timeoutMs}ms. The target requires an explicit recovery tool before regular work can resume.`,
                targetKey,
                retryAfterMs: 0,
              }),
            }),
          );
        }, timeoutMs);

        this.pendingTasks.set(task.id, {
          task,
          bytes: taskBytes,
          resolve: (value) => resume(Effect.succeed(value)),
          reject: (error) => resume(Effect.fail({ _tag: 'TaskError', error })),
          timeoutId,
        });
        this.pendingBytes += taskBytes;

        // Try to push via WebSocket if available
        if (this.webSocketHub) {
          const targetBrowserId = effectiveBrowserId ?? fallbackBrowserId;
          const pushed = targetBrowserId ? this.pushTaskViaWebSocket(task, targetBrowserId) : false;

          if (pushed) {
            return Effect.sync(() => {
              clearTimeout(timeoutId);
              const pending = this.pendingTasks.get(task.id);
              if (pending) {
                this.pendingTasks.delete(task.id);
                this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
              }
            });
          }
        }

        // Fallback to HTTP polling queue
        this.taskQueue.push(task);
        return Effect.sync(() => {
          clearTimeout(timeoutId);
          const pending = this.pendingTasks.get(task.id);
          if (pending) {
            this.pendingTasks.delete(task.id);
            this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
          }
          const queueIndex = this.taskQueue.findIndex((t) => t.id === task.id);
          if (queueIndex !== -1) {
            this.taskQueue.splice(queueIndex, 1);
          }
        });
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });
  }

  /**
   * Push a task directly to the extension via WebSocket.
   * Returns true if successfully pushed, false if no WebSocket connection available.
   */
  private pushTaskViaWebSocket(task: ExtensionTask, browserId: string): boolean {
    if (!this.webSocketHub) {
      return false;
    }

    const taskPush: TaskPush = {
      type: 'task:push',
      id: crypto.randomUUID(),
      payload: {
        taskId: task.id,
        tool: task.tool,
        arguments: task.arguments,
        telemetry: task.telemetry,
      },
    };

    return this.webSocketHub.pushTask(browserId, taskPush);
  }

  /**
   * Hand the next queued task to a polling extension.
   *
   * @param browserId - Which browser is polling. Omitted by extensions built
   *   before per-browser routing existed; see the fallback below.
   */
  getNextTask(browserId?: string): ExtensionTask | undefined {
    this.pruneExpiredRecords();
    this.lastPollAt = new Date();

    if (browserId !== undefined) {
      const index = this.taskQueue.findIndex((task) => task.browserId === browserId || task.browserId === undefined);
      return index === -1 ? undefined : this.taskQueue.splice(index, 1)[0];
    }

    // An unscoped poll cannot say which browser it is. With one browser in play
    // that is unambiguous, but with several, handing over a routed task would
    // run it in the wrong browser — serve only unrouted work instead.
    const routedBrowserIds = new Set(
      this.taskQueue.map((task) => task.browserId).filter((id): id is string => id !== undefined),
    );

    if (routedBrowserIds.size <= 1) {
      return this.taskQueue.shift();
    }

    if (!this.warnedAboutUnscopedPolling) {
      this.warnedAboutUnscopedPolling = true;
      this.telemetry.log(
        'warn',
        '[ExtensionTaskQueue] An extension is polling without a browserId while several browsers have queued work. ' +
          'Update the extension so its tasks can be routed.',
      );
    }

    const index = this.taskQueue.findIndex((task) => task.browserId === undefined);
    return index === -1 ? undefined : this.taskQueue.splice(index, 1)[0];
  }

  /**
   * Fail everything waiting on a browser whose extension has gone away.
   *
   * Circuits are deliberately left alone: a disconnect is usually a reconnect
   * blip, whereas a tripped circuit should only outlive a real close.
   */
  failPendingTasksForBrowser(browserId: string, reason: string): void {
    for (const [id, pending] of this.pendingTasks) {
      if (pending.task.browserId !== browserId) {
        continue;
      }
      clearTimeout(pending.timeoutId);
      this.pendingTasks.delete(id);
      this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
      pending.reject(new Error(reason));
    }

    this.taskQueue = this.taskQueue.filter((task) => task.browserId !== browserId);
  }

  /**
   * Submit result from extension execution
   */
  submitResult(result: ExtensionTaskResult): ExtensionTask | undefined {
    this.pruneExpiredRecords();
    this.lastResultAt = new Date();

    const pending = this.pendingTasks.get(result.taskId);
    if (!pending) {
      return undefined;
    }

    clearTimeout(pending.timeoutId);
    this.pendingTasks.delete(result.taskId);
    this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
    const targetKey = this.getTaskTargetKey(pending.task);
    if (targetKey && this.recoveryTools.has(pending.task.tool) && result.success && result.result?.isError !== true) {
      this.deleteTargetCircuit(targetKey);
    }
    pending.resolve(result);
    return pending.task;
  }

  /**
   * Get connection status.
   * Checks both WebSocket connections and HTTP polling activity.
   */
  getConnectionStatus(): ExtensionConnectionStatus {
    this.pruneExpiredRecords();
    const now = new Date();
    const pollThresholdMs = 5000;

    // Check HTTP polling connection
    const httpConnected = this.lastPollAt ? now.getTime() - this.lastPollAt.getTime() < pollThresholdMs : false;

    // Check WebSocket connections
    const wsConnected = this.webSocketHub ? this.webSocketHub.getStats().totalConnections > 0 : false;

    return {
      connected: httpConnected || wsConnected,
      lastPollAt: this.lastPollAt,
      lastResultAt: this.lastResultAt,
      pendingTasks: this.pendingTasks.size,
    };
  }

  /**
   * Forget everything queued or remembered about targets that no longer exist.
   *
   * A circuit breaker outliving its page or browser is worse than useless: page
   * ids are handed out from a counter, so a future target could inherit a dead
   * one's tripped circuit and be refused work it never failed.
   *
   * @param targetKeys - Browser and page ids being torn down
   * @param reason - Message given to callers waiting on the affected tasks
   */
  purgeTargets(targetKeys: readonly string[], reason: string): void {
    this.pruneExpiredRecords();
    const targets = new Set(targetKeys);
    if (targets.size === 0) {
      return;
    }

    for (const target of targets) {
      this.deleteTargetCircuit(target);
    }

    for (const [taskId, record] of this.cancelRecords) {
      if (
        (record.targetKey !== undefined && targets.has(record.targetKey)) ||
        (record.browserId !== undefined && targets.has(record.browserId))
      ) {
        this.deleteCancelRecord(taskId);
      }
    }

    const affectsTarget = (task: ExtensionTask): boolean =>
      (task.pageId !== undefined && targets.has(task.pageId)) ||
      (task.browserId !== undefined && targets.has(task.browserId));

    for (const [id, pending] of this.pendingTasks) {
      if (!affectsTarget(pending.task)) {
        continue;
      }
      clearTimeout(pending.timeoutId);
      this.pendingTasks.delete(id);
      this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
      pending.reject(new Error(reason));
    }

    this.taskQueue = this.taskQueue.filter((task) => !affectsTarget(task));
  }

  /**
   * Clear all pending tasks with error
   */
  clearAllTasks(reason: string): void {
    this.pruneExpiredRecords();
    for (const [id, pending] of this.pendingTasks) {
      clearTimeout(pending.timeoutId);
      this.pendingTasks.delete(id);
      this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
      pending.reject(new Error(reason));
    }
    this.pendingBytes = 0;
    this.taskQueue.length = 0;
  }

  get queueSize(): number {
    return this.taskQueue.length;
  }

  get pendingCount(): number {
    return this.pendingTasks.size;
  }

  get pendingByteSize(): number {
    return this.pendingBytes;
  }

  get circuitRecordCount(): number {
    this.pruneExpiredRecords();
    return this.targetCircuits.size;
  }

  get cancelRecordCount(): number {
    this.pruneExpiredRecords();
    return this.cancelRecords.size;
  }

  private pruneExpiredRecords(now: number = Date.now()): void {
    for (const [targetKey, record] of this.targetCircuits) {
      if (now - record.createdAt >= this.circuitCancelTtlMs) {
        this.deleteTargetCircuit(targetKey);
      }
    }
    for (const [taskId, record] of this.cancelRecords) {
      if (now - record.createdAt >= this.circuitCancelTtlMs) {
        this.deleteCancelRecord(taskId);
      }
    }
  }

  private recordTargetCircuit(targetKey: string, now: number = Date.now()): void {
    this.pruneExpiredRecords(now);
    this.deleteTargetCircuit(targetKey);

    const bytes = estimateValueBytes({ targetKey, createdAt: now });
    if (bytes > this.maxCircuitCancelBytes) {
      return;
    }

    this.targetCircuits.set(targetKey, { createdAt: now, bytes });
    this.circuitBytes += bytes;
    this.enforceCircuitCancelBudget();
  }

  private deleteTargetCircuit(targetKey: string): void {
    const existing = this.targetCircuits.get(targetKey);
    if (!existing) {
      return;
    }
    this.targetCircuits.delete(targetKey);
    this.circuitBytes = Math.max(0, this.circuitBytes - existing.bytes);
  }

  private recordCancel(
    taskId: string,
    browserId: string | undefined,
    targetKey: string | undefined,
    reason: string,
    now: number = Date.now(),
  ): void {
    this.pruneExpiredRecords(now);
    this.deleteCancelRecord(taskId);

    const bytes = estimateValueBytes({ taskId, browserId, targetKey, reason, createdAt: now });
    if (bytes > this.maxCircuitCancelBytes) {
      return;
    }

    this.cancelRecords.set(taskId, { browserId, targetKey, reason, createdAt: now, bytes });
    this.cancelBytes += bytes;
    this.enforceCircuitCancelBudget();
  }

  private deleteCancelRecord(taskId: string): void {
    const existing = this.cancelRecords.get(taskId);
    if (!existing) {
      return;
    }
    this.cancelRecords.delete(taskId);
    this.cancelBytes = Math.max(0, this.cancelBytes - existing.bytes);
  }

  private enforceCircuitCancelBudget(): void {
    while (
      this.targetCircuits.size + this.cancelRecords.size > this.maxCircuitCancelRecords ||
      this.circuitBytes + this.cancelBytes > this.maxCircuitCancelBytes
    ) {
      const oldestCircuit = this.targetCircuits.entries().next().value as [string, CircuitRecord] | undefined;
      const oldestCancel = this.cancelRecords.entries().next().value as [string, CancelRecord] | undefined;

      if (!oldestCircuit && !oldestCancel) {
        break;
      }

      if (oldestCancel && (!oldestCircuit || oldestCancel[1].createdAt <= oldestCircuit[1].createdAt)) {
        this.deleteCancelRecord(oldestCancel[0]);
      } else if (oldestCircuit) {
        this.deleteTargetCircuit(oldestCircuit[0]);
      }
    }
  }

  private getTaskTelemetryContext(): TaskTelemetryContext | undefined {
    const traceContext = this.telemetry.getActiveTraceContext();
    if (!traceContext.traceId && !traceContext.spanId) {
      return undefined;
    }

    return {
      traceId: traceContext.traceId,
      parentSpanId: traceContext.spanId,
    };
  }

  private resolveBrowserIdFromPage(pageId?: string): string | undefined {
    if (!pageId) {
      return undefined;
    }
    return this.pageRegistry?.get(pageId)?.browserId;
  }

  private rejectPendingTasksForTarget(targetKey: string, timedOutTaskId: string): void {
    for (const [taskId, pending] of this.pendingTasks) {
      if (taskId === timedOutTaskId || this.getTaskTargetKey(pending.task) !== targetKey) {
        continue;
      }

      clearTimeout(pending.timeoutId);
      this.pendingTasks.delete(taskId);
      this.pendingBytes = Math.max(0, this.pendingBytes - pending.bytes);
      const queueIndex = this.taskQueue.findIndex((task) => task.id === taskId);
      if (queueIndex !== -1) {
        this.taskQueue.splice(queueIndex, 1);
      }
      if (pending.task.browserId) {
        const reason = `Target ${targetKey} is recovering from another timed-out task`;
        this.recordCancel(taskId, pending.task.browserId, targetKey, reason);
        this.webSocketHub?.cancelTask(pending.task.browserId, taskId, reason);
      }
      pending.reject(new ExtensionTargetRecoveringError({ targetKey }));
    }
  }

  private getTaskTargetKey(task: ExtensionTask): string | undefined {
    return task.pageId ?? task.browserId;
  }

  private resolveSingleConnectionBrowserId(): string | undefined {
    if (!this.webSocketHub) {
      return undefined;
    }

    const stats = this.webSocketHub.getStats();
    if (stats.totalConnections === 0) {
      return undefined;
    }

    const browserIds = new Set(stats.connections.map((connection) => connection.browserId));
    if (browserIds.size > 1) {
      throw new Error(
        'Ambiguous extension task target: provide browserId or pageId when multiple browsers are connected',
      );
    }

    return stats.connections[0]?.browserId;
  }
}
