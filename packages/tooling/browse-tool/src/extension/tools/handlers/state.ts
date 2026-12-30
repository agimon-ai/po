import { Deferred, Effect, Exit } from 'effect';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../../../constants/timeouts.js';
import type { CallToolResult } from '../../protocol/messages.js';
import { acquireDebuggerSession, type ReleaseDebuggerSession } from '../../utils/debuggerSession.js';
import {
  buildTemplate,
  cancelExpression,
  patchTemplate,
  readPageOutcome,
  REPLAY_MAX_ANCHORS,
  REPLAY_MAX_PAGES,
  REPLAY_TIMEOUT_MS,
  replayExpression,
  replayFields,
  type PageOutcome,
  type ReplayField,
  type ReplayTemplate,
} from './replay.js';

interface ExtensionNetworkRequestEntry {
  id: string;
  url: string;
  method: string;
  resourceType: string;
  headers: Record<string, string>;
  postData?: string;
  timestamp: string;
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    timing?: number;
  };
}

interface ExtensionConsoleMessageEntry {
  id: string;
  type: string;
  text: string;
  location?: {
    url: string;
    lineNumber: number;
    columnNumber: number;
  };
  timestamp: string;
}

interface ExtensionNetworkMonitorState {
  requestCounter: number;
  /** Last `cap-N` issued on this tab. It outlives each capture, so an old id never names a later response. */
  captureCounter: number;
  requests: Map<string, ExtensionNetworkRequestEntry>;
  requestIdMap: Map<string, string>;
}

const extensionNetworkMonitorStates = new Map<number, ExtensionNetworkMonitorState>();
const MAX_MONITORED_NETWORK_REQUESTS = 200;
// safety-cap: bound per-request monitored body in ring buffer
const MONITORED_ENTRY_SAFETY_CHARS = 32 * 1024;
const MONITOR_TRUNCATION_MARKER = '...[truncated]';

/** Opt-in capture of JSON response bodies, one per tab. Ids look like `cap-1` and never match a `req-N` id. */
const CAPTURE_ID_PREFIX = 'cap-';
const CAPTURE_DEFAULT_BODY_BYTES = 64 * 1024;
const CAPTURE_MAX_BODY_BYTES = 1024 * 1024;
const CAPTURE_MAX_ENTRIES = 50;
const CAPTURE_MAX_RETAINED_BYTES = 4 * 1024 * 1024;
const CAPTURE_LIFETIME_MS = 10 * 60_000;
/** How long a stop waits to learn whether the page took the cancel of a request in flight. */
const CANCEL_DEADLINE_MS = 5_000;
const CAPTURE_MAX_JSON_DEPTH = 64;
const CAPTURE_NAME = /^[A-Za-z0-9_-]{8,64}$/u;
const CAPTURE_RESOURCE_TYPES: ReadonlySet<string> = new Set(['XHR', 'Fetch']);
const CAPTURE_SKIPPED_METHODS: ReadonlySet<string> = new Set(['OPTIONS', 'HEAD']);
const CAPTURE_JSON_MIME = /^(?:application|text)\/(?:json|[a-z0-9.+-]+\+json)$/iu;
/** A path whose segments name a credential or session exchange is never captured. */
const CREDENTIAL_PATH =
  /(?:^|[/_.-])(?:auth|oauth2?|token|login|logout|signin|signup|session|password|credential|secret|sso|saml|mfa)(?:[/_.-]|$)/iu;
/** Key names whose values are replaced. This is a name check, not secret detection: values are never scanned. */
const SECRET_NAME =
  /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|session[_-]?id)/iu;
const REDACTED = '[redacted]';

type CaptureBody =
  | { outcome: 'pending' }
  | { outcome: 'ok'; text: string; bytes: number }
  | { outcome: 'tooLarge'; bytes?: number; limit: number }
  | { outcome: 'unsupported' | 'unavailable'; reason: string };

interface CapturedResponse {
  id: string;
  /** Chrome's own request id: the only key events are matched on. Never returned. */
  cdpId: string;
  url: string;
  method: string;
  resourceType: string;
  timestamp: string;
  status?: number;
  mimeType?: string;
  state: 'pending' | 'complete' | 'failed' | 'redirected';
  /** Decoded bytes Chrome reported through `Network.dataReceived`, and how many such events it sent. */
  decodedBytes: number;
  dataEvents: number;
  encodedBytes?: number;
  body: CaptureBody;
  /** Bytes of body text held for this entry. */
  retained: number;
}

/**
 * The private record of one page request that may be replayed. It lives beside the capture's entry list, not in it,
 * so evicting entries never loses it, and it ends with the capture, a page load, a redirect or a failed page.
 */
interface ReplayAnchor {
  id: string;
  cdpId: string;
  template: ReplayTemplate;
  status?: number;
  /** `ready` once the page finished the request with HTTP 200; `closed` after any failed replayed page. */
  state: 'pending' | 'ready' | 'closed';
  fields: ReplayField[];
}

interface NetworkCapture {
  /** Names this capture, so a stop that carries the name ends this capture and no later one. */
  captureId: string;
  origin: string;
  pathPrefix: string;
  maxBodyBytes: number;
  expiresAt: number;
  /** Rises each time a page load clears the entries, so a read that began earlier is dropped. */
  generation: number;
  retainedBytes: number;
  entries: Map<string, CapturedResponse>;
  byCdpId: Map<string, string>;
  listener: (source: chrome.debugger.Debuggee, eventName: string, params?: object) => void;
  release: ReleaseDebuggerSession;
  timer: ReturnType<typeof setTimeout>;
  /** Opt-in at arming: only then are request templates kept for replay. */
  replayable: boolean;
  anchors: Map<string, ReplayAnchor>;
  anchorsByCdp: Map<string, ReplayAnchor>;
  /** Replays that reached the network. A page load drops anchors but never resets this. */
  replaysUsed: number;
  /** The one replay running, by the private name its page-world abort handle carries. */
  inflight?: { operation: string };
  /** Set when the capture ended; nothing more may start on it. */
  closed: boolean;
  /** Set when a page request in flight could not be told to stop. */
  cancelFailed?: boolean;
}

