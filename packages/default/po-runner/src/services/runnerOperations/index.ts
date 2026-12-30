import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { Cause, Effect, Exit } from 'effect';

import { MAX_INPUT_CHARS, MAX_LINES, MAX_OUTPUT_BYTES, SAFE_SEGMENT } from '../../constants/runnerLogApi';
import type { ILauncher } from '../../types/launcher';
import type { ILogReader, LogQuery } from '../../types/logReader';
import type { IProcessControl } from '../../types/processControl';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import type { IRunnerRegistry, RunnerRecord } from '../../types/runnerRegistry';
import { boundExcerpt } from '../bashResult';
import { stopRunnerProcess } from '../reconcile';
import type { RunnerEffects } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';

export interface RunnerOperationsOptions {
  effects: Pick<RunnerEffects, 'run'>;
  sessionId: string;
  registry: IRunnerRegistry;
  launcher: ILauncher;
  processControl: IProcessControl;
  rmuxBackend: IRmuxBackend;
  logReader: ILogReader;
  paths: IRunnerPaths;
  fs: FileSystem;
}

export function runnerId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256 || value === '.' || value === '..' || !SAFE_SEGMENT.test(value))
    throw new Error('id must be a non-empty runner ID, not a path.');
  return value;
}

/** Session-owned controls shared by native code mode and the CLI. */
export function createRunnerOperations(options: RunnerOperationsOptions) {
  const { sessionId, registry } = options;
  if (!sessionId) throw new Error('Runner controls require a session.');
  const owned = (record: RunnerRecord): RunnerRecord => {
    runnerId(record.id);
    if (record.sessionId !== sessionId) throw new Error('Runner belongs to another session.');
    return record;
  };
  const status = Effect.fnUntraced(function* (id: string) {
    runnerId(id);
    const record = yield* Effect.promise(() => registry.get(id, sessionId));
    if (!record || record.id !== id) throw new Error(`No runner with id ${id} in this session.`);
    return owned(record);
  });
  const list = (all = false) =>
    Effect.promise(() => (all ? registry.listAll(sessionId) : registry.listBySession(sessionId))).pipe(
      Effect.map((records) => records.map(owned)),
    );
  const stop = Effect.fnUntraced(function* (
    id: string,
    reason?: string,
    assertAvailable: () => void = () => undefined,
  ) {
    const record = yield* status(id);
    assertAvailable();
    if (record.state !== 'running') return { id, stopped: false, reason: 'Runner is already completed.' };
    const stopped = yield* Effect.promise(() =>
      stopRunnerProcess(
        record,
        options.launcher,
        options.rmuxBackend,
        {
          registry,
          intent: { reason: 'stopped', terminationReason: 'user_stop', ...(reason ? { stopReason: reason } : {}) },
        },
        options.processControl,
      ),
    );
    if (stopped)
      yield* Effect.promise(() =>
        registry.complete(
          id,
          { reason: 'stopped', code: null, signal: 'SIGTERM', ...(reason ? { stopReason: reason } : {}) },
          sessionId,
        ),
      );
    return { id, stopped };
  });
  const logs = Effect.fnUntraced(function* (
    id: string,
    query: LogQuery = {},
    assertAvailable: () => void = () => undefined,
  ) {
    const record = yield* status(id);
    assertAvailable();
    const expected = options.paths.logPathFor(id, sessionId);
    if (record.logPath !== expected) throw new Error('Runner log is outside its admitted session path.');
    const exists = yield* Effect.promise(() => options.fs.exists(expected, BACKGROUND_CONTEXT));
    if (!exists.ok) throw exists.error;
    if (exists.value) {
      const [root, file] = yield* Effect.all(
        [
          Effect.promise(() => options.fs.canonicalPath(options.paths.logDirectory(sessionId), BACKGROUND_CONTEXT)),
          Effect.promise(() => options.fs.canonicalPath(expected, BACKGROUND_CONTEXT)),
        ],
        { concurrency: 2 },
      );
      if (!root.ok) throw root.error;
      if (!file.ok) throw file.error;
      if (!file.value.startsWith(`${root.value.replace(/\/$/u, '')}/`))
        throw new Error('Runner log resolves outside its session.');
    }
    const lines = query.lines ?? 200;
    if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LINES)
      throw new Error(`lines must be an integer between 1 and ${MAX_LINES}.`);
    if (
      query.contextLines !== undefined &&
      (!Number.isInteger(query.contextLines) || query.contextLines < 0 || query.contextLines > MAX_LINES)
    )
      throw new Error(`contextLines must be an integer between 0 and ${MAX_LINES}.`);
    assertAvailable();
    const slice = yield* Effect.promise(() => options.logReader.read(expected, { ...query, lines }));
    const bounded = boundExcerpt(slice.text, lines, MAX_OUTPUT_BYTES);
    const { lineNumbers, ...metadata } = slice;
    return {
      ...metadata,
      text: bounded.text,
      lineCount: bounded.lines,
      truncated: slice.truncated || bounded.truncated || slice.lineCount < slice.totalLines,
      ...(lineNumbers && !bounded.truncated ? { lineNumbers } : {}),
    };
  });
  const stopAll = Effect.fnUntraced(function* (reason?: string, assertAvailable: () => void = () => undefined) {
    const results = [];
    for (const record of yield* list()) {
      assertAvailable();
      const outcome = yield* Effect.exit(stop(record.id, reason, assertAvailable));
      results.push(
        Exit.isSuccess(outcome)
          ? outcome.value
          : { id: record.id, stopped: false, reason: String(Cause.squash(outcome.cause)) },
      );
    }
    return results;
  });
  const input = Effect.fnUntraced(function* (
    id: string,
    text = '',
    enter = false,
    assertAvailable: () => void = () => undefined,
  ) {
    const record = yield* status(id);
    assertAvailable();
    if (
      record.state !== 'running' ||
      !record.interactive ||
      !['rmux', 'tmux'].includes(record.backend) ||
      !record.backendTarget
    )
      throw new Error('Input requires a running interactive RMUX or tmux runner.');
    runnerId(record.backendTarget);
    const payload = enter && !text.endsWith('\n') ? `${text}\n` : text;
    if (!payload || payload.length > MAX_INPUT_CHARS)
      throw new Error(`Input must contain between 1 and ${MAX_INPUT_CHARS} characters.`);
    const target = record.backendTarget;
    if (!(yield* Effect.promise(() => options.rmuxBackend.input(target, payload))))
      throw new Error('The runner is no longer accepting input.');
    return { id, delivered: true };
  });
  const invoke =
    <Args extends unknown[], A>(program: (...args: Args) => Effect.Effect<A>) =>
    (...args: Args) =>
      options.effects.run(program(...args));
  return {
    programs: { list, status, logs, stop, stopAll, input },
    list: invoke(list),
    status: invoke(status),
    logs: invoke(logs),
    stop: invoke(stop),
    stopAll: invoke(stopAll),
    input: invoke(input),
  };
}

export type RunnerOperations = ReturnType<typeof createRunnerOperations>;
