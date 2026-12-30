/**
 * ExtensionSessionRegistry
 *
 * DESIGN PATTERNS:
 * - Service pattern for session management
 * - Registry pattern for tracking active browser sessions
 * - Observer pattern for session state changes
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Use Map for efficient session lookup
 *
 * AVOID:
 * - Unbounded session storage (implement cleanup)
 * - Missing timeout handling
 * - Memory leaks from uncleared sessions
 */

const textEncoder = new TextEncoder();

export const DEFAULT_MAX_EXTENSION_SESSIONS = 100;
export const DEFAULT_MAX_EXTENSION_SESSION_BYTES = 4 * 1024 * 1024;
export const DEFAULT_STALE_SESSION_THRESHOLD_MS = 60_000;

export interface ExtensionSessionRegistryOptions {
  maxSessions?: number;
  maxBytes?: number;
  staleThresholdMs?: number;
}

/**
 * Session control mode indicating who controls the browser
 */
export type SessionControlMode = 'spec' | 'ai' | 'manual';

/**
 * Extension session representing a connected stealth browser
 */
export interface ExtensionSession {
  /** Unique session ID */
  id: string;
  /** Browser ID from StealthLauncher */
  browserId: string;
  /** Current tab/page ID in the extension */
  tabId?: number;
  /** Current URL */
  currentUrl?: string;
  /** Session creation timestamp */
  createdAt: Date;
  /** Last heartbeat timestamp */
  lastHeartbeatAt: Date;
  /** Current control mode */
  controlMode: SessionControlMode;
  /** Active spec path if running a spec */
  activeSpecPath?: string;
  /** Whether handoff to AI has been requested */
  handoffRequested: boolean;
  /** Metadata from extension */
  metadata?: Record<string, unknown>;
}

/**
 * Session registration request from extension
 */
export interface SessionRegistrationRequest {
  /** Browser ID from launch */
  browserId: string;
  /** Optional tab ID */
  tabId?: number;
  /** Initial URL */
  url?: string;
  /** Extension metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Heartbeat update from extension
 */
export interface SessionHeartbeatRequest {
  /** Session ID */
  sessionId: string;
  /** Current tab ID */
  tabId?: number;
  /** Current URL */
  url?: string;
  /** Additional state */
  state?: Record<string, unknown>;
}

/**
 * Handoff request for AI takeover
 */
export interface HandoffRequest {
  /** Session ID */
  sessionId: string;
  /** Reason for handoff */
  reason?: string;
  /** Current page state snapshot */
  pageState?: {
    url: string;
    title?: string;
    snapshot?: string;
  };
}

export interface IExtensionSessionRegistry {
  register(request: SessionRegistrationRequest): ExtensionSession;
  heartbeat(request: SessionHeartbeatRequest): ExtensionSession | undefined;
  requestHandoff(request: HandoffRequest): ExtensionSession | undefined;
  acknowledgeHandoff(sessionId: string): ExtensionSession | undefined;
  getSession(sessionId: string): ExtensionSession | undefined;
  getSessionByBrowserId(browserId: string): ExtensionSession | undefined;
  listSessions(): ExtensionSession[];
  removeSession(sessionId: string): boolean;
  setControlMode(sessionId: string, mode: SessionControlMode): ExtensionSession | undefined;
  setActiveSpec(sessionId: string, specPath: string | undefined): ExtensionSession | undefined;
  cleanupStaleSessions(maxAgeMs?: number): number;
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

export class ExtensionSessionRegistry implements IExtensionSessionRegistry {
  private sessions = new Map<string, ExtensionSession>();
  private browserIdToSessionId = new Map<string, string>();
  private sessionBytes = new Map<string, number>();
  private totalBytes = 0;
  private readonly defaultStaleThresholdMs: number;
  private readonly maxSessions: number;
  private readonly maxBytes: number;

  constructor(options: ExtensionSessionRegistryOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_EXTENSION_SESSIONS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_EXTENSION_SESSION_BYTES;
    this.defaultStaleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_SESSION_THRESHOLD_MS;
  }

  /**
   * Register a new extension session
   */
  register(request: SessionRegistrationRequest): ExtensionSession {
    this.cleanupStaleSessions();

    const existingSessionId = this.browserIdToSessionId.get(request.browserId);
    const previousBytes = existingSessionId ? (this.sessionBytes.get(existingSessionId) ?? 0) : 0;

    // Unguessable: a session id identifies a connected extension, so a
    // predictable counter would let anything that can reach the daemon address
    // someone else's session.
    const sessionId = `session-${globalThis.crypto.randomUUID()}`;
    const now = new Date();

    const session: ExtensionSession = {
      id: sessionId,
      browserId: request.browserId,
      tabId: request.tabId,
      currentUrl: request.url,
      createdAt: now,
      lastHeartbeatAt: now,
      controlMode: 'manual',
      handoffRequested: false,
      metadata: request.metadata,
    };

    const newBytes = estimateValueBytes(session);
    const projectedCount = this.sessions.size - (existingSessionId ? 1 : 0) + 1;
    const projectedBytes = this.totalBytes - previousBytes + newBytes;

    if (newBytes > this.maxBytes) {
      throw new Error(`Extension session exceeds maximum size (${newBytes} > ${this.maxBytes} bytes)`);
    }
    if (projectedCount > this.maxSessions) {
      throw new Error(`Extension session registry full (max ${this.maxSessions} sessions)`);
    }
    if (projectedBytes > this.maxBytes) {
      throw new Error(`Extension session registry byte limit exceeded (max ${this.maxBytes} bytes)`);
    }

    if (existingSessionId) {
      this.deleteSession(existingSessionId);
    }

    this.sessions.set(sessionId, session);
    this.browserIdToSessionId.set(request.browserId, sessionId);
    this.setSessionBytes(sessionId, newBytes);

    return session;
  }

  /**
   * Update session heartbeat
   */
  heartbeat(request: SessionHeartbeatRequest): ExtensionSession | undefined {
    this.cleanupStaleSessions();

    const session = this.sessions.get(request.sessionId);
    if (!session) {
      return undefined;
    }

    const nextHeartbeatAt = new Date();
    const nextTabId = request.tabId !== undefined ? request.tabId : session.tabId;
    const nextUrl = request.url !== undefined ? request.url : session.currentUrl;
    const nextMetadata = request.state ? { ...session.metadata, ...request.state } : session.metadata;

    const candidate: ExtensionSession = {
      ...session,
      lastHeartbeatAt: nextHeartbeatAt,
      tabId: nextTabId,
      currentUrl: nextUrl,
      metadata: nextMetadata,
    };
    this.assertSessionUpdateWithinBudget(session.id, candidate);

    session.lastHeartbeatAt = nextHeartbeatAt;
    session.tabId = nextTabId;
    session.currentUrl = nextUrl;
    session.metadata = nextMetadata;
    this.setSessionBytes(session.id, estimateValueBytes(session));

    return session;
  }

  /**
   * Request handoff from spec to AI control
   */
  requestHandoff(request: HandoffRequest): ExtensionSession | undefined {
    this.cleanupStaleSessions();

    const session = this.sessions.get(request.sessionId);
    if (!session) {
      return undefined;
    }

    const nextUrl = request.pageState ? request.pageState.url : session.currentUrl;
    const nextMetadata = request.pageState
      ? {
          ...session.metadata,
          handoffReason: request.reason,
          handoffPageState: request.pageState,
        }
      : session.metadata;

    const candidate: ExtensionSession = {
      ...session,
      handoffRequested: true,
      currentUrl: nextUrl,
      metadata: nextMetadata,
    };
    this.assertSessionUpdateWithinBudget(session.id, candidate);

    session.handoffRequested = true;
    session.currentUrl = nextUrl;
    session.metadata = nextMetadata;
    this.setSessionBytes(session.id, estimateValueBytes(session));

    return session;
  }

