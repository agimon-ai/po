/**
 * The phone's warnings, errors and uncaught exceptions, shipped as OTLP/JSON to the host's po-log
 * ingest route so they land in the same log sink as the server's own records.
 *
 * Best effort by design: records queue while no host is connected, the oldest drop when the queue is
 * full, and a failed send is discarded. Nothing here may log through `console`, or a broken host
 * would feed its own failure back into the queue.
 *
 * A record about one computer goes only to that computer. A record about the phone itself goes to
 * the connected computer only while there is exactly one; with several it stays on the phone.
 */

const LOGS_ROUTE = '/api/plugins/log/v1/logs';
const MAX_QUEUE = 200;
const MAX_BATCH = 50;
const MAX_MESSAGE = 4000;
const FLUSH_DELAY_MS = 5000;
const FLUSH_TIMEOUT_MS = 10_000;

/** `debug` is dev-only unless overridden; `info` carries rollups; everything else is warn or worse. */
export type NativeLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export type NativeMinimumLogLevel = 'trace' | NativeLogLevel | 'none';
/** Posts one OTLP/JSON body to the host; bound per live connection. */
export type NativeLogSend = (target: string, body: string, signal?: AbortSignal) => Promise<Response>;

interface OtlpAttribute {
  key: string;
  value: { stringValue: string } | { doubleValue: number };
}

interface OtlpLogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: OtlpAttribute[];
}

const SEVERITY: Record<NativeLogLevel, number> = { debug: 5, info: 9, warn: 13, error: 17, fatal: 21 };
const LEVEL_RANK: Record<NativeMinimumLogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

function defaultNativeMinimumLogLevel(): NativeMinimumLogLevel {
  return (globalThis as { __DEV__?: boolean }).__DEV__ === true ? 'debug' : 'info';
}

let minimumLogLevel: NativeMinimumLogLevel = defaultNativeMinimumLogLevel();

export function getNativeMinimumLogLevel(): NativeMinimumLogLevel {
  return minimumLogLevel;
}

export function setNativeMinimumLogLevel(level: NativeMinimumLogLevel): void {
  minimumLogLevel = level;
}

export function isNativeLogLevelEnabled(level: NativeLogLevel): boolean {
  return minimumLogLevel !== 'none' && LEVEL_RANK[level] >= LEVEL_RANK[minimumLogLevel];
}

/** Live senders by computer; a reconnect binds a newer one on top. */
const senders = new Map<string, NativeLogSend[]>();
const queue: Array<{ hostId?: string; record: OtlpLogRecord }> = [];
let resource: OtlpAttribute[] = [{ key: 'service.name', value: { stringValue: 'po-native' } }];
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;
let installed = false;

function attributes(values: Record<string, string | number>): OtlpAttribute[] {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: typeof value === 'number' ? { doubleValue: value } : { stringValue: value },
  }));
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The one computer a record may go to, if any is connected. */
function destination(hostId: string | undefined): string | undefined {
  if (hostId !== undefined) return senders.has(hostId) ? hostId : undefined;
  return senders.size === 1 ? senders.keys().next().value : undefined;
}

function schedule(): void {
  if (timer !== undefined || sending || !queue.some((entry) => destination(entry.hostId) !== undefined)) return;
  timer = setTimeout(() => {
    timer = undefined;
    void flushNativeLogs();
  }, FLUSH_DELAY_MS);
}

/** Queues one record. `error` adds the OTel exception attributes the sink files as an issue. */
export function recordNativeLog(
  level: NativeLogLevel,
  message: string,
  error?: unknown,
  extra: Record<string, string | number> = {},
  /** The paired computer this record is about; omitted for the phone itself. */
  hostId?: string,
): void {
  if (!isNativeLogLevelEnabled(level)) return;
  const exception =
    error instanceof Error
      ? {
          'exception.type': error.name,
          'exception.message': error.message.slice(0, MAX_MESSAGE),
          ...(error.stack === undefined ? {} : { 'exception.stacktrace': error.stack.slice(0, MAX_MESSAGE) }),
        }
      : {};
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push({
    ...(hostId === undefined ? {} : { hostId }),
    record: {
      timeUnixNano: `${Date.now()}000000`,
      severityNumber: SEVERITY[level],
      severityText: level,
      body: { stringValue: message.slice(0, MAX_MESSAGE) },
      attributes: attributes({ ...extra, ...exception }),
    },
  });
  schedule();
}

/**
 * Sends one batch to the computer the oldest deliverable record belongs to and reports whether it
 * took the batch. Never throws: a refused or failed batch is dropped rather than retried.
 */
export async function flushNativeLogs(): Promise<boolean> {
  const first = queue.find((entry) => destination(entry.hostId) !== undefined);
  const target = first && destination(first.hostId);
  const send = target === undefined ? undefined : senders.get(target)?.at(-1);
  if (sending || send === undefined) return false;
  sending = true;
  const batch: OtlpLogRecord[] = [];
  for (let index = 0; index < queue.length && batch.length < MAX_BATCH;) {
    if (destination(queue[index]!.hostId) === target) batch.push(queue.splice(index, 1)[0]!.record);
    else index += 1;
  }
  const body = JSON.stringify({
    resourceLogs: [
      { resource: { attributes: resource }, scopeLogs: [{ scope: { name: 'po-native' }, logRecords: batch }] },
    ],
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Native log export timed out.')), FLUSH_TIMEOUT_MS);
  try {
    const response = await send(LOGS_ROUTE, body, controller.signal);
    // A computer that refuses this phone's logs is not asked again on this connection.
    if (response.status === 401 || response.status === 403) senders.delete(target!);
    return response.ok;
  } catch {
    // Report the dequeued batch as undelivered, just like a non-OK response. Do not retry
    // or log the failure: console capture would enqueue another record for the broken sender.
    return false;
  } finally {
    clearTimeout(timeout);
    sending = false;
    schedule();
  }
}

/** Makes a live connection the destination for its computer; the returned function unbinds it on close. */
export function bindNativeLogSend(send: NativeLogSend, hostId = ''): () => void {
  senders.set(hostId, [...(senders.get(hostId) ?? []), send]);
  schedule();
  return () => {
    const bound = senders.get(hostId) ?? [];
    const index = bound.lastIndexOf(send);
    if (index !== -1) bound.splice(index, 1);
    if (bound.length === 0) senders.delete(hostId);
  };
}

interface ErrorUtilsLike {
  getGlobalHandler(): (error: unknown, isFatal?: boolean) => void;
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
}

/**
 * Mirrors `console.warn`, `console.error` and React Native's uncaught-error handler into the queue.
 * The originals still run, so LogBox and the device console behave as before. Idempotent.
 */
export function installNativeLogCapture(resourceAttributes: Record<string, string> = {}): void {
  if (installed) return;
  installed = true;
  resource = attributes({ 'service.name': 'po-native', ...resourceAttributes });
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      recordNativeLog(
        level,
        args.map(describe).join(' '),
        args.find((arg) => arg instanceof Error),
      );
      original(...args);
    };
  }
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
  if (errorUtils === undefined) return;
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    recordNativeLog(isFatal ? 'fatal' : 'error', describe(error), error);
    // A fatal error may end the process before the timer fires.
    if (isFatal) void flushNativeLogs();
    previous(error, isFatal);
  });
}
