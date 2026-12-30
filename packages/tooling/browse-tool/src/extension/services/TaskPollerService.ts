/**
 * Task Poller Service
 *
 * DESIGN PATTERNS:
 * - WebSocket push pattern for real-time task delivery (preferred)
 * - Polling pattern for task retrieval from server (HTTP fallback)
 * - Observer pattern for status updates
 * - Command pattern for task execution
 *
 * CODING STANDARDS:
 * - Prefer WebSocket for real-time communication
 * - Fall back to HTTP polling if WebSocket unavailable
 * - Implement proper cleanup on stop
 *
 * AVOID:
 * - Blocking the event loop
 * - Missing error handling
 * - Memory leaks from intervals/connections
 */

import { LinkRejectedError } from '../../dataTypes/LinkRejectedError.js';
import type { TaskPush } from '../../protocol/extension-messages.js';
import type { CallToolResult } from '../protocol/messages.js';
import { executeToolRequest, type ToolContext } from '../tools/handlers/index.js';
import { ExtensionHttpClient, type ServerTask, type TaskResult } from './ExtensionHttpClient.js';
import { type BrowserTraceContext, extensionTelemetryClient } from './ExtensionTelemetryClient.js';
import { tabRegistry } from './TabRegistry.js';
import { WebSocketClient } from './WebSocketClient.js';

/** Ceiling for the idle poll delay. An idle extension should cost nothing. */
const POLL_INTERVAL_IDLE_MAX_MS = 2_000;
const POLL_BACKOFF_FACTOR = 2;
/** Cap retained cancellation tombstones so a long-lived session cannot grow unboundedly. */
const MAX_CANCELLED_WEBSOCKET_TASKS = 1_024;

export type PollerStatus = 'stopped' | 'polling' | 'executing' | 'error' | 'registering' | 'websocket';

export interface PollerState {
  status: PollerStatus;
  serverUrl: string;
  connected: boolean;
  taskCount: number;
  lastTaskAt?: Date;
  lastError?: string;
  sessionId?: string;
  controlMode?: string;
  handoffRequested?: boolean;
  useWebSocket?: boolean;
}

export class TaskPollerService {
  private static readonly BROWSER_LANE_KEY = 'browser';
  private client: ExtensionHttpClient;
  private wsClient: WebSocketClient | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private currentPollDelayMs = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private status: PollerStatus = 'stopped';
  private taskCount = 0;
  private lastTaskAt?: Date;
  private lastError?: string;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs = 5000;
  private isExecuting = false;
  private sessionId?: string;
  private browserId?: string;
  private controlMode?: string;
  private handoffRequested = false;
  private useWebSocket = false;
  private serverUrl: string;
  private webSocketTaskLanes = new Map<string, Promise<void>>();
  private activeWebSocketTasks = 0;
  private cancelledWebSocketTasks = new Set<string>();
  private generation = 0;

  private toolContext: ToolContext = {
    tabRegistry,
  };

  constructor(serverUrl = 'http://localhost:3200', pollIntervalMs = 100) {
    this.serverUrl = serverUrl;
    this.client = new ExtensionHttpClient(serverUrl);
    this.pollIntervalMs = pollIntervalMs;
  }

