/**
 * PageMonitorService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Event-driven pattern for capturing page events
 * - Registry pattern for storing captured data
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on monitoring domain)
 * - Memory leaks (clean up listeners on page close)
 */

import type { ConsoleMessage, Page, Request, Response } from 'playwright';

/**
 * Captured network request data
 */
export interface NetworkRequestEntry {
  id: string;
  url: string;
  method: string;
  resourceType: string;
  headers: Record<string, string>;
  postData?: string;
  timestamp: Date;
  truncated?: boolean;
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    timing?: number;
  };
}

/**
 * Captured console message data
 */
export interface ConsoleMessageEntry {
  id: string;
  type: string;
  text: string;
  location?: {
    url: string;
    lineNumber: number;
    columnNumber: number;
  };
  timestamp: Date;
  truncated?: boolean;
}

/**
 * Configurable retention limits for page monitoring histories.
 */
export interface PageMonitorLimits {
  maxNetworkEntries?: number;
  maxConsoleEntries?: number;
  maxNetworkBytes?: number;
  maxConsoleBytes?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

export const DEFAULT_MAX_NETWORK_ENTRIES = 500;
export const DEFAULT_MAX_CONSOLE_ENTRIES = 500;
export const DEFAULT_MAX_NETWORK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_CONSOLE_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const textEncoder = new TextEncoder();
const TRUNCATION_MARKER = '...[truncated]';
const TRUNCATION_MARKER_BYTES = textEncoder.encode(TRUNCATION_MARKER).byteLength;
const REDACTED = '[redacted]';
const SENSITIVE_HEADER_NAME =
  /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|session[_-]?id)/iu;

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    redacted[key] = SENSITIVE_HEADER_NAME.test(key) ? REDACTED : value;
  }
  return redacted;
}

function estimateEntryBytes(entry: unknown): number {
  return textEncoder.encode(JSON.stringify(entry)).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (value.length <= maxBytes && estimateEntryBytes(value) - 2 <= maxBytes) {
    return { text: value, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true };
  }
  if (maxBytes <= TRUNCATION_MARKER_BYTES) {
    return { text: TRUNCATION_MARKER.slice(0, maxBytes), truncated: true };
  }
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  // Count JSON escapes without serializing the entire oversized string or splitting a pair.
  let used = 0;
  let end = 0;
  for (const char of value) {
    const code = char.charCodeAt(0);
    used +=
      code < 32 || code === 34 || code === 92 || (char.length === 1 && code >= 0xd800 && code <= 0xdfff)
        ? estimateEntryBytes(char) - 2
        : textEncoder.encode(char).byteLength;
    if (used > budget) break;
    end += char.length;
  }
  return { text: value.slice(0, end) + TRUNCATION_MARKER, truncated: true };
}

function normalizeNetworkEntry(entry: NetworkRequestEntry, maxEntryBytes: number): number {
  if (entry.postData !== undefined && textEncoder.encode(entry.postData).byteLength > maxEntryBytes) {
    entry.postData = truncateUtf8(entry.postData, maxEntryBytes).text;
    entry.truncated = true;
  }

  let bytes = estimateEntryBytes(entry);
  if (bytes <= maxEntryBytes) {
    return bytes;
  }

  entry.truncated = true;
  if (entry.postData !== undefined) {
    const withoutPostData = { ...entry, postData: '' };
    const remaining = maxEntryBytes - estimateEntryBytes(withoutPostData);
    entry.postData = remaining > 0 ? truncateUtf8(entry.postData, remaining).text : undefined;
    bytes = estimateEntryBytes(entry);
    if (bytes <= maxEntryBytes) {
      return bytes;
    }
  }

  if (entry.response && Object.keys(entry.response.headers).length > 0) {
    entry.response.headers = {};
    bytes = estimateEntryBytes(entry);
    if (bytes <= maxEntryBytes) {
      return bytes;
    }
  }

  if (Object.keys(entry.headers).length > 0) {
    entry.headers = {};
    bytes = estimateEntryBytes(entry);
    if (bytes <= maxEntryBytes) {
      return bytes;
    }
  }

  const withoutUrl = { ...entry, url: '' };
  const remainingUrl = maxEntryBytes - estimateEntryBytes(withoutUrl);
  entry.url = truncateUtf8(entry.url, Math.max(0, remainingUrl)).text;
  return estimateEntryBytes(entry);
}