  /**
   * Acknowledge handoff and switch control to AI
   */
  acknowledgeHandoff(sessionId: string): ExtensionSession | undefined {
    this.cleanupStaleSessions();

    const session = this.sessions.get(sessionId);
    if (!session || !session.handoffRequested) {
      return undefined;
    }

    session.handoffRequested = false;
    session.controlMode = 'ai';
    session.activeSpecPath = undefined;
    this.setSessionBytes(session.id, estimateValueBytes(session));

    return session;
  }

  /**
   * Get session by ID
   */
  getSession(sessionId: string): ExtensionSession | undefined {
    this.cleanupStaleSessions();
    return this.sessions.get(sessionId);
  }

  /**
   * Get session by browser ID
   */
  getSessionByBrowserId(browserId: string): ExtensionSession | undefined {
    this.cleanupStaleSessions();
    const sessionId = this.browserIdToSessionId.get(browserId);
    if (!sessionId) {
      return undefined;
    }
    return this.sessions.get(sessionId);
  }

  /**
   * List all active sessions
   */
  listSessions(): ExtensionSession[] {
    this.cleanupStaleSessions();
    return Array.from(this.sessions.values());
  }

  /**
   * Remove a session
   */
  removeSession(sessionId: string): boolean {
    return this.deleteSession(sessionId);
  }

  /**
   * Set control mode for a session
   */
  setControlMode(sessionId: string, mode: SessionControlMode): ExtensionSession | undefined {
    this.cleanupStaleSessions();

    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }

    session.controlMode = mode;
    this.setSessionBytes(session.id, estimateValueBytes(session));
    return session;
  }

  /**
   * Set active spec for a session
   */
  setActiveSpec(sessionId: string, specPath: string | undefined): ExtensionSession | undefined {
    this.cleanupStaleSessions();

    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }

    const nextControlMode = specPath ? 'spec' : session.controlMode;
    const candidate: ExtensionSession = {
      ...session,
      activeSpecPath: specPath,
      controlMode: nextControlMode,
    };
    this.assertSessionUpdateWithinBudget(session.id, candidate);

    session.activeSpecPath = specPath;
    session.controlMode = nextControlMode;
    this.setSessionBytes(session.id, estimateValueBytes(session));

    return session;
  }

  /**
   * Cleanup stale sessions that haven't sent heartbeat
   */
  cleanupStaleSessions(maxAgeMs: number = this.defaultStaleThresholdMs): number {
    const now = Date.now();
    let removedCount = 0;

    for (const [sessionId, session] of this.sessions) {
      const age = now - session.lastHeartbeatAt.getTime();
      if (age > maxAgeMs) {
        this.deleteSession(sessionId);
        removedCount++;
      }
    }

    return removedCount;
  }

  private assertSessionUpdateWithinBudget(sessionId: string, candidate: ExtensionSession): void {
    const previousBytes = this.sessionBytes.get(sessionId) ?? 0;
    const nextBytes = estimateValueBytes(candidate);
    if (this.totalBytes - previousBytes + nextBytes > this.maxBytes) {
      throw new Error(`Extension session registry byte limit exceeded (max ${this.maxBytes} bytes)`);
    }
  }

  private setSessionBytes(sessionId: string, bytes: number): void {
    const previousBytes = this.sessionBytes.get(sessionId) ?? 0;
    this.sessionBytes.set(sessionId, bytes);
    this.totalBytes = Math.max(0, this.totalBytes - previousBytes + bytes);
  }

  private deleteSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }

    const previousBytes = this.sessionBytes.get(sessionId) ?? 0;
    this.browserIdToSessionId.delete(session.browserId);
    this.sessions.delete(sessionId);
    this.sessionBytes.delete(sessionId);
    this.totalBytes = Math.max(0, this.totalBytes - previousBytes);
    return true;
  }
}
