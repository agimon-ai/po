import {
  createImageFitter,
  createPhotonResizeImage,
  formatDimensionNote,
  MAX_DIMENSION,
  MAX_IMAGE_BYTES,
} from '@agimon-ai/po-agent/images';
import { createCloudflarePhotonImages } from '@agimon-ai/po-agent/images/cloudflare';
import type { Message } from '@earendil-works/pi-ai';
import { Result } from 'effect';
import { Base64 } from 'effect/encoding';

export { formatDimensionNote };

const LIMITS = { maxWidth: MAX_DIMENSION, maxHeight: MAX_DIMENSION, maxBytes: MAX_IMAGE_BYTES };

/** Photon loads once per isolate, on the first image, so sessions without images pay nothing. */
let photon: ReturnType<typeof createCloudflarePhotonImages> | undefined;
const loadPhoton = (): ReturnType<typeof createCloudflarePhotonImages> => (photon ??= createCloudflarePhotonImages());

/** Fits an inline image with the isolate's Photon instance, without Node workers or filesystem access. */
export const resizeImage = createPhotonResizeImage(loadPhoton);

/**
 * The edge form: Pi's resizer needs worker threads and reads its wasm from disk, so the Worker
 * resizes with pi-durable's Photon build, whose wasm ships next to the bundle.
 */
export function createProviderImageFitter(): (messages: Message[]) => Promise<Message[]> {
  return createImageFitter(async (image) => {
    const prepared = await loadPhoton().prepare(
      Result.getOrThrow(Base64.decodeLenient(image.data)),
      image.mimeType,
      LIMITS,
    );
    return prepared && prepared.data !== image.data
      ? { type: 'image', data: prepared.data, mimeType: prepared.mimeType }
      : undefined;
  });
}
