import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { createPoTelemetry, type PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { Effect, Exit, type Context } from 'effect';

import { PoGitExpectedError } from '../../dataTypes/gitErrors';
import type { GitTelemetry, GitTelemetryFields } from './type';

export type { GitTelemetry, GitTelemetryEvent, GitTelemetryFields } from './type';

/** The attributes of one record. Only codes and fixed names, so nothing a git error carries can leak. */
export function gitTelemetryAttributes(
  operation: string,
  outcome: 'completed' | 'failed',
  error?: unknown,
  fields: GitTelemetryFields = {},
  durationMs?: number,
): Record<string, string | number> {
  return {
    'git.operation': operation,
    'git.outcome': outcome,
    ...fields,
    ...(outcome === 'failed' ? { 'error.code': error instanceof PoGitExpectedError ? error.code : 'unexpected' } : {}),
    ...(durationMs === undefined ? {} : { 'git.duration_ms': durationMs }),
  };
}

export interface GitTelemetryOptions {
  cwd?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Shuts telemetry down when the owning plugin is disposed. */
  signal?: AbortSignal;
}

export function createGitTelemetry(
  options: GitTelemetryOptions,
  telemetry: PoTelemetry = createPoTelemetry({
    serviceName: 'po-git',
    packageName: '@agimon-ai/po-git',
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...options.environment },
    enableLogs: true,
    enableTraces: true,
  }),
): GitTelemetry {
  options.signal?.addEventListener('abort', () => void telemetry.shutdown(), { once: true });
  const completed: GitTelemetry['completed'] = (operation, fields) =>
    void telemetry.recordEvent(
      'po.git.operation.completed',
      gitTelemetryAttributes(operation, 'completed', undefined, fields),
    );
  const failed: GitTelemetry['failed'] = (operation, error, fields, event = 'po.git.operation.failed') =>
    void telemetry.recordError(event, error, gitTelemetryAttributes(operation, 'failed', error, fields));
  return {
    completed,
    failed,
    async track(operation, work) {
      const started = Date.now();
      try {
        const result = await work();
        void telemetry.recordEvent(
          'po.git.operation.completed',
          gitTelemetryAttributes(operation, 'completed', undefined, {}, Date.now() - started),
        );
        return result;
      } catch (error) {
        failed(operation, error);
        throw error;
      }
    },
    shutdown: () => telemetry.shutdown(),
  };
}

/** Mounted Git uses the host logger and tracer, without owning their lifecycle. */
export function borrowGitTelemetry(invocation: Context.Service.Shape<typeof PoInvocation>): GitTelemetry {
  const pendingLogs = new Set<Promise<unknown>>();
  let closed = false;
  const log = (effect: Effect.Effect<void>) => {
    if (closed) return;
    const task = invocation.runExit(effect);
    pendingLogs.add(task);
    const done = () => {
      pendingLogs.delete(task);
    };
    task.then(done, done);
  };
  const completed: GitTelemetry['completed'] = (operation, fields) => {
    log(
      Effect.logDebug('po.git.operation.completed').pipe(
        Effect.annotateLogs(gitTelemetryAttributes(operation, 'completed', undefined, fields)),
      ),
    );
  };
  const failed: GitTelemetry['failed'] = (operation, error, fields, event = 'po.git.operation.failed') => {
    log(Effect.logWarning(event).pipe(Effect.annotateLogs(gitTelemetryAttributes(operation, 'failed', error, fields))));
  };
  return {
    completed,
    failed,
    async track(operation, work) {
      let pending: ReturnType<typeof work> | undefined;
      await invocation.runExit(
        Effect.tryPromise({
          try: () => (pending = (async () => work())()),
          catch: (error) => (error instanceof PoGitExpectedError ? error.code : 'unexpected'),
        }).pipe(
          Effect.exit,
          Effect.flatMap((exit) => {
            const outcome = Exit.isSuccess(exit) ? 'completed' : 'failed';
            return Effect.annotateCurrentSpan('git.outcome', outcome).pipe(
              Effect.withSpan(
                'po_git.operation',
                { attributes: { 'git.operation': operation } },
                { captureStackTrace: false },
              ),
            );
          }),
        ),
      );
      if (!pending) throw new Error('Git session is unavailable.');
      try {
        const result = await pending;
        completed(operation);
        return result;
      } catch (error) {
        failed(operation, error);
        throw error;
      }
    },
    async shutdown() {
      closed = true;
      await Promise.allSettled(pendingLogs);
    },
  };
}

/** A synchronous logger may be called by checkout callbacks. Drain its writes on unmount. */
export const scopedGitTelemetry = (invocation: Context.Service.Shape<typeof PoInvocation>) =>
  Effect.acquireRelease(
    Effect.sync(() => borrowGitTelemetry(invocation)),
    (telemetry) => Effect.promise(() => telemetry.shutdown()),
  );
