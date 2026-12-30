import { runBrowserCallback } from '@agimon-ai/po-core/web';
import { drawableImageUrl, type MarkdownMedia } from '@agimon-ai/po-web-components';

import type { AuthorDocumentInput } from './authorViewportTypes';

const MAX_DIMENSION = 4096;
const MERMAID_SOURCE_MAX_CHARACTERS = 8 * 1024;

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/**
 * A picture opened from rendered Markdown, as an in-memory Author image.
 *
 * Every picture becomes PNG bytes held in the document, so annotation and
 * capture work the same for a raster image, an SVG and a mermaid diagram, and
 * nothing is written back. The path is synthetic and keyed by content, so the
 * same picture reopens with its unsent drafts.
 */
export async function authorMarkdownMediaDocument(
  media: MarkdownMedia,
  signal: AbortSignal,
): Promise<AuthorDocumentInput> {
  const image = new Image();
  image.src = await drawableImageUrl(media.url, signal);
  await image.decode();
  signal.throwIfAborted();
  if (image.naturalWidth === 0 || image.naturalHeight === 0) throw new Error('This picture has no size to annotate.');
  const scale = Math.min(1, MAX_DIMENSION / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Canvas is unavailable.');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  let png: Blob | null;
  try {
    png = await runBrowserCallback<Blob | null>(({ resolve }) => canvas.toBlob(resolve, 'image/png'));
  } catch (cause) {
    // A cross-origin image taints the canvas; there are no bytes to annotate.
    throw new Error('This picture comes from another site and cannot be annotated.', { cause });
  }
  if (png === null) throw new Error('This picture could not be prepared for annotation.');
  const bytes = new Uint8Array(await png.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  signal.throwIfAborted();
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    path: `markdown-media/${sha256}.png`,
    kind: 'image',
    title: media.title,
    sourceSha256: sha256,
    imageData: base64(bytes),
    mediaUrl: `markdown-media:${sha256}`,
    markdownMedia: {
      kind: media.kind,
      ...(media.sourcePath === undefined ? {} : { sourcePath: media.sourcePath }),
      ...(media.documentPath === undefined ? {} : { documentPath: media.documentPath }),
      // ponytail: a very long diagram is cut to keep the capture packet under its 64 KiB cap; the document path still leads to the full text.
      ...(media.mermaidSource === undefined
        ? {}
        : { mermaidSource: media.mermaidSource.slice(0, MERMAID_SOURCE_MAX_CHARACTERS) }),
    },
  };
}
