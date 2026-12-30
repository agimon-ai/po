import { runBrowserCallback, type ComposerCapture, type WebPluginContextItem } from '@agimon-ai/po-core/web';

import {
  AUTHOR_CAPTURE_MAX_BYTES,
  AUTHOR_CAPTURE_MAX_DIMENSION,
  AUTHOR_REGION_COLORS,
  type AuthorCaptureProvider,
} from './authorCapturePacket';
import { validAuthorStroke } from './authorRegions';
import type { AuthorCrop, AuthorRegionDraft } from './authorViewportTypes';

export {
  AUTHOR_CAPTURE_MAX_DIMENSION,
  AUTHOR_CAPTURE_MAX_BYTES,
  AUTHOR_PACKET_MAX_BYTES,
  AUTHOR_COMMENT_MAX_BYTES,
  AUTHOR_QUOTE_MAX_BYTES,
  AUTHOR_REGION_COLORS,
  createAuthorCapturePacket,
  authorDocumentContextContent,
  authorCaptureContext,
  type AuthorCapturePacketRegion,
  type AuthorCapturePacket,
  type AuthorCaptureProvider,
} from './authorCapturePacket';

function annotationForeground(color: string): '#101216' | '#ffffff' {
  const red = Number.parseInt(color.slice(1, 3), 16);
  const green = Number.parseInt(color.slice(3, 5), 16);
  const blue = Number.parseInt(color.slice(5, 7), 16);
  return red * 299 + green * 587 + blue * 114 >= 150_000 ? '#101216' : '#ffffff';
}

