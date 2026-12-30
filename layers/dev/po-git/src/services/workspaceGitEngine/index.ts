import { BACKGROUND_CONTEXT, withAbortSignal, type Shell } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_SHELL_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createGitEngineService, createPoFsAdapter } from '@agimon-ai/po-sparo';
import { Effect } from 'effect';

import { scopedGitTelemetry } from '../gitTelemetry';

/**
 * Builds the workspace checkout engine over the host filesystem and whichever host shell is bound.
 * Closing the build's scope cancels in-flight shell work.
 */
export const workspaceGitEngine = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const signal = yield* Effect.abortSignal;
  const telemetry = yield* scopedGitTelemetry(yield* PoInvocation);
  let shell: Shell | undefined;
  let shellSignal = AbortSignal.abort(new Error('Git engine requires the host shell (po/shell).'));
  const stopShell = scope.follow(PO_SHELL_CONTRACT, (current) => {
    const attached = new AbortController();
    shell = current;
    shellSignal = attached.signal;
    return () => {
      if (shell === current) shell = undefined;
      attached.abort(new Error('Git engine host shell was disposed.'));
    };
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopShell();
      shell = undefined;
    }),
  );
  const engine = createGitEngineService({
    fs: createPoFsAdapter(fs, (operationSignal) =>
      withAbortSignal(AbortSignal.any([signal, operationSignal]), BACKGROUND_CONTEXT),
    ),
    exec: ({ environment }) => {
      const env = Object.fromEntries(
        Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      return {
        async run(command, args, options) {
          if (shell === undefined) throw new Error('Git engine requires the host shell (po/shell).');
          const operationSignal = AbortSignal.any([
            signal,
            shellSignal,
            options.signal ?? signal,
            AbortSignal.timeout(120_000),
          ]);
          operationSignal.throwIfAborted();
          let stdout = '';
          let stderr = '';
          let bytes = 0;
          const outputLimit = new AbortController();
          const result = await shell.exec(
            [command, ...args],
            {
              cwd: options.cwd,
              env,
              inheritEnv: false,
              timeout: 120_000,
              onOutput(text, _context, info) {
                bytes += new TextEncoder().encode(text).byteLength;
                // safety-cap: 4 MiB git engine abort cap
                const GIT_ENGINE_OUTPUT_SAFETY_BYTES = 4 * 1024 * 1024;
                if (bytes > GIT_ENGINE_OUTPUT_SAFETY_BYTES) {
                  outputLimit.abort(new Error('Git engine command output exceeded 4 MiB.'));
                  return;
                }
                if (info.stream === 'stdout') stdout += text;
                else stderr += text;
              },
            },
            withAbortSignal(AbortSignal.any([operationSignal, outputLimit.signal]), BACKGROUND_CONTEXT),
          );
          outputLimit.signal.throwIfAborted();
          operationSignal.throwIfAborted();
          if (!result.ok) throw result.error;
          return { exitCode: result.value.exitCode, stdout, stderr };
        },
      };
    },
    // Engine messages can name paths, so only the level is recorded.
    logger: {
      info: () => telemetry.completed('engine', { 'git.status': 'info' }),
      warn: () => telemetry.failed('engine', undefined, { 'git.status': 'warn' }),
      error: () => telemetry.failed('engine', undefined, { 'git.status': 'error' }),
    },
  });
  return engine;
});
