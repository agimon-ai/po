import type { ComposerCapture, WebPluginContextItem } from '@agimon-ai/po-core/web';

export const MAX_COMPOSER_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_COMPOSER_TEXT_BYTES = 100 * 1024;

export function contextFields(item: WebPluginContextItem): { name: string; content: string; valid: boolean } {
  const name = item.label
    .trim()
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  const content = item.content.trim();
  return {
    name,
    content,
    valid:
      item.kind.trim() !== '' && item.source.trim() !== '' && item.id.trim() !== '' && name !== '' && content !== '',
  };
}

export function isCaptureShape(capture: ComposerCapture): boolean {
  const context: unknown = capture.context;
  if (typeof capture.data !== 'string' || (capture.mimeType !== 'image/png' && capture.mimeType !== 'image/jpeg')) {
    return false;
  }
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return false;
  const item = context as Record<string, unknown>;
  return (
    typeof item.kind === 'string' &&
    typeof item.source === 'string' &&
    typeof item.id === 'string' &&
    typeof item.label === 'string' &&
    typeof item.content === 'string' &&
    (item.url === undefined || typeof item.url === 'string')
  );
}

const MAX_COMPOSER_CAPTURE_DIMENSION = 1600;

export function decodeCanonicalBase64(data: string): string | null {
  if (data === '' || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  try {
    const decoded = atob(data);
    return btoa(decoded) === data ? decoded : null;
  } catch {
    return null;
  }
}

function uint16(binary: string, offset: number): number {
  return binary.charCodeAt(offset) * 0x100 + binary.charCodeAt(offset + 1);
}

function uint32(binary: string, offset: number): number {
  return (
    binary.charCodeAt(offset) * 0x1000000 +
    binary.charCodeAt(offset + 1) * 0x10000 +
    binary.charCodeAt(offset + 2) * 0x100 +
    binary.charCodeAt(offset + 3)
  );
}

function pngDimensions(binary: string): { width: number; height: number } | null {
  const signature = '\x89PNG\r\n\x1a\n';
  if (binary.length < 24 || !binary.startsWith(signature) || binary.slice(12, 16) !== 'IHDR') return null;
  return { width: uint32(binary, 16), height: uint32(binary, 20) };
}

function jpegDimensions(binary: string): { width: number; height: number } | null {
  if (
    binary.length < 4 ||
    binary.charCodeAt(0) !== 0xff ||
    binary.charCodeAt(1) !== 0xd8 ||
    binary.charCodeAt(2) !== 0xff
  ) {
    return null;
  }
  const startOfFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset < binary.length) {
    if (binary.charCodeAt(offset) !== 0xff) return null;
    while (binary.charCodeAt(offset) === 0xff) offset += 1;
    if (offset >= binary.length) return null;
    const marker = binary.charCodeAt(offset);
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > binary.length) return null;
    const segmentLength = uint16(binary, offset);
    if (segmentLength < 2 || offset + segmentLength > binary.length) return null;
    if (startOfFrameMarkers.has(marker)) {
      if (segmentLength < 7) return null;
      return { width: uint16(binary, offset + 5), height: uint16(binary, offset + 3) };
    }
    offset += segmentLength;
  }
  return null;
}

export function validCaptureDimensions(binary: string, mimeType: ComposerCapture['mimeType']): boolean {
  const dimensions = mimeType === 'image/png' ? pngDimensions(binary) : jpegDimensions(binary);
  return (
    dimensions !== null &&
    dimensions.width > 0 &&
    dimensions.height > 0 &&
    dimensions.width <= MAX_COMPOSER_CAPTURE_DIMENSION &&
    dimensions.height <= MAX_COMPOSER_CAPTURE_DIMENSION
  );
}

/** Validates a standalone capture without reading or changing the composer. */
export function validateComposerCapture(capture: ComposerCapture): void {
  if (!isCaptureShape(capture) || !contextFields(capture.context).valid) {
    throw new Error('Capture needs a base64 PNG or JPEG image and valid context.');
  }
  if (capture.data.length > Math.ceil(MAX_COMPOSER_IMAGE_BYTES / 3) * 4) {
    throw new Error('Capture exceeds the 10 MB image limit.');
  }
  const image = decodeCanonicalBase64(capture.data);
  if (image === null || !validCaptureDimensions(image, capture.mimeType)) {
    throw new Error('Capture needs a valid PNG or JPEG image.');
  }
  if (
    image.length > MAX_COMPOSER_IMAGE_BYTES ||
    new TextEncoder().encode(capture.context.content).byteLength > MAX_COMPOSER_TEXT_BYTES
  ) {
    throw new Error('Capture exceeds the attachment budget.');
  }
}