function canvasBlob(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Blob> {
  return runBrowserCallback<Blob>(({ resolve, reject }) => {
    canvas.toBlob(
      (blob) => (blob === null ? reject(new Error('Unable to capture viewport')) : resolve(blob)),
      type,
      quality,
    );
  });
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason;
}

async function boundedCanvasCapture(
  canvas: HTMLCanvasElement,
): Promise<{ data: string; mimeType: 'image/png' | 'image/jpeg' }> {
  let mimeType: 'image/png' | 'image/jpeg' = 'image/png';
  let blob = await canvasBlob(canvas, mimeType);
  for (const quality of [0.9, 0.75, 0.6, 0.45, 0.3]) {
    if (blob.size <= AUTHOR_CAPTURE_MAX_BYTES) break;
    mimeType = 'image/jpeg';
    blob = await canvasBlob(canvas, mimeType, quality);
  }
  if (blob.size > AUTHOR_CAPTURE_MAX_BYTES) throw new Error('Viewport capture exceeds 2 MiB');
  return { data: await base64(blob), mimeType };
}

export function imageCaptureProvider(image: HTMLImageElement, crop?: AuthorCrop): AuthorCaptureProvider {
  return {
    async capture(signal) {
      throwIfAborted(signal);
      const normalized = crop ?? { x: 0, y: 0, width: 1, height: 1 };
      const source = {
        x: normalized.x * image.naturalWidth,
        y: normalized.y * image.naturalHeight,
        width: normalized.width * image.naturalWidth,
        height: normalized.height * image.naturalHeight,
      };
      if (source.width <= 0 || source.height <= 0) throw new Error('Image is not ready to capture');
      const scale = Math.min(1, AUTHOR_CAPTURE_MAX_DIMENSION / Math.max(source.width, source.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(source.width * scale));
      canvas.height = Math.max(1, Math.round(source.height * scale));
      const context = canvas.getContext('2d');
      if (context === null) throw new Error('Canvas is unavailable');
      context.drawImage(image, source.x, source.y, source.width, source.height, 0, 0, canvas.width, canvas.height);
      const capture = await boundedCanvasCapture(canvas);
      throwIfAborted(signal);
      return capture;
    },
  };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return runBrowserCallback<HTMLImageElement>(({ resolve, reject }) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Unable to load a region capture.'));
    image.src = url;
  });
}

export function multiRegionCaptureProvider(regions: readonly AuthorRegionDraft[]): AuthorCaptureProvider {
  return {
    async capture(signal) {
      throwIfAborted(signal);
      if (regions.length === 0 || regions.length > 16) throw new Error('Capture requires between 1 and 16 regions.');
      const tiles = [];
      for (const region of regions) {
        const image = region.thumbnailUrl === undefined ? undefined : await loadImage(region.thumbnailUrl);
        throwIfAborted(signal);
        const width = image?.naturalWidth ?? region.viewport.width;
        const height = image?.naturalHeight ?? region.viewport.height;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new Error('Image is not ready to capture');
        }
        tiles.push({ region, image, width, height });
      }
      const width = Math.min(AUTHOR_CAPTURE_MAX_DIMENSION, Math.max(...tiles.map((tile) => tile.width)));
      const naturalHeight = tiles.reduce((height, tile) => height + (tile.height * width) / tile.width, 0);
      const scale = Math.min(1, AUTHOR_CAPTURE_MAX_DIMENSION / Math.max(width, naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (context === null) throw new Error('Canvas is unavailable');
      context.scale(scale, scale);
      context.fillStyle = '#101216';
      context.fillRect(0, 0, width, naturalHeight);
      let y = 0;
      for (const [index, { region, image, width: sourceWidth, height: sourceHeight }] of tiles.entries()) {
        const annotationColor = AUTHOR_REGION_COLORS[index % AUTHOR_REGION_COLORS.length]!;
        throwIfAborted(signal);
        const tileHeight = (sourceHeight * width) / sourceWidth;
        const drawWidth = width;
        const drawHeight = tileHeight;
        const drawX = 0;
        const drawY = y;
        let labelX = drawX;
        let labelY = drawY;
        if (image !== undefined) {
          context.drawImage(image, drawX, drawY, drawWidth, drawHeight);
          if (region.stroke !== undefined) {
            if (!validAuthorStroke(region.stroke)) throw new Error('Invalid feedback stroke geometry.');
            context.beginPath();
            region.stroke.forEach((point, index) => {
              const x = drawX + point.x * drawWidth;
              const y = drawY + point.y * drawHeight;
              if (index === 0) context.moveTo(x, y);
              else context.lineTo(x, y);
            });
            context.strokeStyle = annotationColor;
            context.lineWidth = Math.max(3, Math.min(drawWidth, drawHeight) / 150);
            context.lineCap = 'round';
            context.lineJoin = 'round';
            context.stroke();
            labelX = drawX + region.stroke[0]!.x * drawWidth;
            labelY = drawY + region.stroke[0]!.y * drawHeight;
          } else if ('rect' in region.anchor) {
            const rect = region.anchor.rect;
            const rx = drawX + rect.x * drawWidth;
            const ry = drawY + rect.y * drawHeight;
            const rw = rect.width * drawWidth;
            const rh = rect.height * drawHeight;
            context.fillStyle = 'rgba(8,10,13,0.62)';
            context.fillRect(drawX, drawY, drawWidth, Math.max(0, ry - drawY));
            context.fillRect(drawX, ry + rh, drawWidth, Math.max(0, drawY + drawHeight - ry - rh));
            context.fillRect(drawX, ry, Math.max(0, rx - drawX), rh);
            context.fillRect(rx + rw, ry, Math.max(0, drawX + drawWidth - rx - rw), rh);
            context.strokeStyle = annotationColor;
            context.lineWidth = 3;
            context.strokeRect(rx, ry, rw, rh);
            labelX = rx;
            labelY = ry;
          } else if ('point' in region.anchor) {
            const px = drawX + region.anchor.point.x * drawWidth;
            const py = drawY + region.anchor.point.y * drawHeight;
            const radius = Math.max(6, Math.min(14, Math.min(drawWidth, drawHeight) / 12));
            context.beginPath();
            context.arc(px, py, radius, 0, Math.PI * 2);
            context.fillStyle = annotationColor;
            context.fill();
            context.strokeStyle = annotationForeground(annotationColor);
            context.lineWidth = 2;
            context.stroke();
            labelX = px + radius;
            labelY = py - radius;
          }
        }
        // Keep ordinals readable after downscaling, but never larger than their image.
        const ordinal = String(index + 1);
        let badgeScale = Math.min(1 / scale, drawHeight / 36);
        context.font = `bold ${String(24 * badgeScale)}px monospace`;
        const measuredWidth = context.measureText(ordinal).width + 12 * badgeScale;
        if (measuredWidth > drawWidth) badgeScale *= drawWidth / measuredWidth;
        context.font = `bold ${String(24 * badgeScale)}px monospace`;
        context.textBaseline = 'top';
        const padding = 6 * badgeScale;
        const labelWidth = Math.min(drawWidth, context.measureText(ordinal).width + padding * 2);
        const labelHeight = 36 * badgeScale;
        labelX = Math.max(drawX, Math.min(labelX, drawX + drawWidth - labelWidth));
        labelY = Math.max(drawY, Math.min(labelY, drawY + drawHeight - labelHeight));
        context.fillStyle = annotationColor;
        context.fillRect(labelX, labelY, labelWidth, labelHeight);
        context.fillStyle = annotationForeground(annotationColor);
        context.fillText(ordinal, labelX + padding, labelY + padding);
        y += tileHeight;
      }
      throwIfAborted(signal);
      return boundedCanvasCapture(canvas);
    },
  };
}

export async function attachAuthorCapture(
  provider: AuthorCaptureProvider,
  context: WebPluginContextItem,
  attach: (capture: ComposerCapture) => void,
  signal?: AbortSignal,
): Promise<void> {
  const capture = await provider.capture(signal);
  throwIfAborted(signal);
  attach({ ...capture, context });
}
