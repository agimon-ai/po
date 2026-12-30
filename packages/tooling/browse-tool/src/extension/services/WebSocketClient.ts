/**
 * WebSocket Client for Extension Communication
 *
 * DESIGN PATTERNS:
 * - WebSocket client with automatic reconnection
 * - Observer pattern for message events
 * - Promise-based async operations
 *
 * CODING STANDARDS:
 * - Use native WebSocket API
 * - Implement proper reconnection logic
 * - Track connection state
 *
 * AVOID:
 * - Blocking operations
 * - Missing error handling
 * - Memory leaks from unclosed connections
 */

import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import {
  type ExtensionMessage,
  parseServerMessage,
  type TaskCancel,
  type TaskPush,
  type TaskResultContent,
} from '../../protocol/extension-messages.js';
import {
  getLinkToken,
  isLinkRejected,
  joinUrl,
  LINK_REJECTED_MESSAGE,
  LINK_TOKEN_PARAM,
  linkHeaders,
} from '../utils/serverLink.js';

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
const PING_INTERVAL_MS = 30000;
/** Bound on how long connect() waits before giving up on a silent socket. */
const CONNECT_TIMEOUT_MS = 10000;

export type WebSocketStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WebSocketClientEvents {
  onConnected?: (sessionId: string, controlMode: string) => void;
  onDisconnected?: () => void;
  onTaskReceived?: (task: TaskPush) => void;
  onTaskCancelled?: (task: TaskCancel) => void;
  onPageCreated?: (pageId: string, browserId: string, url?: string) => void;
  onPageRemoved?: (pageId: string) => void;
  onError?: (error: Error) => void;
}

export class WebSocketClient {
  private ws: WebSocket | null = null;
  private serverUrl: string;
  private browserId: string;
  private status: WebSocketStatus = 'disconnected';
  private sessionId?: string;
  private controlMode?: string;
  private reconnectAttempts = 0;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private rejectPendingConnect: ((error: Error) => void) | null = null;
  private events: WebSocketClientEvents = {};

  constructor(serverUrl = 'http://localhost:3200', browserId?: string) {
    this.serverUrl = serverUrl;
    this.browserId = browserId ?? `browser-${Date.now()}`;
  }

  setEventHandlers(events: WebSocketClientEvents): void {
    this.events = events;
  }

  async connect(): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const attemptGeneration = ++this.generation;
    this.status = 'connecting';

    const token = await getLinkToken();
    if (this.generation !== attemptGeneration) {
      throw new Error('WebSocket connection cancelled');
    }

    const wsUrl = this.buildWebSocketUrl(token);