const networkCaptures = new Map<number, NetworkCapture>();
const networkCaptureTransitions = new Map<number, Promise<void>>();
const networkCaptureGenerations = new Map<number, number>();

function nextNetworkCaptureGeneration(tabId: number): number {
  const next = (networkCaptureGenerations.get(tabId) ?? 0) + 1;
  networkCaptureGenerations.set(tabId, next);
  return next;
}

async function withNetworkCaptureLock<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const previous = networkCaptureTransitions.get(tabId);
  const gate = Deferred.makeUnsafe<void>();
  const releaseLock = () => {
    Deferred.doneUnsafe(gate, Exit.void);
  };
  const current = Effect.runPromise(Deferred.await(gate));
  // Each gate resolves in finally even if the transition fails.
  const tail = current;
  networkCaptureTransitions.set(tabId, tail);

  // Uncontended stops must revoke the listener in the navigation event's turn.
  if (previous) await previous;
  try {
    return await work();
  } finally {
    releaseLock();
    if (networkCaptureTransitions.get(tabId) === tail) {
      networkCaptureTransitions.delete(tabId);
      networkCaptureGenerations.delete(tabId);
    }
  }
}

function getNetworkMonitorState(tabId: number): ExtensionNetworkMonitorState {
  let state = extensionNetworkMonitorStates.get(tabId);
  if (!state) {
    state = {
      requestCounter: 0,
      captureCounter: 0,
      requests: new Map(),
      requestIdMap: new Map(),
    };
    extensionNetworkMonitorStates.set(tabId, state);
  }
  return state;
}

function trimOldestRequests(state: ExtensionNetworkMonitorState): void {
  while (state.requests.size > MAX_MONITORED_NETWORK_REQUESTS) {
    const oldestRequestId = state.requests.keys().next().value as string | undefined;
    if (!oldestRequestId) {
      break;
    }

    state.requests.delete(oldestRequestId);
    for (const [chromeRequestId, localRequestId] of state.requestIdMap.entries()) {
      if (localRequestId === oldestRequestId) {
        state.requestIdMap.delete(chromeRequestId);
        break;
      }
    }
  }
}

function truncateMonitorText(value: string): string {
  if (value.length <= MONITORED_ENTRY_SAFETY_CHARS) {
    return value;
  }
  return (
    value.slice(0, Math.max(0, MONITORED_ENTRY_SAFETY_CHARS - MONITOR_TRUNCATION_MARKER.length)) +
    MONITOR_TRUNCATION_MARKER
  );
}

function redactHeaderValue(name: string, value: string): string {
  return SECRET_NAME.test(name) ? REDACTED : value;
}

function toHeaderRecord(headers?: chrome.webRequest.HttpHeader[] | Record<string, string>): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(
      headers
        .filter((header) => typeof header.name === 'string')
        .map((header) => [
          header.name,
          redactHeaderValue(header.name, typeof header.value === 'string' ? header.value : ''),
        ]),
    );
  }

  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, redactHeaderValue(key, String(value))]),
  );
}

function decodeRequestBody(
  details: NonNullable<chrome.webRequest.OnBeforeRequestDetails['requestBody']>,
): string | undefined {
  if (details.formData) {
    return truncateMonitorText(JSON.stringify(details.formData));
  }

  const raw = details.raw?.[0]?.bytes;
  if (!raw) {
    return undefined;
  }

  try {
    return truncateMonitorText(new TextDecoder().decode(new Uint8Array(raw)));
  } catch {
    return undefined;
  }
}

function initializeNetworkMonitoring(): void {
  const chromeApi = globalThis.chrome;
  if (!chromeApi?.webRequest || !chromeApi.tabs) {
    return;
  }

  chromeApi.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.tabId < 0) {
        return;
      }

      const state = getNetworkMonitorState(details.tabId);
      const id = `req-${++state.requestCounter}`;
      state.requestIdMap.set(details.requestId, id);
      state.requests.set(id, {
        id,
        url: details.url,
        method: details.method,
        resourceType: details.type,
        postData: decodeRequestBody(details.requestBody ?? {}),
        headers: {},
        timestamp: new Date(details.timeStamp).toISOString(),
      });
      trimOldestRequests(state);
    },
    { urls: ['<all_urls>'] },
    ['requestBody'],
  );

  chromeApi.webRequest.onSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0) {
        return;
      }

      const state = extensionNetworkMonitorStates.get(details.tabId);
      const id = state?.requestIdMap.get(details.requestId);
      if (!state || !id) {
        return;
      }

      const entry = state.requests.get(id);
      if (entry) {
        entry.headers = toHeaderRecord(details.requestHeaders);
      }
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders'],
  );

  chromeApi.webRequest.onCompleted.addListener(
    (details) => {
      if (details.tabId < 0) {
        return;
      }

      const state = extensionNetworkMonitorStates.get(details.tabId);
      const id = state?.requestIdMap.get(details.requestId);
      state?.requestIdMap.delete(details.requestId);
      if (!state || !id) {
        return;
      }

      const entry = state.requests.get(id);
      if (entry) {
        entry.response = {
          status: details.statusCode,
          statusText: details.statusLine || '',
          headers: toHeaderRecord(details.responseHeaders),
          timing: details.timeStamp - Date.parse(entry.timestamp),
        };
      }
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders'],
  );

  chromeApi.webRequest.onErrorOccurred.addListener(
    (details) => {
      if (details.tabId < 0) {
        return;
      }

      const state = extensionNetworkMonitorStates.get(details.tabId);
      const id = state?.requestIdMap.get(details.requestId);
      state?.requestIdMap.delete(details.requestId);
      if (!state || !id) {
        return;
      }

      const entry = state.requests.get(id);
      if (entry) {
        entry.response = {
          status: 0,
          statusText: details.error,
          headers: {},
        };
      }
    },
    { urls: ['<all_urls>'] },
  );

  chromeApi.tabs.onRemoved.addListener((tabId) => {
    extensionNetworkMonitorStates.delete(tabId);
    void forgetNetworkCapture(tabId);
  });
}

initializeNetworkMonitoring();

