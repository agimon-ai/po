/**
 * WebSocketHub Service
 *
 * DESIGN PATTERNS:
 * - Pub/Sub pattern for broadcasting messages to connected clients
 * - Observer pattern for event-driven communication
 * - Service Layer pattern for encapsulating WebSocket management
 *
 * CODING STANDARDS:
 * - Use typed messages with Zod validation
 * - Implement proper connection lifecycle management
 * - Handle errors gracefully with logging
 *
 * AVOID:
 * - Unbounded connections (implement limits)
 * - Memory leaks from stale connections
 * - Blocking operations in message handlers
 */

import type { WSContext } from 'hono/ws';

import type {
  ExtensionMessage,
  PageCreated,
  PageRemoved,
  ServerMessage,
  SessionAck,
  TaskPush,
} from '../protocol/extension-messages.js';
import { safeParseExtensionMessage } from '../protocol/extension-messages.js';
import { browseLog } from '../utils/logger.js';
import type { ITelemetryService } from './TelemetryService.js';

export interface ExtensionConnection {
  id: string;
  ws: WSContext;
  browserId: string;
  sessionId?: string;
  connectedAt: Date;
  lastMessageAt: Date;
  /**
   * Monotonic registration order. Timestamps are too coarse to tell apart a
   * reconnect's old and new sockets, which can be created in the same
   * millisecond, so ordering uses this instead.
   */
  sequence: number;
}

export interface WebSocketHubEvents {
  onSessionRegister?: (connection: ExtensionConnection, message: ExtensionMessage) => void;
  onTaskResult?: (connection: ExtensionConnection, message: ExtensionMessage) => void;
  onTabMapped?: (connection: ExtensionConnection, message: ExtensionMessage) => void;
  onHeartbeat?: (connection: ExtensionConnection, message: ExtensionMessage) => void;
  onDisconnect?: (connection: ExtensionConnection) => void;
}

/** WebSocket readyState for a socket that can still carry messages. */
const WS_READY_STATE_OPEN = 1;

/** How often to look for connections that died without a close frame. */
const LIVENESS_SWEEP_INTERVAL_MS = 30_000;

/**
 * Silence that means a connection is gone. The extension pings every 30s, so
 * this is three missed pings.
 */
const CONNECTION_STALE_AFTER_MS = 90_000;

export class WebSocketHub {
  private connections = new Map<string, ExtensionConnection>();
  private browserConnections = new Map<string, Set<string>>();
  private eventHandlers: WebSocketHubEvents = {};
  private readonly maxConnections = 100;
  private livenessSweepTimer?: ReturnType<typeof setTimeout>;
  private connectionSequence = 0;

  constructor(private readonly logger?: Pick<ITelemetryService, 'log'>) {}
  /**
   * Register event handlers for incoming messages
   */
  setEventHandlers(handlers: WebSocketHubEvents): void {
    this.eventHandlers = handlers;
  }

  /**
   * Add a new WebSocket connection
   */
  addConnection(ws: WSContext, browserId: string): string {
    if (this.connections.size >= this.maxConnections) {
      throw new Error(`Maximum connections (${this.maxConnections}) reached`);
    }

    const connectionId = crypto.randomUUID();
    const connection: ExtensionConnection = {
      id: connectionId,
      ws,
      browserId,
      connectedAt: new Date(),
      lastMessageAt: new Date(),
      sequence: ++this.connectionSequence,
    };

    this.connections.set(connectionId, connection);

    // Track by browserId
    if (!this.browserConnections.has(browserId)) {
      this.browserConnections.set(browserId, new Set());
    }
    this.browserConnections.get(browserId)!.add(connectionId);

    browseLog.debug(`[WebSocketHub] Connection added: ${connectionId} for browser ${browserId}`);
    return connectionId;
  }

  /**
   * Remove a WebSocket connection
   */
  removeConnection(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      return;
    }

    // Remove from the maps before notifying, so a handler asking whether the
    // browser still has a connection gets the post-removal answer.
    const browserConns = this.browserConnections.get(connection.browserId);
    if (browserConns) {
      browserConns.delete(connectionId);
      if (browserConns.size === 0) {
        this.browserConnections.delete(connection.browserId);
      }
    }

    this.connections.delete(connectionId);
    browseLog.debug(`[WebSocketHub] Connection removed: ${connectionId}`);

