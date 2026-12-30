import { nativeImage } from 'electron';

const MAX_SIDE = 1568;
const JPEG_QUALITY = 80;

/**
 * The picture a model gets. A full-size window PNG can be several MB, and a session cancels its own answer when
 * one result floods its event queue. Models scale larger pictures down anyway.
 */
export function modelScreenshot(png: Buffer): { mimeType: 'image/png' | 'image/jpeg'; data: string } {
  const image = nativeImage.createFromBuffer(png);
  if (!image.isEmpty()) {
    const { width, height } = image.getSize();
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    const sized = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)), quality: 'good' }) : image;
    const jpeg = sized.toJPEG(JPEG_QUALITY);
    if (jpeg.length > 0 && jpeg.length < png.length) return { mimeType: 'image/jpeg', data: jpeg.toString('base64') };
  }
  return { mimeType: 'image/png', data: png.toString('base64') };
}