  async startWithWebSocket(serverUrl?: string, browserId?: string): Promise<void> {
    this.stop();
    const attemptGeneration = this.generation;

    if (serverUrl) {
      this.serverUrl = serverUrl;
    }
    await extensionTelemetryClient.configure(this.serverUrl);
    if (this.generation !== attemptGeneration) {
      return;
    }

    this.browserId = browserId ?? `browser-${Date.now()}`;
    this.useWebSocket = true;
    this.status = 'registering';
    this.lastError = undefined;

    const wsClient = new WebSocketClient(this.serverUrl, this.browserId);
    this.wsClient = wsClient;
    const isCurrentAttempt = () => this.generation === attemptGeneration && this.wsClient === wsClient;

    wsClient.setEventHandlers({
      onConnected: (sessionId, controlMode) => {
        if (!isCurrentAttempt()) {
          return;
        }
        this.sessionId = sessionId;
        this.controlMode = controlMode;
        this.status = 'websocket';
        // Re-announce known mappings so a restarted daemon or worker agrees on page-to-tab ownership.
        for (const tab of tabRegistry.list()) {
          if (tab.tabId >= 0) wsClient.notifyTabMapped(tab.id, tab.tabId);
        }
      },
      onDisconnected: () => {
        if (!isCurrentAttempt()) {
          return;
        }
        if (this.status !== 'stopped') {
          this.status = 'error';
          this.lastError = 'WebSocket disconnected';
        }
      },
      onTaskReceived: (task) => {
        if (!isCurrentAttempt()) {
          return;
        }
        this.handleWebSocketTask(task);
      },
      onTaskCancelled: (task) => {
        if (!isCurrentAttempt()) {
          return;
        }
        this.recordCancelledWebSocketTask(task.payload.taskId);
      },
      onPageCreated: async (pageId, _browserId, _url) => {
        if (!isCurrentAttempt()) {
          return;
        }
        await this.mapPageToActiveTab(pageId, _url);
      },
      onPageRemoved: (pageId) => {
        if (!isCurrentAttempt()) {
          return;
        }
        tabRegistry.unregisterPage(pageId);
      },
      onError: (error) => {
        if (!isCurrentAttempt()) {
          return;
        }
        this.lastError = error.message;
      },
    });

    try {
      await wsClient.connect();
      if (!isCurrentAttempt()) {
        wsClient.disconnect();
        return;
      }
      void extensionTelemetryClient.log('info', 'extension websocket connected', {
        attributes: {
          'browse_tool.browser.id': this.browserId,
          'browse_tool.server.url': this.serverUrl,
        },
      });
    } catch (error) {
      if (!isCurrentAttempt()) {
        wsClient.disconnect();
        return;
      }
      this.lastError = error instanceof Error ? error.message : String(error);
      this.status = 'error';
      this.useWebSocket = false;
      // A failed connect still leaves a client reconnecting in the background.
      // Left alone it eventually connects and registers a second session
      // alongside the HTTP polling we are about to fall back to.
      wsClient.disconnect();
      this.wsClient = null;
      void extensionTelemetryClient.log('error', 'extension websocket connect failed', {
        attributes: {
          'browse_tool.browser.id': this.browserId,
          'browse_tool.server.url': this.serverUrl,
          'error.message': this.lastError,
        },
      });
      // Fall back to HTTP polling here, where the failure is known, so every
      // caller (bootstrap URL, auto-connect, popup) gets a working channel.
      await this.start(this.serverUrl, this.browserId);
    }
  }

  private handleWebSocketTask(task: TaskPush): void {
    const serverTask: ServerTask = {
      id: task.payload.taskId,
      tool: task.payload.tool,
      arguments: {
        ...(task.payload.arguments as Record<string, unknown>),
        ...(task.payload.telemetry
          ? {
              __browseToolTelemetry: {
                traceId: task.payload.telemetry.traceId,
                parentSpanId: task.payload.telemetry.parentSpanId,
              },
            }
          : {}),
      },
    };

    const laneKey = this.getWebSocketExecutionLane(serverTask);
    const previous = this.webSocketTaskLanes.get(laneKey) ?? Promise.resolve();
    const generation = this.generation;
    const next = previous.then(async () => {
      if (generation !== this.generation) return;
      if (this.cancelledWebSocketTasks.delete(serverTask.id)) {
        return;
      }
      this.activeWebSocketTasks += 1;
      this.status = 'executing';

      try {
        await this.executeTaskWithWebSocket(serverTask);
        this.taskCount++;
        this.lastTaskAt = new Date();
      } finally {
        this.activeWebSocketTasks = Math.max(0, this.activeWebSocketTasks - 1);
        if (this.activeWebSocketTasks === 0 && this.useWebSocket) {
          this.status = this.wsClient?.isConnected() ? 'websocket' : 'error';
        }
      }
    });

    // Observe failures immediately, even if no subsequent task joins this lane.
    const tracked = next
      .catch((error: unknown) => {
        if (generation === this.generation)
          this.lastError = error instanceof Error ? error.message : 'WebSocket task failed';
      })
      .finally(() => {
        if (this.webSocketTaskLanes.get(laneKey) === tracked) {
          this.webSocketTaskLanes.delete(laneKey);
        }
      });

    this.webSocketTaskLanes.set(laneKey, tracked);
  }