function normalizeConsoleEntry(entry: ConsoleMessageEntry, maxEntryBytes: number): number {
  if (textEncoder.encode(entry.text).byteLength > maxEntryBytes) {
    entry.text = truncateUtf8(entry.text, maxEntryBytes).text;
    entry.truncated = true;
  }

  let bytes = estimateEntryBytes(entry);
  if (bytes <= maxEntryBytes) {
    return bytes;
  }

  entry.truncated = true;
  const withoutText = { ...entry, text: '' };
  const remainingText = maxEntryBytes - estimateEntryBytes(withoutText);
  entry.text = truncateUtf8(entry.text, Math.max(0, remainingText)).text;
  bytes = estimateEntryBytes(entry);
  if (bytes <= maxEntryBytes) {
    return bytes;
  }

  if (entry.location) {
    const withoutLocUrl = { ...entry, location: { ...entry.location, url: '' } };
    const remainingLocUrl = maxEntryBytes - estimateEntryBytes(withoutLocUrl);
    entry.location.url = truncateUtf8(entry.location.url, Math.max(0, remainingLocUrl)).text;
    bytes = estimateEntryBytes(entry);
  }
  return bytes;
}

/**
 * Page monitoring state
 */
interface PageMonitorState {
  networkRequests: Map<string, NetworkRequestEntry>;
  networkEntryBytes: Map<string, number>;
  requestIndex: WeakMap<Request, string>;
  consoleMessages: ConsoleMessageEntry[];
  consoleEntryBytes: number[];
  networkBytes: number;
  consoleBytes: number;
  droppedNetworkCount: number;
  droppedConsoleCount: number;
  requestCounter: number;
  messageCounter: number;
  listeners: {
    request?: (request: Request) => void;
    response?: (response: Response) => void;
    console?: (message: ConsoleMessage) => void;
    close?: () => void;
  };
}

export interface IPageMonitorService {
  startMonitoring(pageId: string, page: Page): void;
  stopMonitoring(pageId: string): void;
  getNetworkRequests(pageId: string): NetworkRequestEntry[];
  getNetworkRequest(pageId: string, requestId: string): NetworkRequestEntry | undefined;
  getConsoleMessages(pageId: string, type?: string): ConsoleMessageEntry[];
  clearData(pageId: string): void;
}

interface ResolvedPageMonitorLimits {
  maxNetworkEntries: number;
  maxConsoleEntries: number;
  maxNetworkBytes: number;
  maxConsoleBytes: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

export class PageMonitorService implements IPageMonitorService {
  private pageStates: Map<string, PageMonitorState> = new Map();
  private pageInstances: Map<string, Page> = new Map();
  private readonly limits: ResolvedPageMonitorLimits;
  private totalBytes = 0;

