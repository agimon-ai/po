import { Data, Deferred, Effect, Exit, Result } from 'effect';

import { type CliChildProcess, cliHost } from '../../bin/hostBootstrap';
import { nextRestart, type RestartPolicy } from '../../bin/restartPolicy';

const STOP_TIMEOUT_MS = 10_000;

class SuperviseChildError extends Data.TaggedError('SuperviseChildError')<{ readonly cause: unknown }> {}
export interface ServerSupervisionOptions {
  entry: string;
  args: readonly string[];
  environment: Record<string, string | undefined>;
  execArgv?: readonly string[];
  restart?: RestartPolicy;
  signal?: AbortSignal;
  notice: (message: string) => void;
}

/** Owns a direct server launch, including shutdown while waiting to restart. */
export async function superviseServer(options: ServerSupervisionOptions): Promise<number> {
  let child: CliChildProcess | undefined;
  let stopping = false;
  let crashes: number[] = [];
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelDelay: (() => void) | undefined;
  const stop = (signal: string = 'SIGTERM'): void => {
    if (stopping) return;
    stopping = true;
    cancelDelay?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
      stopTimer = setTimeout(() => child?.kill('SIGKILL'), STOP_TIMEOUT_MS);
    }
  };
  const interrupt = (): void => stop('SIGINT');
  const terminate = (): void => stop();
  const offInterrupt = cliHost.hostProcess.onSignal?.('SIGINT', interrupt);
  const offTerminate = cliHost.hostProcess.onSignal?.('SIGTERM', terminate);
  const offDisconnect = cliHost.hostProcess.onDisconnect?.(terminate);
  options.signal?.addEventListener('abort', terminate, { once: true });
  if (options.signal?.aborted) stop();
  try {
    while (!stopping) {
      const outcome = await cliHost.run(
        Effect.callback<{ code: number | null; signal: string | null }, SuperviseChildError>((resume) => {
          const execArgv = options.execArgv ?? cliHost.hostProcess.execArgv ?? [];
          const hasHeapFlag =
            /--max[-_]old[-_]space[-_]size/.test(options.environment.NODE_OPTIONS ?? '') ||
            execArgv.some((arg) => /--max[-_]old[-_]space[-_]size/.test(arg));
          if (!cliHost.execPath) {
            resume(Effect.fail(new SuperviseChildError({ cause: new Error('Executable path is unavailable.') })));
            return;
          }
          let settled = false;
          child = cliHost.processControl.spawnSupervised(
            cliHost.execPath,
            [...(hasHeapFlag ? [] : ['--max-old-space-size=10240']), ...execArgv, options.entry, ...options.args],
            { ...options.environment, PO_SERVER_SUPERVISED: '1' },
          );
          child.once('error', (error) => {
            if (settled) return;
            settled = true;
            resume(Effect.fail(new SuperviseChildError({ cause: error })));
          });
          child.once('exit', (code, signal) => {
            if (settled) return;
            settled = true;
            resume(Effect.succeed({ code, signal }));
          });
          return Effect.sync(() => {
            settled = true;
          });
        }).pipe(Effect.result),
      );
      if (Result.isFailure(outcome)) {
        const { cause } = outcome.failure;
        throw cause instanceof Error ? cause : new Error('Supervised child failed.', { cause });
      }
      const result = outcome.success;
      if (stopTimer) clearTimeout(stopTimer);
      child = undefined;
      const exitCode =
        result.code ?? (result.signal ? 128 + (cliHost.processControl.signalNumber(result.signal) ?? 0) : 1);
      // A clean exit is intentional, including normal shutdown. Only failures and
      // the explicit recycle code request another direct launch.
      if (stopping || result.code === 0) return exitCode;
      const decision = nextRestart(result.code, crashes, Date.now(), options.restart);
      if (!decision) {
        options.notice(`server keeps exiting (code ${String(result.code)}); not restarting it again`);
        return exitCode;
      }
      crashes = decision.crashes;
      options.notice(`server exited (code ${String(result.code)}, signal ${String(result.signal)}); restarting it`);
      const delayCancelled = Deferred.makeUnsafe<void>();
      cancelDelay = () => {
        Deferred.doneUnsafe(delayCancelled, Exit.void);
      };
      if (stopping) {
        cancelDelay = undefined;
        return 0;
      }
      await cliHost.run(Effect.raceFirst(Effect.sleep(decision.delayMs), Deferred.await(delayCancelled)));
      cancelDelay = undefined;
    }
    return 0;
  } finally {
    if (stopTimer) clearTimeout(stopTimer);
    offInterrupt?.();
    offTerminate?.();
    offDisconnect?.();
    options.signal?.removeEventListener('abort', terminate);
  }
}
