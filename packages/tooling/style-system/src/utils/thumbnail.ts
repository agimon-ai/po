import {
  requireStyleSystemThumbnail,
  type StyleSystemHost,
  type StyleSystemThumbnailResult,
  type StyleSystemThumbnailService,
} from '../services/host';

export const STORY_THUMBNAIL_WIDTH = 144;
export const STORY_THUMBNAIL_HEIGHT = 92;
export const STORY_THUMBNAIL_WEBP_QUALITY = 80;

export interface EncodeStoryThumbnailOptions {
  readonly width?: number;
  readonly height?: number;
  readonly quality?: number;
  readonly host?: StyleSystemHost;
  readonly encoder?: StyleSystemThumbnailService;
}

export type EncodedStoryThumbnail = StyleSystemThumbnailResult;

/**
 * Resizes and encodes a captured story screenshot into a compact 2x DPR thumbnail.
 * Encodes as WebP (quality 80) with automatic PNG fallback if WebP encoding fails.
 */
export async function encodeStoryThumbnail(
  input: Uint8Array,
  options: EncodeStoryThumbnailOptions = {},
): Promise<EncodedStoryThumbnail> {
  const width = options.width ?? STORY_THUMBNAIL_WIDTH;
  const height = options.height ?? STORY_THUMBNAIL_HEIGHT;
  const quality = options.quality ?? STORY_THUMBNAIL_WEBP_QUALITY;
  const encoder =
    options.encoder ?? (options.host ? requireStyleSystemThumbnail(options.host, 'encodeStoryThumbnail') : undefined);
  if (!encoder) {
    throw new Error('encodeStoryThumbnail requires an injected StyleSystemHost.thumbnail service or encoder.');
  }
  return encoder.encode(input, { width, height, quality });
}