  constructor(limits: PageMonitorLimits = {}) {
    this.limits = {
      maxNetworkEntries: limits.maxNetworkEntries ?? DEFAULT_MAX_NETWORK_ENTRIES,
      maxConsoleEntries: limits.maxConsoleEntries ?? DEFAULT_MAX_CONSOLE_ENTRIES,
      maxNetworkBytes: limits.maxNetworkBytes ?? DEFAULT_MAX_NETWORK_BYTES,
      maxConsoleBytes: limits.maxConsoleBytes ?? DEFAULT_MAX_CONSOLE_BYTES,
      maxEntryBytes: limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES,
      maxTotalBytes: limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    };
    for (const [key, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(key + ' must be a non-negative safe integer');
    }
  }

  /**
   * Starts monitoring network requests and console messages for a page.
   */
  startMonitoring(pageId: string, page: Page): void {
    // Stop existing monitoring if any
    this.stopMonitoring(pageId);

    const state: PageMonitorState = {
      networkRequests: new Map(),
      networkEntryBytes: new Map(),
      requestIndex: new WeakMap(),
      consoleMessages: [],
      consoleEntryBytes: [],
      networkBytes: 0,
      consoleBytes: 0,
      droppedNetworkCount: 0,
      droppedConsoleCount: 0,
      requestCounter: 0,
      messageCounter: 0,
      listeners: {},
    };

    // Network request listener
    state.listeners.request = (request: Request) => {
      const id = `req-${++state.requestCounter}`;
      const entry: NetworkRequestEntry = {
        id,
        url: request.url(),
        method: request.method(),
        resourceType: request.resourceType(),
        headers: redactHeaders(request.headers()),
        postData: request.postData() ?? undefined,
        timestamp: new Date(),
      };
      const entryBytes = normalizeNetworkEntry(entry, this.limits.maxEntryBytes);
      if (entryBytes > this.limits.maxEntryBytes) {
        state.droppedNetworkCount++;
        return;
      }
      state.networkRequests.set(id, entry);
      state.networkEntryBytes.set(id, entryBytes);
      state.requestIndex.set(request, id);
      state.networkBytes += entryBytes;
      this.totalBytes += entryBytes;
      this.enforceNetworkBounds(state);
      this.enforceGlobalCeiling();
    };

    // Network response listener correlated by request identity
    state.listeners.response = (response: Response) => {
      const request = response.request();
      const id = state.requestIndex.get(request);
      state.requestIndex.delete(request);
      const original = id && state.networkRequests.get(id);
      if (!original || original.response) return;
      const entry = { ...original };
      const previousBytes = state.networkEntryBytes.get(entry.id) ?? 0;
      entry.response = {
        status: response.status(),
        statusText: response.statusText(),
        headers: redactHeaders(response.headers()),
        timing: response.request().timing().responseEnd,
      };
      const nextBytes = normalizeNetworkEntry(entry, this.limits.maxEntryBytes);
      // Preserve the original request if even the response metadata cannot fit.
      if (nextBytes > this.limits.maxEntryBytes) {
        state.droppedNetworkCount++;
        return;
      }
      state.networkRequests.set(entry.id, entry);
      const delta = nextBytes - previousBytes;
      state.networkEntryBytes.set(entry.id, nextBytes);
      state.networkBytes += delta;
      this.totalBytes += delta;
      this.enforceNetworkBounds(state);
      this.enforceGlobalCeiling();
    };

    // Console message listener
    state.listeners.console = (message: ConsoleMessage) => {
      const id = `msg-${++state.messageCounter}`;
      const location = message.location();
      const entry: ConsoleMessageEntry = {
        id,
        type: message.type(),
        text: message.text(),
        location: location.url
          ? {
              url: location.url,
              lineNumber: location.lineNumber,
              columnNumber: location.columnNumber,
            }
          : undefined,
        timestamp: new Date(),
      };
      const entryBytes = normalizeConsoleEntry(entry, this.limits.maxEntryBytes);
      if (entryBytes > this.limits.maxEntryBytes) {
        state.droppedConsoleCount++;
        return;
      }
      state.consoleMessages.push(entry);
      state.consoleEntryBytes.push(entryBytes);
      state.consoleBytes += entryBytes;
      this.totalBytes += entryBytes;
      this.enforceConsoleBounds(state);
      this.enforceGlobalCeiling();
    };

    // Clean up on page close (detached in stopMonitoring to avoid leaks)
    const onClose = () => {
      if (this.pageStates.get(pageId) === state) {
        this.stopMonitoring(pageId);
      }
    };
    state.listeners.close = onClose;

    // Attach listeners
    page.on('request', state.listeners.request);
    page.on('response', state.listeners.response);
    page.on('console', state.listeners.console);

    this.pageStates.set(pageId, state);
    this.pageInstances.set(pageId, page);

    page.once('close', onClose);
  }

  /**
   * Stops monitoring and removes listeners for a page.
   */
  stopMonitoring(pageId: string): void {
    const state = this.pageStates.get(pageId);
    const page = this.pageInstances.get(pageId);

    if (state) {
      this.totalBytes -= state.networkBytes + state.consoleBytes;
      if (this.totalBytes < 0) {
        this.totalBytes = 0;
      }
    }

    if (state && page) {
      if (state.listeners.request) {
        page.off('request', state.listeners.request);
      }
      if (state.listeners.response) {
        page.off('response', state.listeners.response);
      }
      if (state.listeners.console) {
        page.off('console', state.listeners.console);
      }
      if (state.listeners.close) {
        page.off('close', state.listeners.close);
      }
    }

    this.pageStates.delete(pageId);
    this.pageInstances.delete(pageId);
  }

  /**
   * Gets all network requests for a page.
   */
  getNetworkRequests(pageId: string): NetworkRequestEntry[] {
    const state = this.pageStates.get(pageId);
    if (!state) {
      return [];
    }
    return Array.from(state.networkRequests.values());
  }

  /**
   * Gets a specific network request by ID.
   */
  getNetworkRequest(pageId: string, requestId: string): NetworkRequestEntry | undefined {
    const state = this.pageStates.get(pageId);
    if (!state) {
      return undefined;
    }
    return state.networkRequests.get(requestId);
  }

  /**
   * Gets console messages for a page, optionally filtered by type.
   */
  getConsoleMessages(pageId: string, type?: string): ConsoleMessageEntry[] {
    const state = this.pageStates.get(pageId);
    if (!state) {
      return [];
    }
    if (type) {
      return state.consoleMessages.filter((msg) => msg.type === type);
    }
    return [...state.consoleMessages];
  }

  /**
   * Clears all captured data for a page.
   */
  clearData(pageId: string): void {
    const state = this.pageStates.get(pageId);
    if (state) {
      this.totalBytes -= state.networkBytes + state.consoleBytes;
      if (this.totalBytes < 0) {
        this.totalBytes = 0;
      }
      state.networkRequests.clear();
      state.networkEntryBytes.clear();
      state.requestIndex = new WeakMap();
      state.consoleMessages = [];
      state.consoleEntryBytes = [];
      state.networkBytes = 0;
      state.consoleBytes = 0;
      state.droppedNetworkCount = 0;
      state.droppedConsoleCount = 0;
      state.requestCounter = 0;
      state.messageCounter = 0;
    }
  }

  private evictOldestNetwork(state: PageMonitorState): boolean {
    const oldestKey = state.networkRequests.keys().next().value;
    if (oldestKey === undefined) {
      return false;
    }
    const bytes = state.networkEntryBytes.get(oldestKey) ?? 0;
    state.networkRequests.delete(oldestKey);
    state.networkEntryBytes.delete(oldestKey);
    state.networkBytes -= bytes;
    this.totalBytes -= bytes;
    if (state.networkBytes < 0) state.networkBytes = 0;
    if (this.totalBytes < 0) this.totalBytes = 0;
    state.droppedNetworkCount += 1;
    return true;
  }

  private evictOldestConsole(state: PageMonitorState): boolean {
    if (state.consoleMessages.length === 0) {
      return false;
    }
    state.consoleMessages.shift();
    const bytes = state.consoleEntryBytes.shift() ?? 0;
    state.consoleBytes -= bytes;
    this.totalBytes -= bytes;
    if (state.consoleBytes < 0) state.consoleBytes = 0;
    if (this.totalBytes < 0) this.totalBytes = 0;
    state.droppedConsoleCount += 1;
    return true;
  }

  private enforceNetworkBounds(state: PageMonitorState): void {
    while (
      state.networkRequests.size > this.limits.maxNetworkEntries ||
      state.networkBytes > this.limits.maxNetworkBytes
    ) {
      if (!this.evictOldestNetwork(state)) {
        break;
      }
    }
  }

  private enforceConsoleBounds(state: PageMonitorState): void {
    while (
      state.consoleMessages.length > this.limits.maxConsoleEntries ||
      state.consoleBytes > this.limits.maxConsoleBytes
    ) {
      if (!this.evictOldestConsole(state)) {
        break;
      }
    }
  }

  private enforceGlobalCeiling(): void {
    while (this.totalBytes > this.limits.maxTotalBytes) {
      let largestState: PageMonitorState | undefined;
      let largestBytes = 0;
      for (const state of this.pageStates.values()) {
        const bytes = state.networkBytes + state.consoleBytes;
        if (bytes > largestBytes) {
          largestBytes = bytes;
          largestState = state;
        }
      }
      if (!largestState) {
        break;
      }
      const evicted =
        largestState.networkBytes >= largestState.consoleBytes
          ? this.evictOldestNetwork(largestState) || this.evictOldestConsole(largestState)
          : this.evictOldestConsole(largestState) || this.evictOldestNetwork(largestState);
      if (!evicted) {
        break;
      }
    }
  }
}
