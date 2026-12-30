import type { ImageProcessor } from '../images/imageProcessor';
import { MAX_DIMENSION, MAX_IMAGE_BYTES } from './fitter';
import type { ResizedImage, ResizeImage } from './type';

export { createImageFitter, MAX_DIMENSION, MAX_IMAGE_BYTES } from './fitter';
export type { ImageResizer } from './fitter';
export type { ImageResizeOptions, ResizedImage, ResizeImage } from './type';

/**
 * The portable sizing contract over a Photon `ImageProcessor`. `load` runs on the first image, so a host
 * that never sees one never loads the wasm.
 */
export function createPhotonResizeImage(load: () => ImageProcessor): ResizeImage {
  let photon: ImageProcessor | undefined;
  return async (inputBytes, mimeType, options) => {
    photon ??= load();
    const prepared = await photon.prepare(inputBytes, mimeType, {
      maxWidth: options?.maxWidth ?? MAX_DIMENSION,
      maxHeight: options?.maxHeight ?? MAX_DIMENSION,
      maxBytes: options?.maxBytes ?? MAX_IMAGE_BYTES,
    });
    if (!prepared) return null;
    // Photon reports dimensions only when it resized; unchanged images need no coordinate note.
    const { resized } = prepared;
    return {
      data: prepared.data,
      mimeType: prepared.mimeType,
      originalWidth: resized?.from.width ?? 0,
      originalHeight: resized?.from.height ?? 0,
      width: resized?.to.width ?? 0,
      height: resized?.to.height ?? 0,
      wasResized: resized !== undefined,
    };
  };
}

export function formatDimensionNote(result: ResizedImage): string | undefined {
  if (!result.wasResized) return undefined;
  const scale = result.originalWidth / result.width;
  return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
