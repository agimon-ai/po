import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Effect, Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { MAX_REFERENCE_BYTES, MAX_TOTAL_REFERENCE_BYTES, PNG_SIGNATURE } from '../../constants/imagegen';
import { ImageIoError } from '../../dataTypes/imageIoErrors';
import { gifToPng, isGif } from '../gifToPng';
import { fileContext, fileIo, imageFs, imageIo, imageSha256 } from '../imageIo';

/** Local reference images as sent, with the path and SHA-256 of each original file, in request order. */
export const readImageReferences = Effect.fnUntraced(function* (paths: readonly string[], signal?: AbortSignal) {
  if (paths.length > 5)
    return yield* Effect.fail(new ImageIoError({ message: 'At most five reference images are supported.' }));
  const images: { data: string; mimeType: string }[] = [];
  const inputImages: { path: string; sha256: string }[] = [];
  let total = 0;
  const pathService = yield* Path.Path;
  const fs = yield* imageFs;
  const context = fileContext(signal);
  for (const path of paths) {
    if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
    if (!pathService.isAbsolute(path))
      return yield* Effect.fail(new ImageIoError({ message: 'Reference image paths must be absolute.' }));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* Effect.acquireRelease(
          fileIo(() => fs.openBinaryReader(path, { noFollow: false }, context)).pipe(
            Effect.catchIf(
              (error) => error.code === 'EISDIR',
              () => Effect.fail(new ImageIoError({ message: 'Reference images must be regular files.' })),
            ),
          ),
          (file) => Effect.promise(() => file.close(BACKGROUND_CONTEXT)),
        );
        const stats = yield* fileIo(() => file.info(context));
        if (stats.kind !== 'file')
          return yield* Effect.fail(new ImageIoError({ message: 'Reference images must be regular files.' }));
        if (stats.size > MAX_REFERENCE_BYTES || total + stats.size > MAX_TOTAL_REFERENCE_BYTES)
          return yield* Effect.fail(new ImageIoError({ message: 'Reference image size limit exceeded.' }));
        // Bound reads even if another process grows the file after stat.
        const bytes = new Uint8Array(Math.min(stats.size + 1, MAX_REFERENCE_BYTES + 1));
        let length = 0;
        while (length < bytes.length) {
          if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
          const chunk = yield* fileIo(() => file.read(length, bytes.length - length, context));
          if (chunk.byteLength === 0) break;
          bytes.set(chunk, length);
          length += chunk.byteLength;
        }
        if (length > stats.size)
          return yield* Effect.fail(new ImageIoError({ message: 'Reference image changed while reading.' }));
        const original = bytes.subarray(0, length);
        const image = isGif(original) ? yield* imageIo(() => gifToPng(original)) : original;
        const mimeType = PNG_SIGNATURE.every((byte, index) => image[index] === byte)
          ? 'image/png'
          : image[0] === 255 && image[1] === 216 && image[2] === 255
            ? 'image/jpeg'
            : String.fromCharCode(...image.subarray(0, 4)) === 'RIFF' &&
                String.fromCharCode(...image.subarray(8, 12)) === 'WEBP'
              ? 'image/webp'
              : undefined;
        if (!mimeType)
          return yield* Effect.fail(new ImageIoError({ message: 'Reference images must be PNG, JPEG, WebP or GIF.' }));
        // A GIF's PNG can outgrow the GIF, so the limits apply again to the bytes sent.
        total += image.length;
        if (image.length > MAX_REFERENCE_BYTES || total > MAX_TOTAL_REFERENCE_BYTES)
          return yield* Effect.fail(new ImageIoError({ message: 'Reference image size limit exceeded.' }));
        images.push({ data: Base64.encode(image), mimeType });
        inputImages.push({ path, sha256: yield* imageSha256(original) });
      }),
    );
  }
  return { images, inputImages };
});

const CONVERSATION_IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * The last `count` images in user messages and tool results, oldest first, like Codex's `num_last_images_to_include`.
 * A GIF is sent as a PNG of its first frame.
 */
export async function recentConversationImages(
  messages: readonly Record<string, unknown>[],
  count: number,
): Promise<{ data: string; mimeType: string }[]> {
  const images: { data: string; mimeType: string }[] = [];
  let total = 0;
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' && message.role !== 'toolResult') continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of [...(message.content as unknown[])].reverse()) {
      if (typeof block !== 'object' || block === null) continue;
      const { type, data: original, mimeType: originalType } = block as Record<string, unknown>;
      if (type !== 'image' || typeof original !== 'string' || typeof originalType !== 'string') continue;
      if (!CONVERSATION_IMAGE_TYPES.includes(originalType))
        throw new Error('Conversation images must be PNG, JPEG, WebP or GIF.');
      if (Math.floor((original.length * 3) / 4) > MAX_REFERENCE_BYTES)
        throw new Error('Reference image size limit exceeded.');
      const gif = originalType === 'image/gif' ? await gifToPng(Result.getOrThrow(Base64.decode(original))) : undefined;
      const data = gif ? Base64.encode(gif) : original;
      const size = gif?.length ?? Math.floor((original.length * 3) / 4);
      total += size;
      if (size > MAX_REFERENCE_BYTES || total > MAX_TOTAL_REFERENCE_BYTES)
        throw new Error('Reference image size limit exceeded.');
      images.push({ data, mimeType: gif ? 'image/png' : originalType });
      if (images.length === count) return images.reverse();
    }
  }
  throw new Error(`Requested the last ${count} conversation images, but only ${images.length} were available.`);
}
