import { api } from '../../../../../../generated/client';

const FRONTEND_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitFrontendWarning(message: string, ...details: unknown[]): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : 'info';
  if (FRONTEND_LOG_RANK.warn < FRONTEND_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message, ...details);
}
import { RUN_ID_PARAM, RUNNER_LOG_STREAM_EVENT } from '../../../../../constants/webRunnerLog';
import {
  RUNNER_LOG_PARAMS,
  runnerApiErrorCode,
  type RunnerLogQueryParams,
  type RunnerLogResult,
  type RunnerLogStreamEvent,
} from '../../../../../types/webRunnerLog';
import { decodeChunk } from './screenApi';

/**
 * The page's half of this package's log API. The only place the cockpit talks
 * HTTP to the hub for a runner, so if the transport ever changes, it changes
 * here alone.
 *
 * The generated client owns every URL: a route is named, a session id selects
 * that session's own copy of the API, and the run id is a path parameter the
 * client substitutes and encodes. Nothing here spells a mount, a prefix or a
 * proxy parameter, which is what the four deleted URL builders each did by
 * hand.
 */

export type { RunnerLogResult };

const UNREACHABLE = 'The cockpit hub is unreachable.';
const NOT_FOUND = 404;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads one runner's log: the last N lines, or the lines matching a substring with context. */
export async function fetchRunnerLog(
  sessionId: string,
  runId: string,
  params: RunnerLogQueryParams = {},
  signal?: AbortSignal,
): Promise<RunnerLogResult> {
  const result = await api.session(sessionId).log({
    params: { [RUN_ID_PARAM]: runId },
    // An unset parameter is left out rather than sent empty: the route reads a
    // missing one as its own default, and an empty grep as no filter at all.
    query: {
      [RUNNER_LOG_PARAMS.lines]: params.lines,
      [RUNNER_LOG_PARAMS.grep]: params.grep === '' ? undefined : params.grep,
      [RUNNER_LOG_PARAMS.ignoreCase]: params.ignoreCase === true ? true : undefined,
      [RUNNER_LOG_PARAMS.contextLines]: params.contextLines,
    },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!result.ok) {
    // Status 0 is the transport never answering, which covers both a dead hub
    // and the caller replacing this request. An abort is the caller's own doing
    // and is reported as no answer rather than as a failure to show.
    if (result.status === 0) return { error: signal?.aborted === true ? '' : UNREACHABLE, kind: 'offline' };
    const code = runnerApiErrorCode(result.data);
    return {
      error: result.error === '' ? `The hub answered ${String(result.status)}.` : result.error,
      kind: result.status === NOT_FOUND ? 'missing' : 'error',
      ...(code === undefined ? {} : { code }),
    };
  }
  if (!isRecord(result.data) || typeof result.data.text !== 'string') {
    return { error: `The hub answered ${String(result.status)}.`, kind: 'error' };
  }
  return { slice: result.data };
}

/**
 * The whole log as one Blob, read in the same 64 KiB pages the follow fallback
 * uses. `/log/read` is not bound by the reader's result byte cap, so this reaches
 * lines a capped tail cannot.
 */
export async function downloadRunnerLog(sessionId: string, runId: string, signal?: AbortSignal): Promise<Blob> {
  const parts: BlobPart[] = [];
  let offset = 0;
  let generation: string | undefined;
  for (;;) {
    const result = await api.session(sessionId).logRead({
      params: { [RUN_ID_PARAM]: runId },
      query: { [RUNNER_LOG_PARAMS.from]: offset, [RUNNER_LOG_PARAMS.generation]: generation },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!result.ok) throw new Error(result.error === '' ? `The hub answered ${String(result.status)}.` : result.error);
    const read = result.data;
    if (read.reset) parts.length = 0;
    parts.push(new Uint8Array(decodeChunk(read.chunk)));
    if (!read.hasMore || (!read.reset && read.offset <= offset)) break;
    offset = read.offset;
    generation = read.generation;
  }
  return new Blob(parts, { type: 'text/plain' });
}

export interface RunnerLogFollow {
  close(): void;
}

/** Attempts before a dropped stream falls back to callable reads. */
const MAX_RETRIES = 5;
const RETRY_BASE_MS = 500;
const POLL_MS = 2_000;

/**
 * Follows a running log from the offset already read, so no line is missed
 * between the slice and the stream. The stream never filters; a page with a
 * query stops following and reads a filtered slice instead.
 *
 * A dropped connection is retried with backoff from the offset the last event
 * reported, not from the offset the page started at, so a reconnect resumes
 * instead of replaying. After retries are exhausted, callable reads take over.
 * A stream that never opened (a host whose stream URL the browser cannot
 * reach) is not retried: callable reads take over at once.
 * The browser's own EventSource retry cannot do this:
 * it reopens the URL it was given, whose offset is stale the moment a line
 * arrives, so each of its reconnects would duplicate everything since.
 */
export function followRunnerLog(
  sessionId: string,
  runId: string,
  from: number,
  handlers: { onEvent(event: RunnerLogStreamEvent): void; onWarn?(message: string, error?: unknown): void },
  initialGeneration?: string,
): RunnerLogFollow {
  let offset = from;
  let generation = initialGeneration;
  let retries = 0;
  let closed = false;
  let opened = false;
  let source: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const controller = new AbortController();
  let decoder = new TextDecoder();
  let pending = '';

  const deliver = (event: RunnerLogStreamEvent): void => {
    if (closed) return;
    handlers.onEvent(event);
    if (typeof event.offset === 'number') offset = event.offset;
    if (event.generation !== undefined || event.reset) generation = event.generation;
    if (event.ended === true) {
      closed = true;
      source?.close();
    }
  };

  // Callable reads use the client transport, including hosts whose stream URL
  // cannot be reached directly by EventSource.
  const poll = async (): Promise<void> => {
    if (closed) return;
    let delay = POLL_MS;
    try {
      const result = await api.session(sessionId).logRead({
        params: { [RUN_ID_PARAM]: runId },
        query: { [RUNNER_LOG_PARAMS.from]: offset, [RUNNER_LOG_PARAMS.generation]: generation },
        signal: controller.signal,
      });
      if (closed) return;
      if (!result.ok) {
        if ([401, 403, 404, 410].includes(result.status)) deliver({ lines: [], ended: true, incomplete: true });
        return;
      }
      const read = result.data;
      if (read.reset) {
        decoder = new TextDecoder();
        pending = '';
      }
      pending += decoder.decode(decodeChunk(read.chunk), { stream: !read.ended });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (read.ended && pending !== '') {
        lines.push(pending);
        pending = '';
      }
      deliver({
        lines,
        offset: read.offset,
        ...(read.generation === undefined ? {} : { generation: read.generation }),
        ...(read.reset ? { reset: true } : {}),
        ended: read.ended,
        ...(read.incomplete ? { incomplete: true } : {}),
      });
      if (read.hasMore) delay = 0;
    } catch (error) {
      if (!closed)
        (handlers.onWarn ?? emitFrontendWarning)('Runner log read failed; retrying from the last cursor.', error);
    } finally {
      if (!closed) timer = setTimeout(() => void poll(), delay);
    }
  };

  const open = (): void => {
    if (closed) return;
    let current: EventSource;
    try {
      current = new EventSource(
        api.session(sessionId).logStream.url({
          params: { [RUN_ID_PARAM]: runId },
          query: { [RUNNER_LOG_PARAMS.from]: offset, [RUNNER_LOG_PARAMS.generation]: generation },
        }),
      );
    } catch {
      void poll();
      return;
    }
    source = current;
    current.addEventListener('open', () => {
      opened = true;
    });
    current.addEventListener(RUNNER_LOG_STREAM_EVENT, (message) => {
      if (current !== source || closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse((message as MessageEvent<string>).data);
      } catch (error) {
        (handlers.onWarn ?? emitFrontendWarning)('Ignoring a malformed runner log event.', error);
        return;
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.lines)) return;
      const event = parsed as unknown as RunnerLogStreamEvent;
      opened = true;
      retries = 0;
      // Stand down before the server's final close reaches us as an error.
      deliver(event);
    });
    current.addEventListener('error', () => {
      current.close();
      if (current !== source || closed) return;
      retries += 1;
      if (!opened || retries > MAX_RETRIES) {
        void poll();
        return;
      }
      timer = setTimeout(open, RETRY_BASE_MS * 2 ** (retries - 1));
    });
  };

  open();
  return {
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      source?.close();
      controller.abort();
    },
  };
}
