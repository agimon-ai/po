import { Deferred, Effect, Exit } from 'effect';

import { runGitProgram } from '../gitEffect';
import {
  executeGit,
  isHostGrantExpired,
  requireGitHost,
  type GitExecError,
  type GitHostCapabilities,
} from '../gitHostCapabilities';
// safety-cap: 1 MB git subprocess stdout/stderr buffer cap
const GIT_OUTPUT_SAFETY_BYTES = 1_000_000;
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The timeout killed git. */
  timedOut: boolean;
  /** Output passed maxBuffer and git was killed; stdout is truncated. */
  overflow: boolean;
}

export interface RunGitOptions {
  timeout: number;
  /** The whole environment for this one child. Never inherits the host process. */
  env?: Record<string, string | undefined>;
  maxBuffer?: number;
  signal?: AbortSignal;
  host?: Pick<GitHostCapabilities, 'hostRuntime'>;
}

/**
 * Runs git and reports the outcome without ever throwing on a non-zero exit.
 *
 * LC_ALL is pinned because callers decide what to do by matching git's own
 * wording, and a translated message would silently turn a recognised
 * condition into an unrecognised failure.
 *
 * `env` replaces the environment for this child only. That is how remote auth
 * reaches fetch and push without ever touching the hub's own process.env,
 * which every session started afterwards would inherit.
 */
export function runGit(cwd: string, args: readonly string[], options: RunGitOptions): Promise<GitResult> {
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  const host = requireGitHost(options.host as GitHostCapabilities | undefined);
  return runGitProgram(
    Effect.callback<GitResult, GitExecError>((resume) => {
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal?.reason);
      if (options.signal) {
        if (options.signal.aborted) abort();
        else options.signal.addEventListener('abort', abort, { once: true });
      }
      let finished = false;
      const done = Deferred.makeUnsafe<void>();
      executeGit(
        host,
        args,
        {
          cwd,
          signal: controller.signal,
          timeout: options.timeout,
          maxBuffer: options.maxBuffer ?? GIT_OUTPUT_SAFETY_BYTES,
          env: options.env ?? {},
        },
        (error, stdout, stderr) => {
          finished = true;
          const failure = error as
            | (Error & { code?: string | number; killed?: boolean; signal?: string | null })
            | null;
          Deferred.doneUnsafe(done, Exit.void);
          if (isHostGrantExpired(failure)) {
            resume(Effect.fail(failure));
            return;
          }
          const code = failure && typeof failure.code === 'number' ? failure.code : failure ? 1 : 0;
          resume(
            Effect.succeed({
              code,
              stdout: String(stdout),
              stderr: String(stderr),
              timedOut: failure?.killed === true && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              overflow: failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            }),
          );
        },
      );
      return Effect.gen(function* () {
        options.signal?.removeEventListener('abort', abort);
        if (!finished) {
          controller.abort();
          yield* Deferred.await(done);
        }
      });
    }),
    undefined,
    options.signal,
  );
}
