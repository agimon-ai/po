import { api } from '../../../../../../generated/client.native';
import { RUN_ID_PARAM } from '../../../../../constants/webRunnerLog';
import {
  RUNNER_LOG_PARAMS,
  runnerApiErrorCode,
  type RunnerLogQueryParams,
  type RunnerLogResult,
} from '../../../../../types/webRunnerLog';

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
