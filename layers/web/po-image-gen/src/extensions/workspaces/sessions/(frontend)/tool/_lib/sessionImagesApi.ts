import type { t as Translate } from '@agimon-ai/po-core/web';

import { api } from '../../../../../../../generated/client';
import type { ImageArtifact } from '../../../../../../types/imageArtifacts';
import { inlineImageData } from './imageFeedback';

/** Resolve transcript identity at the session boundary, not from result metadata paths. */
export async function resolveTranscriptImage(
  sessionId: string,
  toolCallId: string,
  src: string,
  signal: AbortSignal,
  t: typeof Translate,
  inlineOnly = false,
): Promise<{ id: string; artifact?: ImageArtifact; inlineData?: string }> {
  if (inlineOnly) {
    signal.throwIfAborted();
    const inlineData = inlineImageData(src);
    if (!inlineData) throw new Error(t('imageGen.invalidInline', 'The inline image is not a valid bounded PNG.'));
    return { id: `inline-${toolCallId}`, inlineData };
  }
  const response = await api.session(sessionId).readImage({ query: { toolCallId }, signal });
  signal.throwIfAborted();
  if (response.ok) {
    if (response.data.sessionId !== sessionId)
      throw new Error(t('imageGen.otherSession', 'Image belongs to another session.'));
    return { id: response.data.id, artifact: response.data };
  }
  if (response.status !== 404)
    throw new Error(response.error || t('imageGen.cannotLoad', 'This image could not be loaded.'));
  const inlineData = inlineImageData(src);
  if (!inlineData) throw new Error(t('imageGen.invalidInline', 'The inline image is not a valid bounded PNG.'));
  return { id: `inline-${toolCallId}`, inlineData };
}