/** Tabs whose current document already has the console monitor; cleared on navigation. */
const consoleMonitorTabs = new Set<number>();

/** Call when a tab starts loading a new document or closes, so the next tool call reinstalls the monitor. */
export function forgetConsoleMonitor(tabId: number): void {
  consoleMonitorTabs.delete(tabId);
}

export async function ensureConsoleMonitoring(tabId: number): Promise<void> {
  // One injection per document instead of one executeScript round trip per tool call.
  if (consoleMonitorTabs.has(tabId)) {
    return;
  }
  await globalThis.chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const runtime = window as typeof window & {
        __browseToolConsoleMonitor?: {
          messageCounter: number;
          messages: Array<{
            id: string;
            type: string;
            text: string;
            location?: { url: string; lineNumber: number; columnNumber: number };
            timestamp: string;
          }>;
        };
        __browseToolConsoleMonitorInstalled__?: boolean;
      };

      if (runtime.__browseToolConsoleMonitorInstalled__) {
        return;
      }

      runtime.__browseToolConsoleMonitorInstalled__ = true;
      if (!runtime.__browseToolConsoleMonitor) {
        runtime.__browseToolConsoleMonitor = { messageCounter: 0, messages: [] };
      }
      const state = runtime.__browseToolConsoleMonitor;
      const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
      const stringifyArg = (value: unknown) => {
        if (typeof value === 'string') {
          return value;
        }
        if (value instanceof Error) {
          return value.stack || value.message;
        }
        try {
          return JSON.stringify(value);
        } catch {
          return String(value);
        }
      };

      for (const method of methods) {
        const original = console[method].bind(console);
        console[method] = (...args: unknown[]) => {
          state.messages.push({
            id: `msg-${++state.messageCounter}`,
            type: method === 'warn' ? 'warning' : method,
            text: (() => {
              const rawText = args.map((arg) => stringifyArg(arg)).join(' ');
              // safety-cap: bound per-message console ring buffer entry
              const MONITORED_CONSOLE_SAFETY_CHARS = 32 * 1024;
              const marker = '...[truncated]';
              return rawText.length <= MONITORED_CONSOLE_SAFETY_CHARS
                ? rawText
                : rawText.slice(0, MONITORED_CONSOLE_SAFETY_CHARS - marker.length) + marker;
            })(),
            location: {
              url: window.location.href,
              lineNumber: 0,
              columnNumber: 0,
            },
            timestamp: new Date().toISOString(),
          });
          if (state.messages.length > 200) {
            state.messages.splice(0, state.messages.length - 200);
          }
          return original(...args);
        };
      }
    },
  });
  consoleMonitorTabs.add(tabId);
}

async function readConsoleMessages(tabId: number): Promise<ExtensionConsoleMessageEntry[]> {
  const [result] = await globalThis.chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const runtime = window as typeof window & {
        __browseToolConsoleMonitor?: { messages?: unknown[] };
      };
      return Array.isArray(runtime.__browseToolConsoleMonitor?.messages)
        ? runtime.__browseToolConsoleMonitor.messages
        : [];
    },
  });

  return Array.isArray(result?.result) ? (result.result as ExtensionConsoleMessageEntry[]) : [];
}

async function getOrigin(tabId: number): Promise<string | null> {
  const [result] = await globalThis.chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => window.location.origin,
  });

  return typeof result?.result === 'string' ? result.result : null;
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Binds a capture to the page's own http(s) origin and a path prefix on it, or says why it cannot. */
function captureFilter(
  urlPattern: unknown,
  pageUrl: string | undefined,
): { origin: string; pathPrefix: string } | { error: string } {
  let page: URL;
  try {
    page = new URL(pageUrl ?? '');
  } catch {
    return { error: 'The page URL could not be read' };
  }
  if (page.protocol !== 'https:' && page.protocol !== 'http:') {
    return { error: 'Response capture works only on http and https pages' };
  }
  if (typeof urlPattern !== 'string' || urlPattern === '') {
    return {
      error: 'urlPattern is required: a path prefix such as /v3/, or an absolute URL prefix on the page origin',
    };
  }
  if (urlPattern.includes('?') || urlPattern.includes('#')) {
    return { error: 'urlPattern must not contain a query or a fragment' };
  }
  const byPath = urlPattern.startsWith('/');
  let target: URL;
  try {
    target = byPath ? new URL(urlPattern, page.origin) : new URL(urlPattern);
  } catch {
    return { error: 'urlPattern must be a path prefix starting with / or an absolute URL' };
  }
  if (target.origin !== page.origin) return { error: `urlPattern must be on the page origin ${page.origin}` };
  if (byPath && target.pathname !== urlPattern) return { error: 'urlPattern must be a normalized path prefix' };
  if (target.pathname.length < 2) return { error: 'urlPattern must name a path below the origin root' };
  return { origin: page.origin, pathPrefix: target.pathname };
}

/** The request's URL when it is one this capture was asked for: XHR or fetch, on the origin, under the prefix. */
function selectedUrl(capture: NetworkCapture, type: unknown, method: unknown, rawUrl: unknown): URL | undefined {
  if (typeof type !== 'string' || !CAPTURE_RESOURCE_TYPES.has(type)) return undefined;
  if (typeof method !== 'string' || CAPTURE_SKIPPED_METHODS.has(method)) return undefined;
  let url: URL;
  try {
    url = new URL(typeof rawUrl === 'string' ? rawUrl : '');
  } catch {
    return undefined;
  }
  if (url.origin !== capture.origin || !url.pathname.startsWith(capture.pathPrefix)) return undefined;
  return CREDENTIAL_PATH.test(url.pathname) ? undefined : url;
}

/** No fragment, no credentials in the address, and secret-looking query values replaced. */
function capturedUrl(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  copy.username = '';
  copy.password = '';
  for (const key of new Set(copy.searchParams.keys())) {
    if (SECRET_NAME.test(key)) copy.searchParams.set(key, 'redacted');
  }
  return copy.href;
}

function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > CAPTURE_MAX_JSON_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      SECRET_NAME.test(key) ? REDACTED : redactSecrets(item, depth + 1),
    ]),
  );
}

