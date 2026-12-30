import type { api } from '../../../../../../../generated/client.native';
import { IMAGE_ARTIFACT_CHUNK_BYTES, MAX_REFERENCE_BYTES } from '../../../../../../constants/imagegen';
import type { ImageArtifact } from '../../../../../../types/imageArtifacts';

/** The phone holds `<hostId>/<sessionId>`; the owning host answers with its own local session id. */
export function sameSession(sessionId: string, answered: string): boolean {
  return sessionId.slice(sessionId.indexOf('/') + 1) === answered;
}

/** Keep each JSON response finite before the native transport's nested Base64 encoding. */
export async function readImageChunks(
  client: Pick<ReturnType<typeof api.session>, 'readImage'>,
  sessionId: string,
  id: string,
  signal: AbortSignal,
): Promise<ImageArtifact | null> {
  let first: ImageArtifact | undefined;
  let offset = 0;
  const parts: string[] = [];
  do {
    if (signal.aborted) throw new Error('Image request was cancelled.');
    const result = await client.readImage({
      query: {
        id,
        offset: String(offset),
        count: String(IMAGE_ARTIFACT_CHUNK_BYTES),
        ...(first ? { sourceSha256: first.sourceSha256 } : {}),
      },
      signal,
    });
    if (signal.aborted) throw new Error('Image request was cancelled.');
    if (!result.ok) {
      if (result.status === 404 && !first) return null;
      throw new Error(result.error || 'An image could not be loaded.');
    }
    const image = result.data;
    if (!sameSession(sessionId, image.sessionId) || image.id !== id)
      throw new Error('Image belongs to another session or capture.');
    if (
      image.mimeType !== 'image/png' ||
      !/^[a-f0-9]{64}$/u.test(image.sourceSha256) ||
      !Number.isSafeInteger(image.byteLength) ||
      image.byteLength < 8 ||
      image.byteLength > MAX_REFERENCE_BYTES ||
      image.offset !== offset ||
      (first &&
        (image.sourceSha256 !== first.sourceSha256 ||
          image.byteLength !== first.byteLength ||
          image.originalPath !== first.originalPath))
    )
      throw new Error('The saved image changed or its chunk is invalid.');
    const length = Math.min(IMAGE_ARTIFACT_CHUNK_BYTES, image.byteLength - offset);
    if (
      typeof image.data !== 'string' ||
      image.data.length !== 4 * Math.ceil(length / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(image.data) ||
      image.data.endsWith('=') !== (length % 3 !== 0) ||
      image.data.endsWith('==') !== (length % 3 === 1)
    )
      throw new Error('The saved image chunk is incomplete.');
    first ??= image;
    parts.push(image.data);
    offset += length;
  } while (offset < first.byteLength);
  return { ...first, data: parts.join('') };
}
