import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { Context, Effect, References } from 'effect';

import { GrepFailure } from '../../dataTypes/grepErrors';

export function grepError(cause: unknown): GrepFailure {
  return new GrepFailure({ message: cause instanceof Error ? cause.message : 'Operation failed.', cause });
}

/** The error callers saw before failures were tagged: the original Error, or a plain Error wrapping a non-Error cause. */
function callerError(error: unknown): unknown {
  if (!(error instanceof GrepFailure) || !Object.hasOwn(error, 'cause')) return error;
  return error.cause instanceof Error ? error.cause : new Error(error.message, { cause: error.cause });
}

export async function runGrepEffect<A>(program: Effect.Effect<A, Error>, signal?: AbortSignal): Promise<A> {
  if (signal?.aborted) throw new Error('Operation aborted');
  try {
    // Standalone MCP has no session invocation. Its program requires no services.
    return await Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'))(program, { signal });
  } catch (error) {
    if (signal?.aborted) throw new Error('Operation aborted');
    throw callerError(error);
  }
}

export function grepIo<A>(read: (context: Parameters<FileSystem['fileInfo']>[1]) => Promise<A>) {
  return Effect.tryPromise({ try: (signal) => read(withAbortSignal(signal, BACKGROUND_CONTEXT)), catch: grepError });
}

// Follow links for explicit targets and row validation only.
export const grepFileInfo = Effect.fnUntraced(function* (filesystem: FileSystem, path: string) {
  const info = yield* grepIo((context) => filesystem.fileInfo(path, context));
  if (!info.ok) return yield* Effect.fail(info.error);
  if (info.value.kind !== 'symlink') return info.value;
  const target = yield* grepIo((context) => filesystem.canonicalPath(path, context));
  if (!target.ok) return yield* Effect.fail(target.error);
  const resolved = yield* grepIo((context) => filesystem.fileInfo(target.value, context));
  if (!resolved.ok) return yield* Effect.fail(resolved.error);
  return resolved.value;
});
