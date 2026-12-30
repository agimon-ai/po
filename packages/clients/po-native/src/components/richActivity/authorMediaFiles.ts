import { Effect } from 'effect';
import { Directory, File, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Image } from 'react-native';

import {
  assertAuthorActive,
  detachAuthorMedia,
  MAX_IMAGE_BYTES,
  validateAuthorCrop,
  validateAuthorImageSize,
  type AuthorCropRect,
  type AuthorEncodedImage,
  type AuthorMediaSource,
} from './authorMediaValidation';

let sequence = 0;
/** Creates only app-private cache files from already-admitted bytes. Never downloads a URI. */
export function stageAuthorMedia(expectedSessionId: string, source: AuthorMediaSource) {
  const detached = detachAuthorMedia(expectedSessionId, source);
  const directory = new Directory(Paths.cache, `po-author-${Date.now()}-${++sequence}`);
  directory.create();
  try {
    const extension =
      detached.mimeType === 'application/pdf'
        ? 'pdf'
        : detached.mimeType === 'image/png'
          ? 'png'
          : detached.mimeType === 'image/jpeg'
            ? 'jpg'
            : detached.mimeType === 'video/webm'
              ? 'webm'
              : detached.mimeType === 'video/quicktime'
                ? 'mov'
                : 'mp4';
    const file = new File(directory, `media.${extension}`);
    file.create();
    file.writeSync(detached.bytes);
    return {
      uri: file.uri,
      dispose: () => {
        if (directory.exists) directory.delete();
      },
    };
  } catch (reason) {
    if (directory.exists) directory.delete();
    throw reason;
  }
}
export function authorImageSize(uri: string): Promise<{ width: number; height: number }> {
  return Effect.runPromise(
    Effect.callback<{ width: number; height: number }, unknown>((resume) => {
      Image.getSize(
        uri,
        (width, height) => {
          try {
            validateAuthorImageSize(width, height);
            resume(Effect.succeed({ width, height }));
          } catch (reason) {
            resume(Effect.fail(reason));
          }
        },
        (reason) => resume(Effect.fail(reason)),
      );
    }),
  );
}
/** Internal native output only, never expose this URI-taking helper to plugins. */
export async function readAuthorImage(
  uri: string,
  mimeType: AuthorEncodedImage['mimeType'],
  width: number,
  height: number,
  maxBytes = MAX_IMAGE_BYTES,
): Promise<AuthorEncodedImage> {
  validateAuthorImageSize(width, height);
  const file = new File(uri);
  if (!file.exists || file.size <= 0 || file.size > maxBytes)
    throw new Error('The encoded image is too large or empty.');
  const bytes = new Uint8Array(await file.bytes());
  if (!bytes.length || bytes.length > maxBytes) throw new Error('The encoded image is too large or empty.');
  return { bytes, mimeType, width, height };
}
export interface CropAuthorImageInput {
  expectedSessionId: string;
  source: AuthorMediaSource;
  rect: AuthorCropRect;
  format?: 'png' | 'jpeg';
  quality?: number;
  signal?: AbortSignal;
}
export async function cropAuthorImage({
  expectedSessionId,
  source,
  rect,
  format = 'png',
  quality = 1,
  signal,
}: CropAuthorImageInput): Promise<AuthorEncodedImage> {
  assertAuthorActive(signal);
  if (!['image/png', 'image/jpeg'].includes(source.mimeType)) throw new Error('Crop requires PNG or JPEG bytes.');
  if (!['png', 'jpeg'].includes(format) || !Number.isFinite(quality) || quality < 0 || quality > 1)
    throw new Error('Invalid image encoding options.');
  const crop = { ...rect };
  const staged = stageAuthorMedia(expectedSessionId, source);
  let output: File | undefined;
  let context: ReturnType<typeof ImageManipulator.manipulate> | undefined;
  let image: Awaited<ReturnType<ReturnType<typeof ImageManipulator.manipulate>['renderAsync']>> | undefined;
  try {
    const size = await authorImageSize(staged.uri);
    assertAuthorActive(signal);
    validateAuthorCrop(crop, size.width, size.height);
    context = ImageManipulator.manipulate(staged.uri);
    image = await context.crop(crop).renderAsync();
    assertAuthorActive(signal);
    const result = await image.saveAsync({
      format: format === 'png' ? SaveFormat.PNG : SaveFormat.JPEG,
      compress: quality,
    });
    output = new File(result.uri);
    assertAuthorActive(signal);
    const encoded = await readAuthorImage(
      result.uri,
      format === 'png' ? 'image/png' : 'image/jpeg',
      result.width,
      result.height,
    );
    assertAuthorActive(signal);
    return encoded;
  } finally {
    if (output?.exists) output.delete();
    image?.release();
    context?.release();
    staged.dispose();
  }
}