  private getWebSocketExecutionLane(task: ServerTask): string {
    const pageId = typeof task.arguments.pageId === 'string' ? task.arguments.pageId : undefined;
    if (!pageId) {
      return TaskPollerService.BROWSER_LANE_KEY;
    }

    const tab = tabRegistry.get(pageId);
    if (!tab || tab.tabId < 0) {
      return TaskPollerService.BROWSER_LANE_KEY;
    }

    if (task.tool === 'browser_handle_dialog') {
      return `recovery:tab:${tab.tabId}`;
    }

    return `tab:${tab.tabId}`;
  }

  private async executeTaskWithWebSocket(task: ServerTask): Promise<void> {
    const result = await this.executeTaskCore(task);

    if (this.cancelledWebSocketTasks.delete(task.id)) {
      return;
    }

    const resultContent = {
      content: result.content.map((c) => ({
        type: c.type,
        text: 'text' in c ? c.text : undefined,
        data: 'data' in c ? c.data : undefined,
        mimeType: 'mimeType' in c ? c.mimeType : undefined,
      })),
      isError: result.isError,
    };

    this.wsClient?.submitTaskResult(task.id, !result.isError, resultContent);
  }

  async start(serverUrl?: string, browserId?: string): Promise<void> {
    this.stop();
    const attemptGeneration = this.generation;

    if (serverUrl) {
      this.serverUrl = serverUrl;
      this.client.setServerUrl(serverUrl);
    }
    await extensionTelemetryClient.configure(this.serverUrl);
    if (this.generation !== attemptGeneration) {
      return;
    }

    this.browserId = browserId ?? `browser-${Date.now()}`;
    this.useWebSocket = false;
    this.status = 'registering';
    this.lastError = undefined;

    const currentUrl = await this.getCurrentTabUrl();
    if (this.generation !== attemptGeneration) {
      return;
    }

    const registrationResult = await this.client.registerSession({
      browserId: this.browserId,
      tabId: tabRegistry.getActive()?.tabId,
      url: currentUrl,
    });
    if (this.generation !== attemptGeneration) {
      return;
    }

    if (!registrationResult.success) {
      this.lastError = registrationResult.error;
      this.status = 'error';
      return;
    }

    this.sessionId = registrationResult.session?.id;
    this.controlMode = registrationResult.session?.controlMode;

    this.status = 'polling';

    this.currentPollDelayMs = this.pollIntervalMs;
    this.scheduleNextPoll();

    this.startHeartbeat();
  }

  /**
   * Reschedules itself instead of using a fixed interval, so an idle extension
   * backs off to POLL_INTERVAL_IDLE_MAX_MS rather than spending the whole
   * session at ten requests a second. A task resets it to the floor, so the
   * responsiveness that matters is unchanged.
   */
  private scheduleNextPoll(): void {
    this.pollTimer = setTimeout(() => {
      this.pollOnce()
        .then((handledTask) => {
          this.currentPollDelayMs = handledTask
            ? this.pollIntervalMs
            : Math.min(this.currentPollDelayMs * POLL_BACKOFF_FACTOR, POLL_INTERVAL_IDLE_MAX_MS);
        })
        .catch((error: unknown) => {
          this.lastError = error instanceof Error ? error.message : 'Polling failed';
          this.currentPollDelayMs = Math.min(this.currentPollDelayMs * POLL_BACKOFF_FACTOR, POLL_INTERVAL_IDLE_MAX_MS);
        })
        .finally(() => {
          // stop() clears the timer, so only reschedule if we are still polling.
          if (this.pollTimer !== null) this.scheduleNextPoll();
        });
    }, this.currentPollDelayMs);
  }

