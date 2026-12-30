import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Cause, Effect, Exit, Result } from 'effect';

import { FileToolOperationError } from '../../dataTypes/FileToolOperationError';
import type { FileSystemResolver, FileToolInvocation } from './type';

type Program = Effect.Effect<PoHeadlessToolResult, Cause.UnknownError | FileToolOperationError>;

export async function executeFileTool(
  invocation: FileToolInvocation,
  name: 'find' | 'ls' | 'write',
  signal: AbortSignal | undefined,
  resolveFileSystem: FileSystemResolver | undefined,
  program: (
    filesystem: FileSystem | undefined,
    adapt: (run: (signal: AbortSignal) => Promise<PoHeadlessToolResult>) => Program,
  ) => Program,
): Promise<PoHeadlessToolResult> {
  let pending: Promise<PoHeadlessToolResult> | undefined;
  let outcome!: Result.Result<PoHeadlessToolResult, Cause.UnknownError | FileToolOperationError>;
  const exit = await invocation.runExit(
    Effect.try({
      try: () => resolveFileSystem?.(),
      catch: (cause) => new FileToolOperationError({ cause }),
    }).pipe(
      Effect.flatMap((fs) =>
        program(fs, (run) =>
          Effect.tryPromise({
            try: (operationSignal) => (pending = run(operationSignal)),
            catch: (cause) => new FileToolOperationError({ cause }),
          }),
        ),
      ),
      // Keep private payloads and filesystem errors out of borrowed span exits.
      Effect.result,
      Effect.map((result) => {
        outcome = result;
      }),
      Effect.withSpan(`po_builtin_tools.${name}`),
    ),
    { signal },
  );
  if (Exit.isFailure(exit)) {
    // An admitted write may already have committed. Observe settlement without retrying.
    if (name === 'write' && pending) return pending;
    if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
    throw new Error('Operation failed.', { cause: exit.cause });
  }
  if (Result.isFailure(outcome)) throw outcome.failure.cause;
  return outcome.success;
}
