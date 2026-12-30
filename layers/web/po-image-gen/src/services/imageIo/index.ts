import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option } from 'effect';
import { Hex } from 'effect/encoding';

import { ImageIoError } from '../../dataTypes/imageIoErrors';

function asError(error: unknown) {
  return new ImageIoError({ message: error instanceof Error ? error.message : String(error), cause: error });
}

export function imageIo<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: asError });
}

export function fileContext(signal?: AbortSignal): Parameters<FileSystem['fileInfo']>[1] {
  return signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
}

export const imageFs: Effect.Effect<FileSystem, ImageIoError> = Effect.gen(function* () {
  const fs = yield* Effect.serviceOption(PO_FS_CONTRACT);
  if (Option.isNone(fs)) return yield* Effect.fail(new ImageIoError({ message: 'Host file system is unavailable.' }));
  return fs.value;
});

type FileCallResult<A> =
  | { readonly ok: true; readonly value: A }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly details?: { readonly nativeCode?: string };
      };
    };

export function fileIo<A>(operation: () => Promise<FileCallResult<A>>): Effect.Effect<A, ImageIoError> {
  return Effect.tryPromise({
    try: async () => {
      const result = await operation();
      if (result.ok) return result.value;
      throw new ImageIoError({ message: result.error.message, cause: result.error });
    },
    catch: (error) => (error instanceof ImageIoError ? error : asError(error)),
  });
}

export function imageSha256(bytes: Uint8Array) {
  return imageIo(async () => {
    const input =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
    return Hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', input)));
  });
}

export function checked<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: asError });
}
