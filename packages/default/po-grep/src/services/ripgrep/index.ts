import { HostRuntime, type PoExtendedProcessSpawner } from '@agimon-ai/po-contract';
import { recordRipgrepOutput } from '@agimon-ai/po-core/platform';
import { Bytes, Deferred, Effect, Option } from 'effect';

import { GrepFailure } from '../../dataTypes/grepErrors';
import { grepError, runGrepEffect } from '../grepEffect';
import { limitMatches } from '../matchLimit';
import { argumentsFor } from './arguments';
import type { RipgrepRequest, RipgrepResult } from './type';

/** Search with ripgrep independently of the host. */
export function runRipgrep(request: RipgrepRequest): Promise<RipgrepResult> {
  return runGrepEffect(ripgrepEffect(request), request.signal);
}

export const ripgrepEffect = Effect.fnUntraced(function* (request: RipgrepRequest) {
  const { params, cwd } = request;
  const providedRuntime = yield* Effect.serviceOption(HostRuntime);
  const hostRuntime = Option.isSome(providedRuntime) ? providedRuntime.value : request.hostRuntime;
  const spawnExtendedProcess = hostRuntime?.spawnExtendedProcess;
  if (!spawnExtendedProcess) {
    return yield* Effect.fail(new GrepFailure({ message: 'Host runtime cannot spawn ripgrep.' }));
  }
  const env = hostRuntime.environment;
  if (!env) {
    return yield* Effect.fail(new GrepFailure({ message: 'Host runtime environment is unavailable.' }));
  }
  const process = yield* Effect.acquireRelease(
    Effect.try({
      try: () => spawnRipgrep(spawnExtendedProcess, env, argumentsFor(params, cwd, request.paths, hostRuntime), cwd),
      catch: grepError,
    }),
    (process) => process.release,
  );
  const { stdout, truncated } = yield* process.output;
  return {
    content: [{ type: 'text', text: stdout.trim() === '' ? 'No matches found' : limitMatches(stdout, params.limit) }],
    ...(truncated ? { details: { truncated: true } } : {}),
  } satisfies RipgrepResult;
}, Effect.scoped);

export { argumentsFor, limitMatches };

function spawnRipgrep(
  spawnExtendedProcess: PoExtendedProcessSpawner,
  env: Readonly<Record<string, string | undefined>>,
  args: readonly string[],
  cwd: string,
) {
  const child = spawnExtendedProcess('rg', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  if (!stdoutStream || !stderrStream) {
    child.kill('SIGKILL');
    throw new Error('ripgrep stdio pipes are unavailable.');
  }
  let closed = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const close = Deferred.makeUnsafe<number | null>();
  child.once('close', (code) => {
    closed = true;
    clearTimeout(escalation);
    Deferred.doneUnsafe(close, Effect.succeed(code));
  });
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  const collect = (chunks: Uint8Array[], chunk: Uint8Array, bytes: number, cap: number): number => {
    if (truncated) return bytes;
    const retained = Math.min(chunk.length, cap - bytes);
    if (retained > 0) chunks.push(new Uint8Array(chunk.subarray(0, retained)));
    recordRipgrepOutput(retained, bytes + retained >= cap);
    bytes += retained;
    if (bytes >= cap) {
      truncated = true;
      escalation = setTimeout(() => child.kill('SIGKILL'), 500);
      child.kill('SIGTERM');
    }
    return bytes;
  };
  const onStdout = (chunk: Uint8Array) => {
    stdoutBytes = collect(stdout, chunk, stdoutBytes, 8 * 1024 * 1024);
  };
  const onStderr = (chunk: Uint8Array) => {
    stderrBytes = collect(stderr, chunk, stderrBytes, 64 * 1024);
  };
  stdoutStream.on('data', onStdout);
  stderrStream.on('data', onStderr);
  let failure: Error | undefined;
  const onError = (error: Error) => {
    failure = error;
  };
  child.on('error', onError);
  return {
    output: Deferred.await(close).pipe(
      Effect.flatMap((code) =>
        Effect.try({
          try: () => {
            if (failure) throw new Error(`Could not start ripgrep: ${failure.message}`, { cause: failure });
            if (truncated || code === 0 || code === 1) {
              return { stdout: new TextDecoder('utf-8', { ignoreBOM: true }).decode(Bytes.concat(stdout)), truncated };
            }
            throw new Error(
              new TextDecoder('utf-8', { ignoreBOM: true }).decode(Bytes.concat(stderr)).trim() ||
                `ripgrep exited with code ${code ?? 'unknown'}`,
            );
          },
          catch: grepError,
        }),
      ),
    ),
    release: Effect.gen(function* () {
      clearTimeout(escalation);
      stdoutStream.off('data', onStdout);
      stderrStream.off('data', onStderr);
      if (!closed) {
        child.kill('SIGKILL');
        yield* Deferred.await(close);
      }
      child.off('error', onError);
    }),
  };
}
