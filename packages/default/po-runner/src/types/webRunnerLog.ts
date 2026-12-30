import type { LogSlice } from './logReader';

/**
 * The runner log API, shared by this package's session-scoped routes and its
 * cockpit plugin. The two halves run in different processes, so the wire
 * vocabulary is declared here: the browser half may reach `src/types` and
 * nothing else on the server side.
 *
 * Where the routes live is not here. That is `src/types/apiRoutes`, which both
 * halves read, and the generated client turns into the URLs the page addresses.
 * The file a run writes to is still read from its metadata record by the server
 * alone.
 */

/**
 * One chunk of an attached pane's output.
 *
 * Base64 because these are terminal bytes, escape sequences and all, and a
 * server-sent event is a line-oriented text frame that would mangle them.
 */
export interface RunnerScreenEvent {
  chunk: string;
  /** Byte offset just past this chunk, so a reconnect resumes rather than replays. */
  offset?: number;
  generation?: string;
  reset?: boolean;
  /** Terminal output could not be confirmed sealed. */
  incomplete?: boolean;
  ended?: boolean;
}

/** A finite byte slice for sealed HTTP followers. Decode chunks incrementally, not independently. */
export interface RunnerOutputResponse {
  /** Base64 bytes, preserving split UTF-8 characters and terminal escape sequences. */
  chunk: string;
  offset: number;
  /** The file was replaced or became shorter than the requested offset; discard the previous display/decoder state. */
  reset: boolean;
  /** Opaque file identity. Send back on a later read to detect replacement, including regrowth. */
  generation?: string;
  exists: boolean;
  /** More bytes were present at read time; request the next slice before waiting. */
  hasMore: boolean;
  /** True only once the runner ended and all available bytes have been read. */
  ended: boolean;
  incomplete?: boolean;
}

/** The body of a keystroke POST. Text, not key codes: the pane wants bytes. */
export interface RunnerInputRequest {
  text: string;
}

/** The named SSE event carrying a RunnerScreenEvent payload. */

/**
 * A log request as query parameters. `grep` is a literal substring, not a
 * regular expression, because that is what the reader matches; `lines` bounds
 * the answer to the last N lines of whatever survived the filter.
 */
export interface RunnerLogQueryParams {
  lines?: number;
  grep?: string;
  ignoreCase?: boolean;
  contextLines?: number;
}

/** The slice the log route answers with, plus which runner it came from. */
export interface RunnerLogResponse extends LogSlice {
  runId: string;
  generation?: string;
  /** True while the runner is still writing, so the page knows following is worth offering. */
  running: boolean;
}

/**
 * Why a log read gave no slice, so a panel can stay calm about a hub that is
 * only unreachable (`offline`, status 0) or a log that is gone (`missing`,
 * 404), and alarm only on a real failure (`error`).
 */
export type RunnerLogErrorKind = 'offline' | 'missing' | 'error';

/** One log read: the slice, or why there is none. An empty error is a request the caller abandoned. */
export type RunnerLogResult =
  | { slice: RunnerLogResponse }
  | { error: string; kind: RunnerLogErrorKind; code?: RunnerApiErrorCode };

/**
 * Why a runner route refused, stable across wording and locale. The page
 * translates by code; `error` stays the English sentence for logs and for a
 * client that predates the code.
 */
export type RunnerApiErrorCode =
  | 'unavailable'
  | 'not_found'
  | 'not_attachable'
  | 'bad_offset'
  | 'no_output'
  | 'bad_input'
  | 'input_too_large'
  | 'input_rejected';

/** Every runner route's error body. */
export interface RunnerApiError {
  error: string;
  code: RunnerApiErrorCode;
}

const RUNNER_API_ERROR_CODES: ReadonlySet<string> = new Set<RunnerApiErrorCode>([
  'unavailable',
  'not_found',
  'not_attachable',
  'bad_offset',
  'no_output',
  'bad_input',
  'input_too_large',
  'input_rejected',
]);

/** The code an error body carried, or undefined for an older hub or a foreign body. */
export function runnerApiErrorCode(data: unknown): RunnerApiErrorCode | undefined {
  if (typeof data !== 'object' || data === null || !('code' in data)) return undefined;
  const { code } = data;
  return typeof code === 'string' && RUNNER_API_ERROR_CODES.has(code) ? (code as RunnerApiErrorCode) : undefined;
}

/**
 * One server-sent event on the follow stream: the lines appended since the last
 * one. The stream never filters: a page that sets a query stops following and
 * reads a filtered slice instead, because grep with context is a whole-file
 * answer and cannot be assembled from a chunk at a time.
 */
export interface RunnerLogStreamEvent {
  /** Appended lines, in order; empty when the event only reports the runner ending. */
  lines: string[];
  /**
   * Byte offset just past the last line in this event.
   *
   * A follower that loses the stream resumes here. Without it the page could
   * only fall back to the offset its last slice reported, which every line
   * delivered since has already moved past, so a reconnect would replay them.
   */
  offset?: number;
  generation?: string;
  reset?: boolean;
  truncated?: boolean;
  incomplete?: boolean;
  ended?: boolean;
}

/** The named SSE event carrying a RunnerLogStreamEvent payload. */

/**
 * The named SSE event that carries nothing.
 *
 * A runner can be alive and silent for minutes, which on the wire is
 * indistinguishable from a connection that died. This is sent on a timer so
 * the socket keeps proving itself. Readers that only listen for `append`
 * ignore it, which is what makes it safe to add.
 */

/** Query parameter names, shared so the page and the route cannot drift apart. */
export const RUNNER_LOG_PARAMS = {
  lines: 'lines',
  grep: 'grep',
  ignoreCase: 'ignoreCase',
  contextLines: 'contextLines',
  from: 'from',
  generation: 'generation',
} as const;
