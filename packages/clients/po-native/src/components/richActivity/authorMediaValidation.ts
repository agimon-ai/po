/** Detached media only. Paths, URLs and base64 strings are deliberately not accepted. */
export interface AuthorMediaSource {
  sessionId: string;
  bytes: Uint8Array;
  mimeType: string;
}
export interface AuthorEncodedImage {
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}
export interface AuthorCropRect {
  originX: number;
  originY: number;
  width: number;
  height: number;
}
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 32 * 1024 * 1024;
const limits: Record<string, number> = {
  'application/pdf': 32 * 1024 * 1024,
  'image/png': MAX_IMAGE_BYTES,
  'image/jpeg': MAX_IMAGE_BYTES,
  'video/mp4': 128 * 1024 * 1024,
  'video/quicktime': 128 * 1024 * 1024,
  'video/webm': 128 * 1024 * 1024,
};
export function validateAuthorSession(expectedSessionId: string, sessionId: string): void {
  if (
    typeof expectedSessionId !== 'string' ||
    !expectedSessionId ||
    expectedSessionId.length > 512 ||
    expectedSessionId !== sessionId
  )
    throw new Error('This media belongs to another session.');
}
/** Copies before any asynchronous work so callers cannot mutate a pending native operation. */
export function detachAuthorMedia(expectedSessionId: string, source: AuthorMediaSource): AuthorMediaSource {
  validateAuthorSession(expectedSessionId, source.sessionId);
  const limit = limits[source.mimeType];
  if (!limit || !(source.bytes instanceof Uint8Array) || !source.bytes.length || source.bytes.length > limit)
    throw new Error('The media type or byte length is not supported.');
  const bytes = new Uint8Array(source.bytes);
  const starts = (...prefix: number[]) => prefix.every((value, index) => bytes[index] === value);
  const valid =
    source.mimeType === 'application/pdf'
      ? starts(37, 80, 68, 70, 45)
      : source.mimeType === 'image/png'
        ? starts(137, 80, 78, 71, 13, 10, 26, 10)
        : source.mimeType === 'image/jpeg'
          ? starts(255, 216, 255)
          : source.mimeType === 'video/webm'
            ? starts(26, 69, 223, 163)
            : bytes.length >= 12 && bytes[4] === 102 && bytes[5] === 116 && bytes[6] === 121 && bytes[7] === 112;
  if (!valid) throw new Error('The media bytes do not match their declared type.');
  return { sessionId: source.sessionId, mimeType: source.mimeType, bytes };
}
export function validateAuthorImageSize(width: number, height: number): void {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0) || width * height > MAX_IMAGE_PIXELS)
    throw new Error('The image dimensions are too large or invalid.');
}
/** View-shot takes points on iOS and raster pixels on Android. Keep the encoded image inside its pixel budget. */
export function authorCaptureSize(width: number, height: number, maxSize: number, outputScale: number) {
  validateAuthorImageSize(width, height);
  if (!Number.isSafeInteger(maxSize) || maxSize < 1 || !Number.isFinite(outputScale) || outputScale <= 0)
    throw new Error('Invalid capture dimensions.');
  const scale = Math.min(1, maxSize / Math.max(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)) / outputScale,
    height: Math.max(1, Math.floor(height * scale)) / outputScale,
  };
}
export function validateAuthorCrop(rect: AuthorCropRect, width: number, height: number): void {
  validateAuthorImageSize(width, height);
  if (
    ![rect.originX, rect.originY, rect.width, rect.height].every(Number.isSafeInteger) ||
    rect.originX < 0 ||
    rect.originY < 0 ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.originX + rect.width > width ||
    rect.originY + rect.height > height
  )
    throw new Error('The crop must be an integer pixel rectangle inside the image.');
}
/** Never guess a rate for missing metadata or select an arbitrary track from adaptive media. */
export function authorVideoFrameRate(
  selected: number | null | undefined,
  available: readonly { frameRate: number | null }[],
): number | null {
  const rate = selected ?? (available.length === 1 ? available[0]?.frameRate : null);
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : null;
}
export function authorVideoFrameTime(current: number, duration: number, rate: number, direction: -1 | 1): number {
  if (
    ![current, duration, rate].every(Number.isFinite) ||
    current < 0 ||
    duration < 0 ||
    rate <= 0 ||
    (direction !== -1 && direction !== 1)
  )
    throw new Error('Frame stepping requires a known frame rate and valid playback time.');
  return Math.max(0, Math.min(duration, current + direction / rate));
}
export function assertAuthorActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('The media operation was cancelled.');
}
export function authorMediaError(reason: unknown): string {
  return reason instanceof Error ? reason.message : 'The media could not be displayed.';
}
