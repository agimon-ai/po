import { createImageFitter, MAX_DIMENSION, type ResizedImage, type ResizeImage } from '@agimon-ai/po-agent/images';
import type { Message } from '@earendil-works/pi-ai';
import {
  formatDimensionNote as piFormatDimensionNote,
  resizeImage as piResizeImage,
} from '@earendil-works/pi-coding-agent';
import { Result } from 'effect';
import { Base64 } from 'effect/encoding';

/** Pi's Photon resizer, typed by the portable sizing contract so no Pi type reaches callers. */
export const resizeImage: ResizeImage = piResizeImage;

export const formatDimensionNote: (result: ResizedImage) => string | undefined = piFormatDimensionNote;

/** Fits every image in a provider request within MAX_DIMENSION with Pi's Photon resizer. */
export function createProviderImageFitter(): (messages: Message[]) => Promise<Message[]> {
  return createImageFitter(async (image) => {
    const resized = await resizeImage(Result.getOrThrow(Base64.decodeLenient(image.data)), image.mimeType, {
      maxWidth: MAX_DIMENSION,
      maxHeight: MAX_DIMENSION,
    });
    return resized?.wasResized ? { type: 'image', data: resized.data, mimeType: resized.mimeType } : undefined;
  });
}
