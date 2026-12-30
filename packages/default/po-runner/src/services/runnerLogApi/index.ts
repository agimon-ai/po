import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Effect, Stream } from 'effect';
import { Hono } from 'hono';

import {
  DEFAULT_LINES,
  LOG_DIR_NAME,
  MAX_INPUT_CHARS,
  MAX_LINES,
  NOT_ATTACHABLE,
  RAW_LOG_SUFFIX,
  RUNNING_STATE,
  SAFE_SEGMENT,
  SCREEN_POLL_MS,
  STATE_EXTENSION,
  STATE_POLL_MS,
} from '../../constants/runnerLogApi';
import { RUN_ID_PARAM, RUNNER_API_BASE_PATH } from '../../constants/webRunnerLog';
import { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { readLogSeal } from '../../services/logFile';
import { LogReader } from '../../services/logReader';
import { isSealed, OutputCursor } from '../../services/logTail';
import { PtyBackendChain } from '../../services/ptyBackendChain';
import { RmuxBackend } from '../../services/rmuxBackend';
import { RunnerPaths, resolveRunnerStoreDirectory, runnerStateDirFor } from '../../services/runnerPaths';
import { requireRunnerHostPlatform, type RunnerHostPlatform } from '../../services/runnerPlatform';
import { supervisorPaths } from '../../services/runnerSupervisor';
import { TmuxBackend } from '../../services/tmuxBackend';
import { parseRunnerRecord } from '../../services/webRunnerRuns';
import { routes } from '../../types/apiRoutes';
import type { ILogReader, LogQuery } from '../../types/logReader';
import type { OutputPart } from '../../types/logTail';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import type { RunnerRecord } from '../../types/runnerRegistry';
import { RUNNER_LOG_PARAMS, type RunnerLogResponse, type RunnerOutputResponse } from '../../types/webRunnerLog';
import { base64, followOutput, sseResponse } from './follow';

/** Backends that expose a pane another process can read and write. */
const MULTIPLEXER_BACKENDS: readonly string[] = ['rmux', 'tmux'];
const SEAL_GRACE_MS = 2_000;

function sessionLogsDirectory(storeDir: string, sessionId: string, platform?: RunnerHostPlatform): string {
  const host = requireRunnerHostPlatform(platform, 'sessionLogsDirectory');
  return host.path.join(storeDir, sessionId, LOG_DIR_NAME);
}

async function stateModifiedAt(
  stateDir: string,
  runId: string,
  platform?: RunnerHostPlatform,
): Promise<number | undefined> {
  const host = requireRunnerHostPlatform(platform, 'stateModifiedAt');
  const target = host.path.join(stateDir, `${runId}${STATE_EXTENSION}`);
  const result = host.fs.statInfo
    ? await host.fs.statInfo(target, BACKGROUND_CONTEXT)
    : await host.fs.fileInfo(target, BACKGROUND_CONTEXT);
  return result.ok ? result.value.mtimeMs : undefined;
}

/** A log must stay inside its session even when a path component is a symlink. Missing files are normal. */
async function isSessionLog(file: string, logsDir: string, platform?: RunnerHostPlatform): Promise<boolean> {
  const host = requireRunnerHostPlatform(platform, 'isSessionLog');
  const resolved = host.path.resolve(file);
  if (resolved !== logsDir && !resolved.startsWith(`${logsDir}${host.path.sep}`)) return false;
  const info = await host.fs.fileInfo(file, BACKGROUND_CONTEXT);
  if (!info.ok) {
    // The sink has not created its output yet; a later request validates the created path again.
    return info.error.code === 'not_found';
  }
  if (info.value.kind === 'symlink') return false;
  const [realFile, realLogs] = await Promise.all([
    host.fs.canonicalPath(file, BACKGROUND_CONTEXT),
    host.fs.canonicalPath(logsDir, BACKGROUND_CONTEXT),
  ]);
  if (!realFile.ok || !realLogs.ok) {
    return (
      (!realFile.ok && realFile.error.code === 'not_found') || (!realLogs.ok && realLogs.error.code === 'not_found')
    );
  }
  return realFile.value.startsWith(`${realLogs.value}${host.path.sep}`);
}

/**
 * The log file a run wrote, or undefined when there is no such run or its
 * record points somewhere it has no business pointing.
 *
 * The record names its own log path, and that record is written by another
 * process, so the path is checked rather than trusted: it must sit inside this
 * session's own logs directory. Without that check a doctored record would
 * turn this route into an arbitrary file read.
 */
async function resolveLogFile(
  stateDir: string,
  logsDir: string,
  sessionId: string,
  runId: string,
  platform?: RunnerHostPlatform,
): Promise<RunnerRecord | undefined> {
  const host = requireRunnerHostPlatform(platform, 'resolveLogFile');
  const statePath = host.path.join(stateDir, `${runId}${STATE_EXTENSION}`);
  const read = await host.fs.readTextFile(statePath, BACKGROUND_CONTEXT);
  if (!read.ok) return undefined; // No such run in this session; the route answers 404.
  const record = parseRunnerRecord(read.value);
  if (record === undefined || record.id !== runId || record.sessionId !== sessionId) return undefined;
  if (!(await isSessionLog(record.logPath, logsDir, host))) return undefined;
  return record;
}

interface RunnerLogApiOptions {
  /** The session these routes answer for; the host owns exactly one. */
  sessionId: string;
  /** The store root; defaults to this environment's agent directory. */
  storeDir?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  logReader?: ILogReader;
  /**
   * Reaches a live pane to read its screen and send it input.
   *
   * A session API is handed nothing but its session id, so it cannot touch the
   * in-process PTY handles the extension holds. This talks to the multiplexer
   * over its own socket instead, the same way the CLI's `input` verb does,
   * which is what makes an attached pane reachable across processes at all.
   */
  pane?: IRmuxBackend;
  platform?: RunnerHostPlatform;
}

/** Rejects anything that could climb out of the session's own directory before a path is built. */
function isSafeSegment(value: string): boolean {
  return value !== '' && value !== '.' && value !== '..' && SAFE_SEGMENT.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberParam(value: string | undefined, fallback: number, max: number): number {
  const parsed = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, max);
}

function offsetParam(value: string | undefined): number | undefined {
  const offset = value === undefined ? 0 : Number(value);
  return (value === undefined || /^\d+$/u.test(value)) && Number.isSafeInteger(offset) && offset >= 0
    ? offset
    : undefined;
}

const badOffset = { error: 'Expected a non-negative safe integer byte offset.', code: 'bad_offset' };

function logQueryOf(url: URL): LogQuery {
  const grep = url.searchParams.get(RUNNER_LOG_PARAMS.grep) ?? undefined;
  return {
    lines: numberParam(url.searchParams.get(RUNNER_LOG_PARAMS.lines) ?? undefined, DEFAULT_LINES, MAX_LINES),
    ...(grep === undefined || grep === '' ? {} : { grep }),
    ignoreCase: url.searchParams.get(RUNNER_LOG_PARAMS.ignoreCase) === 'true',
    contextLines: numberParam(url.searchParams.get(RUNNER_LOG_PARAMS.contextLines) ?? undefined, 0, MAX_LINES),
  };
}

/**
 * This package's HTTP surface: one runner's log, as a bounded slice and as a
 * live tail.
 *
 * The routes are mounted inside one session's own server, so they name a runner
 * and nothing else; the session is the host, not a parameter. The reader only
 * ever returns the last N lines of what matched, so both routes stay bounded no
 * matter how large the file on disk is.
 *
 * Paths come from src/types/apiRoutes, the one table the browser's generated
 * client reads too, so this app and the cockpit cannot disagree about where a
 * route lives. They stay relative to the mount the host strips.
 */
export function createRunnerLogApi(options: RunnerLogApiOptions): Hono {
  const platform = requireRunnerHostPlatform(options.platform, 'createRunnerLogApi');
  const logReader = options.logReader ?? new LogReader(platform);
  const sessionId = options.sessionId;
  const environment = options.environment ?? {};
  const paths = new RunnerPaths(options.cwd, environment, platform);
  const storeDir = options.storeDir ?? resolveRunnerStoreDirectory(environment, platform);
  const stateDir =
    options.storeDir === undefined ? paths.stateDirectory(sessionId) : runnerStateDirFor(storeDir, sessionId, platform);
  const logsDir =
    options.storeDir === undefined
      ? paths.logDirectory(sessionId)
      : sessionLogsDirectory(storeDir, sessionId, platform);
  const app = new Hono();

  // Built on first use, not on mount: most sessions never attach to a pane,
  // and constructing this probes the filesystem for a multiplexer binary.
  let paneBackend: IRmuxBackend | undefined = options.pane;
  const pane = (): IRmuxBackend => {
    paneBackend ??= (() => {
      return new PtyBackendChain(
        new RmuxBackend(undefined, paths, environment, undefined, undefined, platform),
        new TmuxBackend(undefined, paths, undefined, environment, undefined, undefined, platform),
      );
    })();
    return paneBackend;
  };

  /** The record behind a request, or undefined when this session has no such run. */
  const runnerOf = async (runId: string): Promise<RunnerRecord | undefined> =>
    isSafeSegment(runId) ? resolveLogFile(stateDir, logsDir, sessionId, runId, platform) : undefined;

  /**
   * The owned pane whose recorded output a request may read.
   *
   * Same posture as the log routes: the record is written by another process,
   * so nothing on it is trusted until it is checked. The target must be one
   * this package owns, and the run must have been started
   * interactive. A non-interactive run has no terminal to type into, and a
   * subprocess-backed run has no pane at all.
   */
  const paneOf = async (runId: string): Promise<{ record: RunnerRecord; target: string } | undefined> => {
    const record = await runnerOf(runId);
    if (record === undefined || record.interactive !== true) return undefined;
    const target = record.backendTarget;
    if (target === undefined || !MULTIPLEXER_BACKENDS.includes(record.backend) || !isSafeSegment(target))
      return undefined;
    return { record, target };
  };
  const attachableOf = async (runId: string): Promise<{ record: RunnerRecord; target: string } | undefined> => {
    const owned = await paneOf(runId);
    return owned?.record.state === RUNNING_STATE ? owned : undefined;
  };

  async function completion(runId: string, record: RunnerRecord | undefined, screen: boolean) {
    const seal = await readLogSeal(supervisorPaths(stateDir, runId, platform).logDone, screen, platform);
    if (record === undefined) return { seal, expired: true };
    if (record.state === RUNNING_STATE) return { seal, expired: false };
    // Use the record mtime for old records without exit metadata and bound clock skew.
    const storedAt = await stateModifiedAt(stateDir, runId, platform);
    const finishedAt = Date.parse(record.exit?.finishedAt ?? '');
    const terminalAt = Math.min(Number.isFinite(finishedAt) ? finishedAt : Infinity, storedAt ?? Date.now());
    return { seal, expired: Date.now() - terminalAt >= SEAL_GRACE_MS };
  }

  const outputState = (part: OutputPart, state: Awaited<ReturnType<typeof completion>>) => {
    const sealed = isSealed(part, state.seal);
    const ended = !part.hasMore && (sealed || state.expired);
    return { ended, ...(ended && !sealed ? { incomplete: true } : {}) };
  };

  for (const [readRoute, streamRoute, screen] of [
    [routes.logRead, routes.logStream, false],
    [routes.screenRead, routes.screenStream, true],
  ] as const) {
    for (const route of [readRoute, streamRoute])
      app.get(route.path, async (context) => {
        const runId = context.req.param(RUN_ID_PARAM);
        // Completed panes remain readable; only input needs a live pane.
        const record = screen ? (await paneOf(runId))?.record : await runnerOf(runId);
        if (record === undefined)
          return context.json(
            screen
              ? { error: NOT_ATTACHABLE, code: 'not_attachable' }
              : { error: `No runner '${runId}' in this session.`, code: 'not_found' },
            404,
          );
        const from = offsetParam(context.req.query(RUNNER_LOG_PARAMS.from));
        if (from === undefined) return context.json(badOffset, 400);
        const file = screen ? `${record.logPath}${RAW_LOG_SUFFIX}` : record.logPath;
        if (!(await isSessionLog(file, logsDir, platform)))
          return context.json({ error: 'No readable output in this session.', code: 'no_output' }, 404);
        const cursor = () =>
          new OutputCursor(file, logsDir, from, context.req.query(RUNNER_LOG_PARAMS.generation), platform);

        if (route === readRoute) {
          const opened = cursor();
          try {
            const state = await completion(runId, record, screen);
            const part = await opened.read();
            const { bytes, offset, generation, reset, exists, hasMore } = part;
            const body: RunnerOutputResponse = {
              chunk: base64(bytes),
              offset,
              generation,
              reset,
              exists,
              hasMore,
              ...outputState(part, state),
            };
            return context.json(body);
          } finally {
            await opened.close();
          }
        }

        const stream = Stream.unwrap(
          Effect.gen(function* () {
            const opened = yield* Effect.acquireRelease(Effect.sync(cursor), (handle) =>
              Effect.promise(() => handle.close()),
            );
            const read = Effect.uninterruptible(
              Effect.tryPromise({
                try: async () => {
                  const part = await opened.read();
                  if (part.bytes.length || part.reset || part.hasMore) return part;
                  const current = screen ? (await paneOf(runId))?.record : await runnerOf(runId);
                  if (current !== undefined && current.logPath !== record.logPath)
                    throw new Error('Runner output path changed.');
                  const state = await completion(runId, current, screen);
                  if (!state.seal && !state.expired) return part;
                  // Observe the seal/terminal grace before the final read so bytes that
                  // landed between the earlier stat and that observation cannot be lost.
                  const final = await opened.read();
                  return { ...final, ...outputState(final, state) };
                },
                catch: (cause) => new RunnerBoundaryFailure({ cause }),
              }),
            );
            return followOutput(read, from, screen, screen ? SCREEN_POLL_MS : STATE_POLL_MS);
          }),
        );
        return sseResponse(stream, context.req.raw.signal);
      });
  }

  app.get(routes.log.path, async (context) => {
    const runId = context.req.param(RUN_ID_PARAM);
    const record = await runnerOf(runId);
    if (record === undefined)
      return context.json({ error: `No runner '${runId}' in this session.`, code: 'not_found' }, 404);
    const state = await completion(runId, record, false);
    const slice = await logReader.read(record.logPath, logQueryOf(new URL(context.req.url)), logsDir);
    const body: RunnerLogResponse = {
      ...slice,
      runId,
      running: !state.expired && !isSealed({ ...slice, size: slice.fileSize }, state.seal),
    };
    return context.json(body);
  });

  /**
   * Types into a live pane.
   *
   * This is the one route in the package that writes rather than reads, so it
   * is deliberately narrow: an owned target, still running, started
   * interactive, and a body that is nothing but text.
   */
  app.post(routes.input.path, async (context) => {
    const runId = context.req.param(RUN_ID_PARAM);
    const attachable = await attachableOf(runId);
    if (attachable === undefined) return context.json({ error: NOT_ATTACHABLE, code: 'not_attachable' }, 404);

    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ error: 'Expected a JSON body carrying text.', code: 'bad_input' }, 400);
    }
    const text = isRecord(body) ? body.text : undefined;
    if (typeof text !== 'string' || text === '')
      return context.json({ error: 'Expected a non-empty text.', code: 'bad_input' }, 400);
    if (text.length > MAX_INPUT_CHARS)
      return context.json(
        {
          error: 'That is more input than a pane takes.',
          code: 'input_too_large',
        },
        413,
      );

    const delivered = await pane().input(attachable.target, text);
    if (!delivered) return context.json({ error: 'The runner did not take the input.', code: 'input_rejected' }, 502);
    return context.json({ delivered: true });
  });

  return app;
}

/**
 * The edge build reads its run records from the session root (`index.edge.ts`).
 * Node resolves its runner store and log files through the host platform admitted to the session root.
 */
export function createRunnerApi(root: { readonly platform?: RunnerHostPlatform }): PoApi {
  return {
    basePath: RUNNER_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      // The host is one session's server, so its id is the whole scope; a hub
      // would have handed no session at all, and there is nothing to answer.
      const app = createRunnerLogApi({
        sessionId: context.sessionId ?? '',
        cwd: context.cwd,
        environment: context.environment,
        platform: root.platform,
      });
      return {
        fetch: (request) => app.fetch(request),
        // The request stream owns and releases its cursor.
        close: () => undefined,
      };
    },
  };
}