/** Why a finished response must not be read, from what Chrome reported, or undefined when it may be. */
function bodyRefusal(entry: CapturedResponse, limit: number): CaptureBody | undefined {
  if (entry.mimeType === undefined || !CAPTURE_JSON_MIME.test(entry.mimeType)) {
    return { outcome: 'unsupported', reason: 'Only JSON responses are captured' };
  }
  if ((entry.encodedBytes ?? 0) > limit) return { outcome: 'tooLarge', bytes: entry.encodedBytes, limit };
  // Without a decoded count Chrome gave no evidence of size (a cached response, for one), so nothing is read.
  if (entry.dataEvents === 0) {
    return { outcome: 'unavailable', reason: 'The body size could not be verified, so it was not read' };
  }
  if (entry.decodedBytes === 0) return { outcome: 'unsupported', reason: 'The response body is empty' };
  if (entry.decodedBytes > limit) return { outcome: 'tooLarge', bytes: entry.decodedBytes, limit };
  return undefined;
}

function readableBody(reply: unknown, limit: number): CaptureBody {
  const record = asRecord(reply);
  if (record?.base64Encoded === true) return { outcome: 'unsupported', reason: 'The response body is binary' };
  const raw = typeof record?.body === 'string' ? record.body : '';
  const received = utf8Length(raw);
  if (received > limit) return { outcome: 'tooLarge', bytes: received, limit };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { outcome: 'unsupported', reason: 'The response body is not valid JSON' };
  }
  const text = JSON.stringify(redactSecrets(parsed));
  const bytes = utf8Length(text);
  return bytes > limit ? { outcome: 'tooLarge', bytes, limit } : { outcome: 'ok', text, bytes };
}

function removeCapturedEntry(capture: NetworkCapture, entry: CapturedResponse): void {
  capture.retainedBytes -= entry.retained;
  capture.entries.delete(entry.id);
  if (capture.byCdpId.get(entry.cdpId) === entry.id) capture.byCdpId.delete(entry.cdpId);
}

function dropAnchor(capture: NetworkCapture, anchor: ReplayAnchor): void {
  capture.anchors.delete(anchor.id);
  if (capture.anchorsByCdp.get(anchor.cdpId) === anchor) capture.anchorsByCdp.delete(anchor.cdpId);
}

/** Keeps a private template of a replayable request the page just made. A redirect hop is never kept. */
function keepAnchor(
  capture: NetworkCapture,
  id: string,
  cdpId: string,
  request: Record<string, unknown> | undefined,
): void {
  const template = buildTemplate({
    method: request?.method,
    url: request?.url,
    headers: request?.headers,
    postData: request?.postData,
    hasPostData: request?.hasPostData,
    origin: capture.origin,
  });
  if (!template) return;
  const anchor: ReplayAnchor = { id, cdpId, template, state: 'pending', fields: [] };
  capture.anchors.set(id, anchor);
  capture.anchorsByCdp.set(cdpId, anchor);
  while (capture.anchors.size > REPLAY_MAX_ANCHORS)
    dropAnchor(capture, capture.anchors.values().next().value as ReplayAnchor);
}

/** An anchor becomes usable only when its request finished with HTTP 200; any other end drops it. */
function trackAnchor(capture: NetworkCapture, eventName: string, cdpId: string, event: Record<string, unknown>): void {
  const anchor = capture.anchorsByCdp.get(cdpId);
  if (!anchor) return;
  if (eventName === 'Network.responseReceived') {
    const status = asRecord(event.response)?.status;
    if (typeof status === 'number') anchor.status = status;
  } else if (eventName === 'Network.loadingFinished') {
    if (anchor.status === 200 && anchor.state === 'pending') {
      anchor.state = 'ready';
      anchor.fields = replayFields(anchor.template);
    } else {
      dropAnchor(capture, anchor);
    }
  } else if (eventName === 'Network.loadingFailed') {
    dropAnchor(capture, anchor);
  }
}

function clearCapturedEntries(capture: NetworkCapture): void {
  capture.anchors.clear();
  capture.anchorsByCdp.clear();
  capture.entries.clear();
  capture.byCdpId.clear();
  capture.retainedBytes = 0;
  capture.generation += 1;
}

/** Drops the oldest bodies, not their metadata, until the retained bytes fit. */
function trimRetainedBodies(capture: NetworkCapture): void {
  for (const entry of capture.entries.values()) {
    if (capture.retainedBytes <= CAPTURE_MAX_RETAINED_BYTES) return;
    if (entry.retained === 0) continue;
    capture.retainedBytes -= entry.retained;
    entry.retained = 0;
    entry.body = { outcome: 'unavailable', reason: 'The body was evicted to stay within the retained size limit' };
  }
}

async function readCapturedBody(tabId: number, capture: NetworkCapture, entry: CapturedResponse): Promise<void> {
  const generation = capture.generation;
  const limit = capture.maxBodyBytes;
  const stillWanted = () =>
    networkCaptures.get(tabId) === capture &&
    capture.generation === generation &&
    capture.entries.get(entry.id) === entry;
  const refusal = bodyRefusal(entry, limit);
  if (refusal) {
    entry.body = refusal;
    return;
  }
  let reply: unknown;
  try {
    reply = await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', {
      requestId: entry.cdpId,
    });
  } catch {
    if (stillWanted()) entry.body = { outcome: 'unavailable', reason: 'Chrome could not return the body' };
    return;
  }
  if (!stillWanted()) return;
  entry.body = readableBody(reply, limit);
  if (entry.body.outcome === 'ok') {
    entry.retained = entry.body.bytes;
    capture.retainedBytes += entry.retained;
    trimRetainedBodies(capture);
  }
}