    this.eventHandlers.onDisconnect?.(connection);
  }

  /**
   * Get a connection by ID
   */
  getConnection(connectionId: string): ExtensionConnection | undefined {
    return this.connections.get(connectionId);
  }

  /**
   * Get all connections for a browser
   */
  getConnectionsByBrowser(browserId: string): ExtensionConnection[] {
    const connectionIds = this.browserConnections.get(browserId);
    if (!connectionIds) {
      return [];
    }

    return Array.from(connectionIds)
      .map((id) => this.connections.get(id))
      .filter((conn): conn is ExtensionConnection => conn !== undefined);
  }

  /**
   * Check if a browser has an active WebSocket connection
   */
  hasConnection(browserId: string): boolean {
    return this.browserConnections.has(browserId) && (this.browserConnections.get(browserId)?.size ?? 0) > 0;
  }

  /**
   * Reassign a connection to a different browserId.
   * Used when an extension connects and needs to be mapped to an existing browser.
   */
  reassignConnection(connectionId: string, newBrowserId: string): boolean {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      return false;
    }

    const oldBrowserId = connection.browserId;
    if (oldBrowserId === newBrowserId) {
      return true;
    }

    // Remove from old browser tracking
    const oldBrowserConns = this.browserConnections.get(oldBrowserId);
    if (oldBrowserConns) {
      oldBrowserConns.delete(connectionId);
      if (oldBrowserConns.size === 0) {
        this.browserConnections.delete(oldBrowserId);
      }
    }

    // Add to new browser tracking
    if (!this.browserConnections.has(newBrowserId)) {
      this.browserConnections.set(newBrowserId, new Set());
    }
    this.browserConnections.get(newBrowserId)!.add(connectionId);

    // Update connection's browserId
    connection.browserId = newBrowserId;

    return true;
  }

  /**
   * Handle incoming message from extension
   */
  handleMessage(connectionId: string, rawData: string | ArrayBuffer): void {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      this.logger?.log('warn', `[WebSocketHub] Message from unknown connection: ${connectionId}`);
      return;
    }

    connection.lastMessageAt = new Date();

    try {
      const data = typeof rawData === 'string' ? rawData : new TextDecoder().decode(rawData);
      const parsed = JSON.parse(data);
      const message = safeParseExtensionMessage(parsed);

      if (!message) {
        this.logger?.log('warn', `[WebSocketHub] Invalid message format from ${connectionId}`, {
          attributes: {
            messageType:
              typeof parsed === 'object' && parsed !== null && 'type' in parsed ? String(parsed.type) : typeof parsed,
          },
        });
        this.sendError(connection, 'Invalid message format');
        return;
      }

      this.routeMessage(connection, message);
    } catch (error) {
      this.logger?.log('error', `[WebSocketHub] Error parsing message from ${connectionId}`, { exception: error });
      this.sendError(connection, 'Failed to parse message');
    }
  }

  /**
   * Route message to appropriate handler
   */
  private routeMessage(connection: ExtensionConnection, message: ExtensionMessage): void {
    switch (message.type) {
      case 'session:register':
        this.eventHandlers.onSessionRegister?.(connection, message);
        break;
      case 'task:result':
        this.eventHandlers.onTaskResult?.(connection, message);
        break;
      case 'tab:mapped':
        this.eventHandlers.onTabMapped?.(connection, message);
        break;
      case 'heartbeat':
        this.eventHandlers.onHeartbeat?.(connection, message);
        break;
      case 'ping':
        this.sendToConnection(connection, { type: 'pong' });
        break;
    }
  }

  /**
   * Send a message to a specific connection
   */
  sendToConnection(connection: ExtensionConnection, message: ServerMessage): boolean {
    // Sending on a closed socket is a silent no-op, so reporting success from
    // `send` alone would strand the message. readyState is the only real signal.
    if (!WebSocketHub.isLive(connection)) {
      return false;
    }

    try {
      connection.ws.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.logger?.log('error', `[WebSocketHub] Failed to send to ${connection.id}`, { exception: error });
      return false;
    }
  }

  /** Whether this connection's socket is still open. */
  private static isLive(connection: ExtensionConnection): boolean {
    return connection.ws.readyState === WS_READY_STATE_OPEN;
  }

  /**
   * Deliver a message to the browser's most recently established live socket,
   * dropping any dead ones found along the way.
   *
   * Newest-first matters after a reconnect: the old socket may not have emitted
   * its close yet, and sending to it would silently lose the message.
   */
  private sendToBrowser(browserId: string, message: ServerMessage): boolean {
    const candidates = this.getConnectionsByBrowser(browserId).sort((a, b) => b.sequence - a.sequence);

    for (const connection of candidates) {
      if (!WebSocketHub.isLive(connection)) {
        this.removeConnection(connection.id);
        continue;
      }

      if (this.sendToConnection(connection, message)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Send error message to connection
   */
  sendError(connection: ExtensionConnection, message: string, code?: string): void {
    this.sendToConnection(connection, {
      type: 'error',
      payload: { message, code },
    });
  }

  /**
   * Push a task to a specific browser's extension
   */
  pushTask(browserId: string, task: TaskPush): boolean {
    const delivered = this.sendToBrowser(browserId, task);
    if (!delivered) {
      // Reporting this honestly is what lets the caller fall back to the HTTP
      // polling queue instead of waiting out the task timeout.
      this.logger?.log('warn', `[WebSocketHub] No live connection for browser ${browserId}`);
    }
    return delivered;
  }

  cancelTask(browserId: string, taskId: string, reason: string): boolean {
    return this.sendToBrowser(browserId, { type: 'task:cancel', payload: { taskId, reason } });
  }

  /**
   * Start dropping connections that stopped responding.
   *
   * A laptop suspend or a crashed extension leaves a socket that never emits a
   * close frame; without this sweep the hub keeps believing it can reach it.
   */
  startLivenessSweep(
    intervalMs: number = LIVENESS_SWEEP_INTERVAL_MS,
    staleAfterMs: number = CONNECTION_STALE_AFTER_MS,
  ): void {
    if (this.livenessSweepTimer) {
      return;
    }

    this.livenessSweepTimer = setInterval(() => {
      this.sweepDeadConnections(staleAfterMs);
    }, intervalMs);
    this.livenessSweepTimer.unref?.();
  }

  stopLivenessSweep(): void {
    if (!this.livenessSweepTimer) {
      return;
    }

    clearInterval(this.livenessSweepTimer);
    this.livenessSweepTimer = undefined;
  }

  private sweepDeadConnections(staleAfterMs: number): void {
    const now = Date.now();

    for (const connection of Array.from(this.connections.values())) {
      const isStale = now - connection.lastMessageAt.getTime() > staleAfterMs;
      if (WebSocketHub.isLive(connection) && !isStale) {
        continue;
      }

      this.logger?.log(
        'warn',
        `[WebSocketHub] Dropping unresponsive connection ${connection.id} for browser ${connection.browserId}`,
      );
      try {
        connection.ws.close();
      } catch {
        // The socket is already gone; removing our bookkeeping is what matters.
      }
      this.removeConnection(connection.id);
    }
  }

  /**
   * Broadcast page created event to all connections for a browser
   */
  broadcastPageCreated(browserId: string, pageId: string, url?: string): void {
    const message: PageCreated = {
      type: 'page:created',
      payload: { pageId, browserId, url },
    };

    const connections = this.getConnectionsByBrowser(browserId);
    for (const connection of connections) {
      this.sendToConnection(connection, message);
    }
  }

  /**
   * Broadcast page removed event to all connections for a browser
   */
  broadcastPageRemoved(browserId: string, pageId: string): void {
    const message: PageRemoved = {
      type: 'page:removed',
      payload: { pageId },
    };

    const connections = this.getConnectionsByBrowser(browserId);
    for (const connection of connections) {
      this.sendToConnection(connection, message);
    }
  }

  /**
   * Send session acknowledgment
   */
  sendSessionAck(connection: ExtensionConnection, messageId: string, sessionId: string, controlMode: string): void {
    connection.sessionId = sessionId;

    const message: SessionAck = {
      type: 'session:ack',
      id: messageId,
      payload: { sessionId, controlMode },
    };

    this.sendToConnection(connection, message);
  }

  /**
   * Get connection statistics
   */
  getStats(): {
    totalConnections: number;
    browserCount: number;
    connections: Array<{ id: string; browserId: string; connectedAt: Date }>;
  } {
    return {
      totalConnections: this.connections.size,
      browserCount: this.browserConnections.size,
      connections: Array.from(this.connections.values()).map((c) => ({
        id: c.id,
        browserId: c.browserId,
        connectedAt: c.connectedAt,
      })),
    };
  }

  /**
   * Close all connections
   */
  closeAll(): void {
    for (const [connectionId, connection] of this.connections) {
      try {
        connection.ws.close();
      } catch {
        // Ignore close errors
      }
      this.removeConnection(connectionId);
    }
  }
}
