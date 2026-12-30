import { sealedHttpSession } from './sealedSession';
import type { SessionCommandTelemetryEvent } from './sessionProtocolCommands';
import type { UiTraceRecord } from './uiTrace';

const ROUTE = '/api/telemetry/browser';
const FETCH_FAILURE_MARK = 'po.telemetry.fetch_failed';
const MAX_QUEUE = 32;
const MAX_BATCH = 10;
const SEND_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;

const MAX_ERROR_NAME_LENGTH = 120;
const MAX_SESSION_ID_LENGTH = 64;

export type BrowserPerformanceEventName =
  | 'web.browser.ready'
  | 'web.browser.protocol_ready'
  | 'web.browser.session_socket_ready'
  | 'web.browser.reconnect'
  | 'web.browser.update_required'
  | 'web.browser.backlog'
  | 'web.browser.plugin_mounts'
  | 'web.browser.transcript_page'
  | 'web.browser.transcript_render'
  | 'web.browser.telemetry_drop'
  | 'web.browser.compact_submit'
  | 'web.browser.compact_ack'
  | 'web.browser.compact_binding_released';

const BROWSER_ERROR_EVENT = 'web.browser.error';

type BrowserErrorSource = 'window_error' | 'unhandled_rejection' | 'session_socket' | 'session_avatar';

export interface BrowserPerformanceEvent {
  name: BrowserPerformanceEventName;
  duration_ms?: number;
  count?: number;
  /** Named scalars the route keeps (up to 12); the server sanitizer hashes identifiers such as `session_id`. */
  attributes?: Record<string, string | number>;
}

/** Only what the route keeps: where it was thrown and its class, never its message or stack. */
interface BrowserErrorEvent {
  name: typeof BROWSER_ERROR_EVENT;
  source: BrowserErrorSource;
  error_name: string;
  session_id?: string;
}

/** One store or component rollup from `uiTrace`, under the browser event prefix the route accepts. */
interface BrowserUiTraceEvent {
  name: 'web.browser.ui_store_updates' | 'web.browser.ui_renders';
  level?: 'warn';
  attributes: Record<string, string | number>;
}

type BrowserTelemetryEvent = BrowserPerformanceEvent | BrowserErrorEvent | BrowserUiTraceEvent;

const queue: BrowserTelemetryEvent[] = [];
let dropped = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;
let retryDelayMs = SEND_DELAY_MS;
let disabled = false;
const startedAt = performance.now();

/**
 * Stops browser telemetry for this page: queued events are dropped and new ones are ignored. A page with no
 * Po host behind it to receive them (a self-hosted Worker's shell) calls this before anything records.
 */
