/**
 * Extension HTTP Client
 *
 * DESIGN PATTERNS:
 * - HTTP client pattern for server communication
 * - Polling pattern for task retrieval
 * - Promise-based async operations
 *
 * CODING STANDARDS:
 * - Use fetch API for HTTP requests
 * - Implement proper error handling
 * - Track connection state
 *
 * AVOID:
 * - Blocking operations
 * - Missing error handling
 */

import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { LinkRejectedError } from '../../dataTypes/LinkRejectedError.js';
import { getLinkToken, isLinkRejected, joinUrl, LINK_REJECTED_MESSAGE, linkHeaders } from '../utils/serverLink.js';

export interface ServerTask {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  telemetry?: {
    traceId?: string;
    parentSpanId?: string;
  };
}

export interface TaskResult {
  taskId: string;
  success: boolean;
  result?: {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
  error?: string;
}

export interface ConnectionStatus {
  connected: boolean;
  serverUrl: string;
  lastPollAt?: Date;
  lastError?: string;
}

/**
 * Session registration request
 */
export interface SessionRegistrationRequest {
  browserId: string;
  tabId?: number;
  url?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Session registration response
 */
export interface SessionRegistrationResponse {
  success: boolean;
  session?: {
    id: string;
    browserId: string;
    controlMode: string;
    createdAt: string;
  };
  error?: string;
}

/**
 * Heartbeat request
 */
export interface HeartbeatRequest {
  sessionId: string;
  tabId?: number;
  url?: string;
  state?: Record<string, unknown>;
}

/**
 * Heartbeat response
 */
export interface HeartbeatResponse {
  success: boolean;
  session?: {
    id: string;
    controlMode: string;
    handoffRequested: boolean;
    lastHeartbeatAt: string;
  };
  error?: string;
}

export interface TabMappedRequest {
  pageId: string;
  tabId: number;
}

export class ExtensionHttpClient {
  private serverUrl: string;
  private connected = false;
  private lastPollAt?: Date;
  private lastError?: string;

  constructor(serverUrl = 'http://localhost:3200') {
    this.serverUrl = serverUrl;
  }

  /** JSON request to a path under the server URL, carrying the link token. */
  private async request(path: string, init: RequestInit): Promise<Response> {
    const serverUrl = this.serverUrl;
    const token = await getLinkToken();
    const method = (init.method ?? 'GET').toUpperCase() as
      | 'GET'
      | 'POST'
      | 'PUT'
      | 'PATCH'
      | 'DELETE'
      | 'HEAD'
      | 'OPTIONS';
    const response = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const base = HttpClientRequest.make(method)(joinUrl(serverUrl, path)).pipe(
          HttpClientRequest.setHeaders(linkHeaders(token, { 'Content-Type': 'application/json' })),
        );
        const req =
          typeof init.body === 'string' ? HttpClientRequest.bodyText(base, init.body, 'application/json') : base;
        const res = yield* client.execute(req);
        if (isLinkRejected(res.status)) {
          return { status: res.status, rejected: true as const, body: '' };
        }
        const body = yield* res.text;
        return { status: res.status, rejected: false as const, body };
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
      init.signal ? { signal: init.signal } : undefined,
    ).catch((error: unknown) => {
      if (error instanceof Error && 'cause' in error && error.cause instanceof Error) {
        throw error.cause;
      }
      throw error;
    });
    if (response.rejected) {
      await Effect.runPromise(Effect.logError(`[ExtensionHttpClient] ${LINK_REJECTED_MESSAGE}`));
      throw new LinkRejectedError();
    }
    return new Response(response.body, { status: response.status });
  }

  /**
   * Update the server URL
   */
  setServerUrl(url: string): void {
    this.serverUrl = url;
  }

  /**
   * Get current server URL
   */
  getServerUrl(): string {
    return this.serverUrl;
  }

  /**
   * Poll for the next task from the server
   */
  async pollForTask(browserId?: string): Promise<ServerTask | null> {
    try {
      // Identifying ourselves lets the server route tasks; without it the server
      // can only hand out work that is not bound to a particular browser.
      const query = browserId ? `?browserId=${encodeURIComponent(browserId)}` : '';
      const response = await this.request(`/extension/tasks${query}`, {
        method: 'GET',
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      this.connected = true;
      this.lastPollAt = new Date();
      this.lastError = undefined;

      const data: { task?: ServerTask | null } = await response.json();
      return data.task || null;
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /**
   * Submit task result back to the server
   */
  async submitResult(result: TaskResult): Promise<boolean> {
    try {
      const response = await this.request(`/extension/result`, {
        method: 'POST',
        body: JSON.stringify(result),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
      }

      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /**
   * Check server connection status
   */
  async checkStatus(): Promise<ConnectionStatus> {
    try {
      const response = await this.request(`/extension/status`, {
        method: 'GET',
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      this.connected = true;
      this.lastError = undefined;

      return {
        connected: true,
        serverUrl: this.serverUrl,
        lastPollAt: this.lastPollAt,
      };
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : String(error);

      return {
        connected: false,
        serverUrl: this.serverUrl,
        lastError: this.lastError,
      };
    }
  }

  /**
   * Get current connection status
   */
  getConnectionStatus(): ConnectionStatus {
    return {
      connected: this.connected,
      serverUrl: this.serverUrl,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
    };
  }

  /**
   * Mark as disconnected
   */
  disconnect(): void {
    this.connected = false;
  }

  /**
   * Register a session with the server
   */
  async registerSession(request: SessionRegistrationRequest): Promise<SessionRegistrationResponse> {
    try {
      const response = await this.request(`/extension/register`, {
        method: 'POST',
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          success: false,
          error: errorData.error || `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      this.connected = true;
      this.lastError = undefined;

      return await response.json();
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: this.lastError,
      };
    }
  }

  /**
   * Send heartbeat to keep session alive
   */
  async sendHeartbeat(request: HeartbeatRequest): Promise<HeartbeatResponse> {
    try {
      const response = await this.request(`/extension/heartbeat`, {
        method: 'POST',
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          success: false,
          error: errorData.error || `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      return await response.json();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: this.lastError,
      };
    }
  }

  async sendTabMapped(request: TabMappedRequest): Promise<{ success: boolean; error?: string }> {
    try {
      const response = await this.request(`/extension/tab-mapped`, {
        method: 'POST',
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          success: false,
          error: errorData.error || `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      return { success: true };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: this.lastError,
      };
    }
  }

  /**
   * Request handoff to AI control
   */
  async requestHandoff(
    sessionId: string,
    reason?: string,
    pageState?: { url: string; title?: string; snapshot?: string },
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const response = await this.request(`/extension/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          reason,
          pageState,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return {
          success: false,
          error: errorData.error || `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