    return Effect.runPromise(
      Effect.callback<void, { readonly _tag: 'WebSocketConnectError'; readonly error: unknown }>((resume) => {
        // A socket can close during CONNECTING without ever firing 'error', which
        // would leave this pending forever and hang the caller.
        let settled = false;
        let socket: WebSocket | null = null;

        const cancelPendingConnect = (error: Error): void => {
          settle(() => resume(Effect.fail({ _tag: 'WebSocketConnectError', error })));
        };

        const settle = (outcome: () => void): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(connectTimeout);
          if (this.rejectPendingConnect === cancelPendingConnect) {
            this.rejectPendingConnect = null;
          }
          outcome();
        };

        this.rejectPendingConnect = cancelPendingConnect;

        const connectTimeout = setTimeout(() => {
          if (settled) {
            return;
          }
          if (socket) {
            this.closeSocket(socket);
          }
          if (this.generation === attemptGeneration && this.ws === socket) {
            this.ws = null;
            this.status = 'disconnected';
          }
          settle(() =>
            resume(
              Effect.fail({
                _tag: 'WebSocketConnectError',
                error: new Error(`WebSocket connection to ${wsUrl} timed out`),
              }),
            ),
          );
        }, CONNECT_TIMEOUT_MS);

        try {
          socket = new WebSocket(wsUrl);
          this.ws = socket;

          socket.onopen = () => {
            if (!socket || !this.isCurrentSocket(attemptGeneration, socket)) {
              this.closeSocket(socket);
              settle(() =>
                resume(
                  Effect.fail({ _tag: 'WebSocketConnectError', error: new Error('WebSocket connection superseded') }),
                ),
              );
              return;
            }
            this.status = 'connected';
            this.reconnectAttempts = 0;
            this.startPing();
            this.registerSession();
            settle(() => resume(Effect.void));
          };

          socket.onmessage = (event) => {
            if (!socket || !this.isCurrentSocket(attemptGeneration, socket)) {
              return;
            }
            this.handleMessage(event.data);
          };

          socket.onclose = () => {
            if (!socket || !this.isCurrentSocket(attemptGeneration, socket)) {
              settle(() =>
                resume(
                  Effect.fail({
                    _tag: 'WebSocketConnectError',
                    error: new Error('WebSocket closed before it was established'),
                  }),
                ),
              );
              return;
            }
            settle(() =>
              resume(
                Effect.fail({
                  _tag: 'WebSocketConnectError',
                  error: new Error('WebSocket closed before it was established'),
                }),
              ),
            );
            this.handleDisconnect(attemptGeneration, socket);
          };

          socket.onerror = () => {
            if (!socket || !this.isCurrentSocket(attemptGeneration, socket)) {
              return;
            }
            const error = new Error('WebSocket error');
            this.events.onError?.(error);
            if (this.status === 'connecting') {
              settle(() => resume(Effect.fail({ _tag: 'WebSocketConnectError', error })));
            }
          };
        } catch (error) {
          if (this.generation === attemptGeneration && this.ws === socket) {
            this.closeSocket(socket);
            this.ws = null;
            this.status = 'disconnected';
          }
          settle(() => resume(Effect.fail({ _tag: 'WebSocketConnectError', error })));
        }

        return Effect.sync(() => {
          clearTimeout(connectTimeout);
          if (this.rejectPendingConnect === cancelPendingConnect) {
            this.rejectPendingConnect = null;
          }
        });
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });
  }

  disconnect(): void {
    this.generation += 1;
    const cancel = this.rejectPendingConnect;
    this.rejectPendingConnect = null;
    cancel?.(new Error('WebSocket disconnected'));

    this.stopPing();
    this.clearReconnectTimeout();

    const socket = this.ws;
    this.ws = null;
    this.closeSocket(socket);

    this.status = 'disconnected';
    this.sessionId = undefined;
    this.controlMode = undefined;
    this.events.onDisconnected?.();
  }

  private isCurrentSocket(attemptGeneration: number, socket: WebSocket): boolean {
    return this.generation === attemptGeneration && this.ws === socket;
  }

  private closeSocket(socket: WebSocket | null): void {
    if (!socket) {
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch (cause) {
      this.events.onError?.(new Error('WebSocket close failed', { cause }));
    }
  }

  /** WebSocket URL under the server base path, with the link token as `?t=`. */
  buildWebSocketUrl(token?: string): string {
    const url = new URL(joinUrl(this.serverUrl, `/ws/extension/${encodeURIComponent(this.browserId)}`));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (token) url.searchParams.set(LINK_TOKEN_PARAM, token);
    return url.toString();
  }

  /**
   * Browsers hide a refused handshake's status, so ask over HTTP whether the
   * server still accepts this link before retrying.
   */
  private async isRejected(): Promise<boolean> {
    try {
      const serverUrl = this.serverUrl;
      const token = await getLinkToken();
      return await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.get(joinUrl(serverUrl, '/extension/status')).pipe(
              HttpClientRequest.setHeaders(linkHeaders(token)),
            ),
          );
          return isLinkRejected(response.status);
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
      );
    } catch {
      // Unreachable is not rejected; keep retrying.
      return false;
    }
  }

  private registerSession(): void {
    const message: ExtensionMessage = {
      type: 'session:register',
      id: crypto.randomUUID(),
      payload: {
        browserId: this.browserId,
      },
    };

    this.send(message);
  }

  private handleMessage(data: string): void {
    try {
      const parsed = JSON.parse(data);
      const message = parseServerMessage(parsed);

      switch (message.type) {
        case 'session:ack':
          this.sessionId = message.payload.sessionId;
          this.controlMode = message.payload.controlMode;
          this.events.onConnected?.(this.sessionId, this.controlMode);
          break;

        case 'task:push':
          this.events.onTaskReceived?.(message);
          break;

        case 'task:cancel':
          this.events.onTaskCancelled?.(message);
          break;

        case 'page:created':
          this.events.onPageCreated?.(message.payload.pageId, message.payload.browserId, message.payload.url);
          break;

        case 'page:removed':
          this.events.onPageRemoved?.(message.payload.pageId);
          break;

        case 'pong':
          break;

        case 'error':
          this.events.onError?.(new Error(message.payload.message));
          break;
      }
    } catch (cause) {
      // Do not surface message contents in the connection status.
      this.events.onError?.(new Error('WebSocket message processing failed', { cause }));
    }
  }

  private handleDisconnect(expectedGeneration?: number, expectedSocket?: WebSocket): void {
    if (expectedGeneration !== undefined && this.generation !== expectedGeneration) {
      return;
    }
    if (expectedSocket !== undefined && this.ws !== expectedSocket) {
      return;
    }

    this.stopPing();
    this.ws = null;

    if (this.status !== 'disconnected') {
      this.status = 'reconnecting';
      this.events.onDisconnected?.();
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimeout();

    const scheduledGeneration = this.generation;
    const backoff = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_DELAY_MS);
    // Jitter keeps many extensions from reconnecting in lockstep after a daemon restart.
    const delay = backoff * (0.75 + Math.random() * 0.5);

    this.reconnectTimeout = setTimeout(() => {
      if (this.generation !== scheduledGeneration || this.status === 'disconnected') {
        return;
      }
      this.reconnectTimeout = null;
      this.reconnectAttempts++;
      void this.isRejected().then((rejected) => {
        if (this.generation !== scheduledGeneration || this.status === 'disconnected') {
          return;
        }
        if (rejected) {
          this.disconnect();
          this.events.onError?.(new Error(LINK_REJECTED_MESSAGE));
          return;
        }
        const reconnect = this.connect();
        const attemptGeneration = this.generation;
        reconnect.catch((cause: unknown) => {
          if (this.generation === attemptGeneration) {
            this.events.onError?.(new Error('WebSocket reconnect failed', { cause }));
          }
        });
      });
    }, delay);
  }

  private clearReconnectTimeout(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  private startPing(): void {
    this.stopPing();

    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: 'ping' });
      }
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private send(message: ExtensionMessage | { type: 'ping' }): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch (cause) {
      this.events.onError?.(new Error('WebSocket send failed', { cause }));
      return false;
    }
  }

  submitTaskResult(taskId: string, success: boolean, result?: TaskResultContent, error?: string): boolean {
    const message: ExtensionMessage = {
      type: 'task:result',
      payload: {
        taskId,
        success,
        result,
        error,
      },
    };

    return this.send(message);
  }

  notifyTabMapped(pageId: string, tabId: number): boolean {
    const message: ExtensionMessage = {
      type: 'tab:mapped',
      payload: { pageId, tabId },
    };

    return this.send(message);
  }

  sendHeartbeat(tabId?: number, url?: string): boolean {
    if (!this.sessionId) {
      return false;
    }

    const message: ExtensionMessage = {
      type: 'heartbeat',
      payload: {
        sessionId: this.sessionId,
        tabId,
        url,
      },
    };

    return this.send(message);
  }

  getStatus(): WebSocketStatus {
    return this.status;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  getControlMode(): string | undefined {
    return this.controlMode;
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  setServerUrl(url: string): void {
    this.serverUrl = url;
  }

  setBrowserId(browserId: string): void {
    this.browserId = browserId;
  }
}

export const webSocketClient = new WebSocketClient();
