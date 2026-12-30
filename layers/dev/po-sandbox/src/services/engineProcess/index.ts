import type { PoExtendedProcessSpawner, PoHostProcessService, PoProcessSignal } from '@agimon-ai/po-contract';
import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { Cause, Effect } from 'effect';

import type { EngineCaptureResult, EngineProcessRunner, EngineRunOptions } from '../../types/sandboxHarness';

const INHERIT = 'inherit';
const PIPE = 'pipe';
const IGNORE = 'ignore';
const FORWARDED_SIGNALS: Exclude<PoProcessSignal, 'SIGKILL'>[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export interface SpawnEngineProcessRunnerDeps {
  readonly spawnExtendedProcess: PoExtendedProcessSpawner;
  readonly onSignal: NonNullable<PoHostProcessService['onSignal']>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Spawns the container engine, keeping the session's terminal attached. */
export class SpawnEngineProcessRunner implements EngineProcessRunner {
  readonly #deps: SpawnEngineProcessRunnerDeps;

  constructor(deps: SpawnEngineProcessRunnerDeps) {
    this.#deps = deps;
  }

  run(command: string, args: string[], options: EngineRunOptions = {}): Promise<number> {
    return runAtBoundary(
      Effect.callback<number, Cause.UnknownError>((resume) => {
        const child = this.#deps.spawnExtendedProcess(command, args, {
          env: this.#deps.env,
          stdio: options.input === undefined ? [INHERIT, INHERIT, INHERIT] : [PIPE, INHERIT, INHERIT],
        });
        if (options.input !== undefined) child.stdin?.end(options.input);

        // With a shared terminal the engine sees Ctrl-C itself; forwarding covers
        // detached automation runs, and a duplicate signal is harmless.
        const unsubscribers = FORWARDED_SIGNALS.map((signal) =>
          this.#deps.onSignal(signal, () => {
            child.kill(signal);
          }),
        );
        const cleanup = (): void => {
          for (const unsubscribe of unsubscribers) unsubscribe();
        };

        const onError = (error: unknown) => {
          cleanup();
          resume(Effect.fail(new Cause.UnknownError(error)));
        };
        const onExit = (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => {
          cleanup();
          resume(Effect.succeed(code ?? (signal ? 1 : 0)));
        };
        child.once('error', onError);
        child.once('exit', onExit);
        return Effect.sync(() => {
          cleanup();
          child.off('error', onError);
          child.off('exit', onExit);
        });
      }),
    );
  }

  capture(command: string, args: string[]): Promise<EngineCaptureResult | undefined> {
    return runAtBoundary(
      Effect.callback<EngineCaptureResult | undefined>((resume) => {
        const child = this.#deps.spawnExtendedProcess(command, args, {
          env: this.#deps.env,
          stdio: [IGNORE, PIPE, IGNORE],
        });
        const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
        let stdout = '';
        const onData = (chunk: Uint8Array) => {
          stdout += decoder.decode(chunk);
        };
        const onError = () => {
          resume(Effect.succeed(undefined));
        };
        const onExit = (code: number | null) => {
          resume(Effect.succeed({ exitCode: code ?? 1, stdout }));
        };
        child.stdout?.on('data', onData);
        child.once('error', onError);
        child.once('exit', onExit);
        return Effect.sync(() => {
          child.stdout?.off('data', onData);
          child.off('error', onError);
          child.off('exit', onExit);
        });
      }),
    );
  }
}