function captureEvent(tabId: number, capture: NetworkCapture, eventName: string, event: Record<string, unknown>): void {
  if (eventName === 'Page.frameNavigated') {
    const frame = asRecord(event.frame);
    if (!frame || frame.parentId !== undefined) return;
    let origin: string | undefined;
    try {
      origin = new URL(typeof frame.url === 'string' ? frame.url : '').origin;
    } catch {
      origin = undefined;
    }
    if (origin === capture.origin) clearCapturedEntries(capture);
    else void stopNetworkCapture(tabId, capture);
    return;
  }
  const cdpId = typeof event.requestId === 'string' ? event.requestId : undefined;
  if (cdpId === undefined) return;
  if (eventName === 'Network.requestWillBeSent') {
    const previous = capture.entries.get(capture.byCdpId.get(cdpId) ?? '');
    if (previous && event.redirectResponse !== undefined && previous.state === 'pending') {
      previous.state = 'redirected';
      previous.body = { outcome: 'unavailable', reason: 'The request was redirected' };
    }
    const earlier = capture.anchorsByCdp.get(cdpId);
    if (earlier) dropAnchor(capture, earlier);
    capture.byCdpId.delete(cdpId);
    const request = asRecord(event.request);
    const url = selectedUrl(capture, event.type, request?.method, request?.url);
    if (!url) return;
    const id = `${CAPTURE_ID_PREFIX}${++getNetworkMonitorState(tabId).captureCounter}`;
    capture.entries.set(id, {
      id,
      cdpId,
      url: capturedUrl(url),
      method: String(request?.method),
      resourceType: String(event.type),
      timestamp: new Date().toISOString(),
      state: 'pending',
      decodedBytes: 0,
      dataEvents: 0,
      body: { outcome: 'pending' },
      retained: 0,
    });
    capture.byCdpId.set(cdpId, id);
    if (capture.replayable && event.redirectResponse === undefined) keepAnchor(capture, id, cdpId, request);
    while (capture.entries.size > CAPTURE_MAX_ENTRIES) {
      removeCapturedEntry(capture, capture.entries.values().next().value as CapturedResponse);
    }
    return;
  }
  trackAnchor(capture, eventName, cdpId, event);
  const entry = capture.entries.get(capture.byCdpId.get(cdpId) ?? '');
  if (!entry) return;
  if (eventName === 'Network.responseReceived') {
    const response = asRecord(event.response);
    if (typeof response?.status === 'number') entry.status = response.status;
    if (typeof response?.mimeType === 'string') entry.mimeType = response.mimeType;
  } else if (eventName === 'Network.dataReceived') {
    entry.dataEvents += 1;
    if (typeof event.dataLength === 'number' && event.dataLength > 0) entry.decodedBytes += event.dataLength;
  } else if (eventName === 'Network.loadingFinished') {
    if (typeof event.encodedDataLength === 'number') entry.encodedBytes = event.encodedDataLength;
    entry.state = 'complete';
    void readCapturedBody(tabId, capture, entry);
  } else if (eventName === 'Network.loadingFailed') {
    entry.state = 'failed';
    entry.body = { outcome: 'unavailable', reason: 'The request failed' };
  }
}

/** Ends the tab's capture. Resolves true when a page request still in flight could not be told to stop. */
async function stopNetworkCaptureUnlocked(tabId: number, expected?: NetworkCapture): Promise<boolean> {
  const capture = networkCaptures.get(tabId);
  if (!capture || (expected !== undefined && capture !== expected)) return false;
  networkCaptures.delete(tabId);
  capture.closed = true;
  globalThis.clearTimeout(capture.timer);
  globalThis.chrome.debugger.onEvent.removeListener(capture.listener);
  capture.entries.clear();
  capture.byCdpId.clear();
  capture.anchors.clear();
  capture.anchorsByCdp.clear();
  capture.retainedBytes = 0;
  let cancelFailed = false;
  if (capture.inflight) {
    // Delivered only when the page confirms the abort or the marker that makes a request not yet begun return unsent.
    try {
      const reply = asRecord(
        await withDeadline(
          globalThis.chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: cancelExpression(capture.inflight.operation),
            returnByValue: true,
          }),
          CANCEL_DEADLINE_MS,
        ),
      );
      cancelFailed = reply?.exceptionDetails !== undefined || asRecord(reply?.result)?.value !== true;
    } catch {
      cancelFailed = true;
    }
    if (cancelFailed) capture.cancelFailed = true;
  }
  await capture.release();
  return cancelFailed;
}

async function stopNetworkCapture(tabId: number, expected?: NetworkCapture): Promise<boolean> {
  if (expected === undefined) {
    nextNetworkCaptureGeneration(tabId);
  }
  return withNetworkCaptureLock(tabId, () => stopNetworkCaptureUnlocked(tabId, expected));
}

/** Ends a tab's capture and releases its debugger hold: the tab closed, Chrome detached, or the caller stopped it. */
export async function forgetNetworkCapture(tabId: number): Promise<void> {
  await stopNetworkCapture(tabId);
}

async function startNetworkCapture(
  tabId: number,
  captureId: string,
  filter: { origin: string; pathPrefix: string },
  maxBodyBytes: number,
  replayable: boolean,
): Promise<void> {
  const startGeneration = nextNetworkCaptureGeneration(tabId);
  await withNetworkCaptureLock(tabId, async () => {
    if (networkCaptureGenerations.get(tabId) !== startGeneration) {
      return;
    }
    await stopNetworkCaptureUnlocked(tabId);
    if (networkCaptureGenerations.get(tabId) !== startGeneration) {
      return;
    }
    const release = await acquireDebuggerSession(tabId);
    if (networkCaptureGenerations.get(tabId) !== startGeneration) {
      await release();
      return;
    }
    const listener = (source: chrome.debugger.Debuggee, eventName: string, params?: object) => {
      if (source.tabId === tabId) captureEvent(tabId, capture, eventName, asRecord(params) ?? {});
    };
    const timer = globalThis.setTimeout(() => void stopNetworkCapture(tabId, capture), CAPTURE_LIFETIME_MS);
    const capture: NetworkCapture = {
      captureId,
      ...filter,
      maxBodyBytes,
      expiresAt: Date.now() + CAPTURE_LIFETIME_MS,
      generation: 0,
      retainedBytes: 0,
      entries: new Map(),
      byCdpId: new Map(),
      listener,
      release,
      timer,
      replayable,
      anchors: new Map(),
      anchorsByCdp: new Map(),
      replaysUsed: 0,
      closed: false,
    };
    globalThis.chrome.debugger.onEvent.addListener(listener);
    try {
      await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.enable', {});
      await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});
    } catch (error) {
      globalThis.clearTimeout(timer);
      globalThis.chrome.debugger.onEvent.removeListener(listener);
      await release();
      throw error;
    }
    if (networkCaptureGenerations.get(tabId) !== startGeneration) {
      capture.closed = true;
      globalThis.clearTimeout(timer);
      globalThis.chrome.debugger.onEvent.removeListener(listener);
      await release();
      return;
    }
    networkCaptures.set(tabId, capture);
  });
}

