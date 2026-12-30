import type { AuthorImageFeedbackTarget } from '../../../../../types/imageFeedback';
import type { AuthorDocumentInput } from './authorViewportTypes';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Recheck caller identity and bytes before adapting an immutable image to author tools. */
export async function authorImageFeedbackDocument(
  target: AuthorImageFeedbackTarget,
  sessionId: string,
  signal: AbortSignal,
): Promise<AuthorDocumentInput> {
  if (
    target.sessionId !== sessionId ||
    target.mimeType !== 'image/png' ||
    !/^[a-zA-Z0-9_-]+$/u.test(sessionId) ||
    target.id.length === 0 ||
    target.originalPath.length === 0 ||
    !/^[a-f0-9]{64}$/u.test(target.sourceSha256)
  ) {
    throw new Error('Image feedback requires a verified artifact from the active session.');
  }
  if (
    target.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(target.data)
  ) {
    throw new Error('Image feedback PNG exceeds the size limit or is invalid.');
  }
  const binary = atob(target.data);
  const data = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (data.length > MAX_IMAGE_BYTES || PNG_SIGNATURE.some((byte, index) => data[index] !== byte)) {
    throw new Error('Image feedback requires PNG bytes.');
  }
  signal.throwIfAborted();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  signal.throwIfAborted();
  if (sha256 !== target.sourceSha256) throw new Error('Image feedback source digest does not match.');
  return {
    path: `image-artifact/${encodeURIComponent(target.id)}/${sha256}.png`,
    kind: 'image',
    title: 'Generated image feedback',
    sourceSha256: sha256,
    imageData: target.data,
    mediaUrl: `image-artifact:${sha256}`,
    imageArtifact: { id: target.id, sessionId, originalPath: target.originalPath, sourceSha256: sha256 },
  };
}