export function disableBrowserTelemetry(): void {
  disabled = true;
  queue.length = 0;
  dropped = 0;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

function schedule(delayMs = SEND_DELAY_MS): void {
  if (timer !== undefined || sending || queue.length === 0) return;
  timer = setTimeout(() => {
    timer = undefined;
    void flushBrowserTelemetry();
  }, delayMs);
}

export function browserReadyDuration(): number {
  return Math.max(0, performance.now() - startedAt);
}

function enqueue(event: BrowserTelemetryEvent): void {
  if (disabled) return;
  if (queue.length >= MAX_QUEUE) {
    queue.shift();
    dropped += 1;
  }
  queue.push(event);
  schedule();
}

export function recordBrowserPerformance(event: BrowserPerformanceEvent): void {
  enqueue({
    name: event.name,
    ...(event.duration_ms === undefined
      ? {}
      : { duration_ms: Math.max(0, Math.min(600_000, Math.round(event.duration_ms))) }),
    ...(event.count === undefined ? {} : { count: Math.max(0, Math.min(10_000, Math.round(event.count))) }),
    ...(event.attributes === undefined ? {} : { attributes: event.attributes }),
  });
}

/** Records bounded `/compact` command admission telemetry through the batched browser telemetry queue. */
export function recordBrowserSessionCommandEvent(event: SessionCommandTelemetryEvent): void {
  const attributes: Record<string, string | number> = {
    session_id: event.sessionId,
    command_id: event.commandId,
    ...(event.status ? { status: event.status } : {}),
    ...(event.taskId ? { task_id: event.taskId } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
  };
  recordBrowserPerformance({
    name: `web.browser.${event.event}`,
    attributes,
  });
}

/** The `uiTrace` sink for the cockpit: each rollup rides the same batched, capped queue. */
export function recordBrowserUiTrace(records: readonly UiTraceRecord[]): void {
  for (const record of records)
    enqueue({
      name: record.event === 'ui.renders' ? 'web.browser.ui_renders' : 'web.browser.ui_store_updates',
      ...(record.level === 'warn' ? { level: 'warn' as const } : {}),
      attributes: record.attributes,
    });
}

/** The class of a thrown value. Its message and stack stay in the page: they can carry user content. */
function errorName(thrown: unknown): string {
  if (thrown instanceof Error) return (thrown.name || 'Error').slice(0, MAX_ERROR_NAME_LENGTH);
  return typeof thrown === 'string' ? 'StringError' : 'ObjectError';
}

export function recordBrowserError(source: BrowserErrorSource, thrown: unknown, sessionId?: string | null): void {
  const session =
    typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= MAX_SESSION_ID_LENGTH
      ? sessionId
      : undefined;
  enqueue({
    name: BROWSER_ERROR_EVENT,
    source,
    error_name: errorName(thrown),
    ...(session === undefined ? {} : { session_id: session }),
  });
}

interface ErrorReportingOptions {
  target?: EventTarget;
  sessionId?: () => string | null;
}

/**
 * Reports what the cockpit throws, so a view that dies stops dying silently.
 *
 * React re-throws an uncaught render failure through `reportError`, so the
 * window listener covers the timeline going blank as well as ordinary async
 * throws. The reports are queued through the same batch, backoff, and drop
 * counter as performance events; a page that is failing repeatedly must not
 * turn into a request loop.
 */
export function installBrowserErrorReporting(options: ErrorReportingOptions = {}): () => void {
  const target = options.target ?? window;
  const sessionId = options.sessionId ?? (() => null);

  const onError = (event: Event): void => {
    const thrown = 'error' in event ? (event as ErrorEvent).error : undefined;
    const message = 'message' in event ? (event as ErrorEvent).message : undefined;
    recordBrowserError('window_error', thrown ?? message ?? 'Unknown error', sessionId());
  };
  const onRejection = (event: Event): void => {
    const reason = 'reason' in event ? (event as PromiseRejectionEvent).reason : undefined;
    recordBrowserError('unhandled_rejection', reason, sessionId());
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}

export async function flushBrowserTelemetry(): Promise<void> {
  if (sending || queue.length === 0) return;
  sending = true;
  if (dropped > 0) {
    queue.unshift({ name: 'web.browser.telemetry_drop', count: Math.min(dropped, 10_000) });
    dropped = 0;
    if (queue.length > MAX_QUEUE) queue.pop();
  }
  const events = queue.splice(0, MAX_BATCH);
  let retry = false;
  try {
    const response = await sealedHttpSession.fetch(ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, events }),
    });
    retry = response.status === 429 || response.status >= 500;
  } catch (error) {
    retry = true;
    // Keep one local diagnostic without feeding errors back into the failing transport.
    performance.clearMarks(FETCH_FAILURE_MARK);
    performance.mark(FETCH_FAILURE_MARK, { detail: { errorName: errorName(error), retryDelayMs } });
  } finally {
    if (retry) {
      for (const event of events.reverse()) queue.unshift(event);
      while (queue.length > MAX_QUEUE) {
        queue.pop();
        dropped += 1;
      }
    }
    sending = false;
    if (retry) {
      const delay = retryDelayMs;
      retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2);
      schedule(delay);
    } else {
      retryDelayMs = SEND_DELAY_MS;
      schedule();
    }
  }
}