  private startHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }

    const generation = this.generation;
    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat().catch((error: unknown) => {
        if (generation === this.generation)
          this.lastError = error instanceof Error ? error.message : 'Heartbeat failed';
      });
    }, this.heartbeatIntervalMs);
  }

  private async sendHeartbeat(): Promise<void> {
    const heartbeatGeneration = this.generation;
    if (!this.sessionId) {
      return;
    }

    if (this.useWebSocket && this.wsClient) {
      const wsClient = this.wsClient;
      const tabId = tabRegistry.getActive()?.tabId;
      const url = await this.getCurrentTabUrl();
      if (this.generation !== heartbeatGeneration || this.wsClient !== wsClient) {
        return;
      }
      wsClient.sendHeartbeat(tabId, url);
      return;
    }

    const url = await this.getCurrentTabUrl();
    if (this.generation !== heartbeatGeneration || !this.sessionId) {
      return;
    }

    const result = await this.client.sendHeartbeat({
      sessionId: this.sessionId,
      tabId: tabRegistry.getActive()?.tabId,
      url,
    });

    if (this.generation !== heartbeatGeneration) return;
    if (!result.success) {
      this.lastError = result.error ?? 'Heartbeat failed';
      return;
    }
    if (result.session) {
      this.controlMode = result.session.controlMode;
      this.handoffRequested = result.session.handoffRequested;
    }
  }

  private async getCurrentTabUrl(): Promise<string | undefined> {
    try {
      const tabs = await globalThis.chrome.tabs.query({ active: true, currentWindow: true });
      return tabs[0]?.url;
    } catch {
      return undefined;
    }
  }

  private async mapPageToActiveTab(pageId: string, url?: string): Promise<void> {
    try {
      const tabs = await globalThis.chrome.tabs.query({ active: true, currentWindow: true });
      const activeTab = tabs[0];
      if (!activeTab?.id) {
        tabRegistry.registerPage(pageId, url);
        return;
      }

      tabRegistry.mapPageToTab(pageId, activeTab.id);

      if (this.useWebSocket) {
        this.wsClient?.notifyTabMapped(pageId, activeTab.id);
        return;
      }

      await this.client.sendTabMapped({ pageId, tabId: activeTab.id });
    } catch {
      tabRegistry.registerPage(pageId, url);
    }
  }

  private recordCancelledWebSocketTask(taskId: string): void {
    this.cancelledWebSocketTasks.delete(taskId);
    this.cancelledWebSocketTasks.add(taskId);
    while (this.cancelledWebSocketTasks.size > MAX_CANCELLED_WEBSOCKET_TASKS) {
      const oldest = this.cancelledWebSocketTasks.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.cancelledWebSocketTasks.delete(oldest);
    }
  }

  stop(): void {
    this.generation += 1;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.wsClient) {
      this.wsClient.disconnect();
      this.wsClient = null;
    }
    this.status = 'stopped';
    this.sessionId = undefined;
    this.controlMode = undefined;
    this.handoffRequested = false;
    this.useWebSocket = false;
    this.webSocketTaskLanes.clear();
    this.cancelledWebSocketTasks.clear();
    this.activeWebSocketTasks = 0;
    this.client.disconnect();
  }

  /** Returns whether a task was handled, which resets the backoff. */
  private async pollOnce(): Promise<boolean> {
    if (this.isExecuting) {
      return false;
    }

    const pollGeneration = this.generation;

    try {
      const task = await this.client.pollForTask(this.browserId);

      if (this.generation !== pollGeneration || !task) {
        return false;
      }

      if (task.telemetry) {
        task.arguments = {
          ...task.arguments,
          __browseToolTelemetry: {
            traceId: task.telemetry.traceId,
            parentSpanId: task.telemetry.parentSpanId,
          },
        };
      }

      this.isExecuting = true;
      this.status = 'executing';

      await this.executeTask(task);

      if (this.generation !== pollGeneration) {
        this.isExecuting = false;
        return false;
      }

      this.taskCount++;
      this.lastTaskAt = new Date();
      this.status = 'polling';
      this.isExecuting = false;
      return true;
    } catch (error) {
      if (this.generation !== pollGeneration) {
        this.isExecuting = false;
        return false;
      }
      this.isExecuting = false;
      if (error instanceof LinkRejectedError) {
        // The token is gone for good; polling on would only repeat the refusal.
        this.stop();
        this.lastError = error.message;
        return false;
      }
      this.lastError = error instanceof Error ? error.message : String(error);
      this.status = 'error';
      return false;
    }
  }

  private async executeTask(task: ServerTask): Promise<void> {
    const result = await this.executeTaskCore(task);

    const taskResult: TaskResult = {
      taskId: task.id,
      success: !result.isError,
      result: {
        content: result.content.map((c) => ({
          type: c.type,
          text: 'text' in c ? c.text : undefined,
          data: 'data' in c ? c.data : undefined,
          mimeType: 'mimeType' in c ? c.mimeType : undefined,
        })),
        isError: result.isError,
      },
    };

    // pollOnce owns error reporting. Never replay a tool after an uncertain submission.
    await this.client.submitResult(taskResult);
  }

  private async executeTaskCore(task: ServerTask): Promise<CallToolResult> {
    const parentContext = extractTelemetryContext(task.arguments);
    const taskSpan = extensionTelemetryClient.startSpan('browse_tool.extension.task.execute', parentContext, {
      attributes: {
        'browse_tool.task.id': task.id,
        'browse_tool.tool.name': task.tool,
      },
    });

    void extensionTelemetryClient.log('debug', 'extension task execution started', {
      context: taskSpan.context,
      attributes: {
        'browse_tool.task.id': task.id,
        'browse_tool.tool.name': task.tool,
      },
    });

    let result: CallToolResult;

    try {
      const {
        pageId,
        __browseToolTelemetry: _unusedTelemetry,
        ...restArgs
      } = task.arguments as {
        pageId?: string;
        __browseToolTelemetry?: unknown;
      } & Record<string, unknown>;

      result = await executeToolRequest(
        {
          id: task.id,
          type: 'request',
          tool: task.tool,
          arguments: {
            ...restArgs,
            __browseToolTelemetry: {
              traceId: taskSpan.context.traceId,
              spanId: taskSpan.context.spanId,
            },
          },
          pageId,
        },
        this.toolContext,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        content: [
          {
            type: 'text',
            text: `Tool execution error: ${message}`,
          },
        ],
        isError: true,
      };
    }

    void extensionTelemetryClient.log('debug', 'extension task execution completed', {
      context: taskSpan.context,
      attributes: {
        'browse_tool.task.id': task.id,
        'browse_tool.tool.name': task.tool,
        'browse_tool.result.error': Boolean(result.isError),
        ...(result.isError ? { 'error.message': extractResultError(result) ?? 'Extension tool execution failed' } : {}),
      },
    });

    await taskSpan.end(
      result.isError
        ? {
            code: 2,
            message: extractResultError(result) ?? 'Extension tool execution failed',
          }
        : { code: 1 },
    );

    return result;
  }

  getState(): PollerState {
    const connectionStatus = this.client.getConnectionStatus();

    return {
      status: this.status,
      serverUrl: this.serverUrl,
      connected: this.useWebSocket ? (this.wsClient?.isConnected() ?? false) : connectionStatus.connected,
      taskCount: this.taskCount,
      lastTaskAt: this.lastTaskAt,
      lastError: this.lastError || connectionStatus.lastError,
      sessionId: this.sessionId,
      controlMode: this.controlMode,
      handoffRequested: this.handoffRequested,
      useWebSocket: this.useWebSocket,
    };
  }

  setServerUrl(url: string): void {
    this.serverUrl = url;
    this.client.setServerUrl(url);
  }

  isPolling(): boolean {
    return this.pollTimer !== null || (this.useWebSocket && this.wsClient?.isConnected() === true);
  }

  isUsingWebSocket(): boolean {
    return this.useWebSocket;
  }
}

export const taskPollerService = new TaskPollerService();

function extractTelemetryContext(args: Record<string, unknown>): BrowserTraceContext | undefined {
  const telemetry = args.__browseToolTelemetry;
  if (!telemetry || typeof telemetry !== 'object') {
    return undefined;
  }

  const traceId =
    typeof (telemetry as { traceId?: unknown }).traceId === 'string'
      ? (telemetry as { traceId: string }).traceId
      : undefined;
  const spanId =
    typeof (telemetry as { spanId?: unknown }).spanId === 'string'
      ? (telemetry as { spanId: string }).spanId
      : undefined;
  const parentSpanId =
    typeof (telemetry as { parentSpanId?: unknown }).parentSpanId === 'string'
      ? (telemetry as { parentSpanId: string }).parentSpanId
      : undefined;

  if (!traceId) {
    return undefined;
  }

  return {
    traceId,
    spanId: spanId ?? parentSpanId ?? '0000000000000000',
  };
}

function extractResultError(result: CallToolResult): string | undefined {
  if (!result.isError) {
    return undefined;
  }

  const firstContent = result.content[0];
  return firstContent?.type === 'text' ? firstContent.text : undefined;
}