/** The tab's capture, or undefined once it has expired. */
async function activeNetworkCapture(tabId: number): Promise<NetworkCapture | undefined> {
  const capture = networkCaptures.get(tabId);
  if (capture && Date.now() >= capture.expiresAt) {
    await stopNetworkCapture(tabId, capture);
    return undefined;
  }
  return capture;
}

/** Starts a capture for the tab's current page, or returns why it cannot. */
async function armNetworkCapture(tabId: number, args: Record<string, unknown>): Promise<string | undefined> {
  let pageUrl: string | undefined;
  try {
    pageUrl = (await globalThis.chrome.tabs.get(tabId)).url;
  } catch {
    return 'The page URL could not be read';
  }
  const filter = captureFilter(args.urlPattern, pageUrl);
  if ('error' in filter) return filter.error;
  const captureId = args.captureId === undefined ? globalThis.crypto.randomUUID() : args.captureId;
  if (typeof captureId !== 'string' || !CAPTURE_NAME.test(captureId)) {
    return 'captureId must be 8 to 64 letters, digits, hyphens or underscores';
  }
  const maxBodyBytes = boundedInteger(args.maxResponseBodyBytes, CAPTURE_DEFAULT_BODY_BYTES, 1, CAPTURE_MAX_BODY_BYTES);
  const replayable = args.replayable === true;
  try {
    await startNetworkCapture(tabId, captureId, filter, maxBodyBytes, replayable);
  } catch (error) {
    return error instanceof Error ? error.message : 'Response capture could not start';
  }
  return undefined;
}

function captureView(capture: NetworkCapture): Record<string, unknown> {
  return {
    active: true,
    captureId: capture.captureId,
    origin: capture.origin,
    urlPattern: capture.pathPrefix,
    maxResponseBodyBytes: capture.maxBodyBytes,
    generation: capture.generation,
    expiresAt: new Date(capture.expiresAt).toISOString(),
  };
}

/** Metadata only: no request headers, cookies or post data, and no body. */
function capturedView(entry: CapturedResponse, capture?: NetworkCapture): Record<string, unknown> {
  const anchor = capture?.anchors.get(entry.id);
  return {
    id: entry.id,
    url: entry.url,
    method: entry.method,
    resourceType: entry.resourceType,
    timestamp: entry.timestamp,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    ...(entry.mimeType === undefined ? {} : { mimeType: entry.mimeType }),
    state: entry.state,
    ...(entry.dataEvents > 0 ? { bytes: entry.decodedBytes } : {}),
    // Only the names and types of values a replay may set, with numbers as the only values shown.
    ...(anchor?.state === 'ready' && anchor.fields.length > 0 ? { replayFields: anchor.fields } : {}),
  };
}

export async function listNetworkRequestsHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  let cancelFailed = false;
  if (args.captureResponseBodies === true) {
    const refusal = await armNetworkCapture(tabId, args);
    if (refusal !== undefined) return failure(refusal);
  } else if (args.captureResponseBodies === false) {
    // A named stop ends only the capture that name was given to, so a late stop never ends a newer capture.
    if (args.captureId === undefined || networkCaptures.get(tabId)?.captureId === args.captureId) {
      cancelFailed = await stopNetworkCapture(tabId);
    }
  }

  const state = extensionNetworkMonitorStates.get(tabId);
  let requests = Array.from(state?.requests.values() ?? []);

  const resourceType = typeof args.resourceType === 'string' ? args.resourceType : undefined;
  const urlPattern = typeof args.urlPattern === 'string' ? args.urlPattern : undefined;
  const method = typeof args.method === 'string' ? args.method : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;

  if (resourceType) {
    requests = requests.filter((request) => request.resourceType === resourceType);
  }
  if (urlPattern) {
    requests = requests.filter((request) => request.url.includes(urlPattern));
  }
  if (method) {
    requests = requests.filter((request) => request.method === method);
  }
  if (limit) {
    requests = requests.slice(0, limit);
  }

  const capture = await activeNetworkCapture(tabId);
  const captured = capture
    ? Array.from(capture.entries.values())
        .slice(0, limit)
        .map((entry) => capturedView(entry, capture))
    : [];

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          pageId: args.pageId,
          requestCount: requests.length,
          requests,
          ...(capture
            ? { capture: captureView(capture), captured }
            : args.captureResponseBodies === false
              ? { capture: { active: false, ...(cancelFailed ? { cleanup: 'cancel-failed' } : {}) } }
              : {}),
        }),
      },
    ],
  };
}

export async function getNetworkRequestHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const requestId = typeof args.requestId === 'string' ? args.requestId : undefined;
  if (!requestId) {
    return {
      content: [{ type: 'text', text: 'requestId is required' }],
      isError: true,
    };
  }

  if (requestId.startsWith(CAPTURE_ID_PREFIX)) {
    const capture = await activeNetworkCapture(tabId);
    const entry = capture?.entries.get(requestId);
    if (!entry) {
      return failure(
        `Captured response "${requestId}" not found. Arm browser_list_network_requests captureResponseBodies before the request is made.`,
      );
    }
    const view = capturedView(entry, capture);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(args.includeResponseBody === true ? { ...view, responseBody: entry.body } : view),
        },
      ],
    };
  }
  if (args.includeResponseBody === true) {
    return failure(
      'Response bodies are kept only for captured cap-N ids: arm browser_list_network_requests captureResponseBodies, trigger the request, then read its cap-N id.',
    );
  }

  const request = extensionNetworkMonitorStates.get(tabId)?.requests.get(requestId);
  if (!request) {
    return {
      content: [
        {
          type: 'text',
          text: `Network request "${requestId}" not found for page "${JSON.stringify(args.pageId ?? '')}"`,
        },
      ],
      isError: true,
    };
  }

  return {
    content: [{ type: 'text', text: JSON.stringify(request) }],
  };
}

