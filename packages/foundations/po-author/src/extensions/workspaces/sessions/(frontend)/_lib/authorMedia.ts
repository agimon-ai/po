import { rangedFileBlob, svgImageUrl } from '@agimon-ai/po-web-components';

import { fetchAuthorSource } from './authorFiles';

/**
 * Native media elements cannot perform the remote session's encrypted HTTP exchange.
 *
 * `source` addresses the host's own session file route, which the route table
 * declares as `file` with `host: true`; this package serves no bytes of its
 * own. The transport stays raw because what comes back is a blob, and a call
 * through the generated client reads the body as JSON to report a refusal.
 *
 * An SVG comes back as a sized data URL (see `svgImageUrl`), so it has an
 * intrinsic size and a region capture can still draw it to a canvas.
 */
const MEDIA_RANGE_CHUNK_BYTES = 25 * 1024 * 1024;
const MEDIA_RANGED_MAX_BYTES = 128 * 1024 * 1024;

export async function loadAuthorMedia(
  source: string,
  signal: AbortSignal,
  imageData?: string,
): Promise<{ url: string; dispose(): void }> {
  let blob: Blob;
  if (imageData !== undefined) {
    blob = new Blob([Uint8Array.from(atob(imageData), (character) => character.charCodeAt(0))], { type: 'image/png' });
  } else {
    const response = await fetchAuthorSource(source, { signal, cache: 'no-store' });
    if (response.status === 413) {
      blob = await rangedFileBlob(
        async (headers, partSignal) => {
          const part = await fetchAuthorSource(source, { signal: partSignal, cache: 'no-store', headers });
          if (!part.ok) throw new Error(`Author media could not be loaded (${part.status}).`);
          return part;
        },
        MEDIA_RANGE_CHUNK_BYTES,
        MEDIA_RANGED_MAX_BYTES,
        signal,
      );
    } else {
      if (!response.ok) throw new Error(`Author media could not be loaded (${response.status}).`);
      blob = await response.blob();
    }
    if (blob.type.startsWith('image/svg+xml')) {
      const url = svgImageUrl(await blob.text());
      signal.throwIfAborted();
      return { url, dispose() {} };
    }
  }
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  let disposed = false;
  return {
    url,
    dispose() {
      if (disposed) return;
      disposed = true;
      URL.revokeObjectURL(url);
    },
  };
}