/** The origin the tab is on now, or undefined when it cannot be read. */
async function tabOrigin(tabId: number): Promise<string | undefined> {
  try {
    return new URL((await globalThis.chrome.tabs.get(tabId)).url ?? '').origin;
  } catch {
    return undefined;
  }
}

/** Rejects when the work has not answered in time. The page request has its own, shorter deadline. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.tryPromise({
        try: () => work,
        catch: (error) => ({ _tag: 'PageRequestError' as const, error }),
      }),
      Effect.sleep(ms).pipe(
        Effect.flatMap(() =>
          Effect.fail({
            _tag: 'PageRequestTimeout' as const,
            error: new Error('The page request did not answer in time'),
          }),
        ),
      ),
    ),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

const PAGE_FAILURES = {
  origin: 'The page is no longer on the capture origin.',
  redirect: 'The page redirected the request.',
  aborted: 'The page request was aborted.',
  error: 'The page request failed.',
} as const;

/** What a finished page request means for the caller: a body outcome, and whether the anchor may go on. */
function pageBody(outcome: Extract<PageOutcome, { kind: 'response' | 'tooLarge' }>, limit: number): CaptureBody {
  if (outcome.kind === 'tooLarge') return { outcome: 'tooLarge', bytes: outcome.bytes, limit };
  if (outcome.status !== 200) return { outcome: 'unavailable', reason: `The page answered HTTP ${outcome.status}` };
  if (outcome.mimeType === undefined || !CAPTURE_JSON_MIME.test(outcome.mimeType)) {
    return { outcome: 'unsupported', reason: 'Only JSON responses are accepted' };
  }
  if (outcome.text === undefined || outcome.text === '') {
    return { outcome: 'unsupported', reason: 'The response body is empty' };
  }
  return readableBody({ body: outcome.text, base64Encoded: false }, limit);
}

/**
 * Fetches an anchored page request again from inside its own page. The caller names the capture, the request, one of
 * its listed fields and the value to write there; nothing else of the request changes. The request
 * template, headers and body never leave the extension, and a failed page closes the anchor so it is never retried.
 */
export async function replayCapturedRequestHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) return failure('No active tab');
  const capture = await activeNetworkCapture(tabId);
  if (!capture || typeof args.captureId !== 'string' || capture.captureId !== args.captureId) {
    return failure('Capture not found: arm the capture again before replaying.');
  }
  const requestId = typeof args.requestId === 'string' ? args.requestId : '';
  const anchor = capture.anchors.get(requestId);
  if (!anchor || anchor.state === 'pending') {
    return failure('That request is not replayable: arm with replayable and let the page finish the request.');
  }
  if (capture.inflight) return failure('A replay is already in flight on this capture.');
  if (anchor.state === 'closed')
    return failure('That request is closed after a failed page: let the page make it again.');
  if (capture.replaysUsed >= REPLAY_MAX_PAGES) {
    return failure(`The replay budget of ${REPLAY_MAX_PAGES} pages for this capture is used up.`);
  }
  const field = typeof args.field === 'string' ? args.field : '';
  const patched = patchTemplate(anchor.template, field, args.value);
  if (!patched) {
    return failure('That field is not a listed value of this request, or the value does not fit it.');
  }
  if (!new URL(patched.url).pathname.startsWith(capture.pathPrefix)) {
    return failure('That change would take the request outside the capture urlPattern.');
  }

  const operation = globalThis.crypto.randomUUID();
  const generation = capture.generation;
  // Claimed before the first await, so a second call can never start beside this one.
  capture.inflight = { operation };
  const ended = (): boolean =>
    networkCaptures.get(tabId) !== capture ||
    capture.closed ||
    capture.generation !== generation ||
    capture.anchors.get(anchor.id) !== anchor;
  const endedFailure = (): CallToolResult =>
    failure(
      capture.cancelFailed
        ? 'The capture ended and the page request could not be cancelled; it stops by itself within 20 seconds.'
        : 'The capture ended while the page request was running.',
    );
  try {
    if ((await tabOrigin(tabId)) !== capture.origin) return failure('The tab is no longer on the capture origin.');
    if (ended()) return endedFailure();
    // From here the request goes out and counts, even if its answer is lost.
    capture.replaysUsed += 1;
    const expression = replayExpression(
      {
        method: anchor.template.method,
        url: patched.url,
        headers: anchor.template.headers,
        ...(patched.postData !== undefined || anchor.template.postData !== undefined
          ? { postData: patched.postData ?? anchor.template.postData }
          : {}),
      },
      { origin: capture.origin, maxBytes: capture.maxBodyBytes, timeoutMs: REPLAY_TIMEOUT_MS, operation },
    );
    let reply: unknown;
    let sendFailed = false;
    try {
      reply = await withDeadline(
        globalThis.chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        }),
        REPLAY_TIMEOUT_MS + 5_000,
      );
    } catch {
      sendFailed = true;
    }
    if (ended()) return endedFailure();
    if ((await tabOrigin(tabId)) !== capture.origin) {
      anchor.state = 'closed';
      return failure('The tab left the capture origin while the page request was running.');
    }
    if (ended()) return endedFailure();
    const close = (text: string): CallToolResult => {
      anchor.state = 'closed';
      return failure(text);
    };
    if (sendFailed) return close('The browser could not run the page request.');
    const record = asRecord(reply);
    if (record?.exceptionDetails !== undefined) return close('The page could not run the request.');
    const outcome = readPageOutcome(asRecord(record?.result)?.value);
    if (outcome === undefined) return close('The page returned an unreadable answer.');
    if (
      outcome.kind === 'origin' ||
      outcome.kind === 'redirect' ||
      outcome.kind === 'aborted' ||
      outcome.kind === 'error'
    ) {
      return close(PAGE_FAILURES[outcome.kind]);
    }
    const responseBody = pageBody(outcome, capture.maxBodyBytes);
    if (responseBody.outcome !== 'ok') anchor.state = 'closed';
    const bytes =
      responseBody.outcome === 'ok' || (responseBody.outcome === 'tooLarge' && responseBody.bytes !== undefined)
        ? responseBody.bytes
        : undefined;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            captureId: capture.captureId,
            requestId: anchor.id,
            field,
            value: patched.value,
            status: outcome.status,
            ...(outcome.mimeType === undefined ? {} : { mimeType: outcome.mimeType }),
            ...(bytes === undefined ? {} : { bytes }),
            responseBody,
            used: capture.replaysUsed,
            remaining: REPLAY_MAX_PAGES - capture.replaysUsed,
          }),
        },
      ],
    };
  } finally {
    capture.inflight = undefined;
  }
}

export async function listConsoleMessagesHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  await ensureConsoleMonitoring(tabId);
  let messages = await readConsoleMessages(tabId);

  const type = typeof args.type === 'string' ? args.type : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;

  if (type) {
    messages = messages.filter((message) => message.type === type);
  }
  if (limit) {
    messages = messages.slice(0, limit);
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          pageId: args.pageId,
          messageCount: messages.length,
          messages,
        }),
      },
    ],
  };
}

export async function waitForResponseHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const timeout = typeof args.timeout === 'number' ? args.timeout : DEFAULT_TOOL_TIMEOUT_MS;
  const url = typeof args.url === 'string' ? args.url : undefined;
  const method = typeof args.method === 'string' ? args.method : undefined;
  const status = typeof args.status === 'number' ? args.status : undefined;
  const urlPatternInput = args.urlPattern as { source?: string; flags?: string } | undefined;
  const urlPattern = urlPatternInput?.source
    ? new RegExp(urlPatternInput.source, urlPatternInput.flags ?? '')
    : undefined;

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  try {
    releaseDebugger = await acquireDebuggerSession(tabId);
    await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.enable', {});

    const payload = await Effect.runPromise(
      Effect.callback<Record<string, unknown>, { readonly _tag: 'WaitForResponseTimeout'; readonly error: Error }>(
        (resume) => {
          const timer = setTimeout(() => {
            cleanup();
            resume(
              Effect.fail({
                _tag: 'WaitForResponseTimeout',
                error: new Error(`Timed out after ${timeout}ms waiting for response`),
              }),
            );
          }, timeout);

          const cleanup = () => {
            clearTimeout(timer);
            globalThis.chrome.debugger.onEvent.removeListener(listener);
          };

          const listener = (source: chrome.debugger.Debuggee, eventName: string, eventParams?: object) => {
            const params = eventParams as Record<string, unknown> | undefined;
            if (source.tabId !== tabId || eventName !== 'Network.responseReceived') {
              return;
            }

            const response = params?.response as { url?: string; status?: number } | undefined;
            const request = params?.request as { method?: string } | undefined;
            const responseUrl = response?.url ?? '';
            const responseStatus = response?.status;
            const responseMethod = request?.method;

            const urlMatches = url ? responseUrl === url : urlPattern ? urlPattern.test(responseUrl) : true;
            const methodMatches = method ? responseMethod === method : true;
            const statusMatches = status ? responseStatus === status : true;

            if (!urlMatches || !methodMatches || !statusMatches) {
              return;
            }

            cleanup();
            resume(
              Effect.succeed({
                url: responseUrl,
                status: responseStatus ?? null,
                method: responseMethod ?? null,
              }),
            );
          };

          globalThis.chrome.debugger.onEvent.addListener(listener);
          return Effect.sync(cleanup);
        },
      ),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });

    await releaseDebugger();

    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
  } catch (error) {
    await releaseDebugger?.();

    return {
      content: [{ type: 'text', text: error instanceof Error ? error.message : 'Wait for response failed' }],
      isError: true,
    };
  }
}

export async function getStorageStateHandler(
  _args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  try {
    releaseDebugger = await acquireDebuggerSession(tabId);
    await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.enable', {});

    const cookiesResult = (await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.getAllCookies', {})) as {
      cookies?: unknown[];
    };
    const [scriptResult] = await globalThis.chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => ({
        origin: window.location.origin,
        url: window.location.href,
        localStorage: Object.fromEntries(
          Array.from({ length: window.localStorage.length }, (_, index) => {
            const key = window.localStorage.key(index) ?? `key-${index}`;
            return [key, window.localStorage.getItem(key)];
          }),
        ),
        sessionStorage: Object.fromEntries(
          Array.from({ length: window.sessionStorage.length }, (_, index) => {
            const key = window.sessionStorage.key(index) ?? `key-${index}`;
            return [key, window.sessionStorage.getItem(key)];
          }),
        ),
      }),
    });

    await releaseDebugger();

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            cookies: cookiesResult.cookies ?? [],
            origins: [scriptResult?.result ?? {}],
          }),
        },
      ],
    };
  } catch (error) {
    await releaseDebugger?.();

    return {
      content: [{ type: 'text', text: error instanceof Error ? error.message : 'Get storage state failed' }],
      isError: true,
    };
  }
}

export async function clearStorageStateHandler(
  _args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  try {
    releaseDebugger = await acquireDebuggerSession(tabId);
    await globalThis.chrome.debugger.sendCommand({ tabId }, 'Network.clearBrowserCookies', {});

    const origin = await getOrigin(tabId);
    if (origin) {
      await globalThis.chrome.debugger.sendCommand({ tabId }, 'Storage.clearDataForOrigin', {
        origin,
        storageTypes: 'all',
      });
    }

    await releaseDebugger();

    await globalThis.chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        window.localStorage.clear();
        window.sessionStorage.clear();
      },
    });

    return {
      content: [{ type: 'text', text: JSON.stringify({ cleared: true, origin }) }],
    };
  } catch (error) {
    await releaseDebugger?.();

    return {
      content: [{ type: 'text', text: error instanceof Error ? error.message : 'Clear storage state failed' }],
      isError: true,
    };
  }
}
