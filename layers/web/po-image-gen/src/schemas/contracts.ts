import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ChatgptImageRequest } from '../services/chatgptImages/type';
import type { ImageArtifactStorage } from '../services/imagePromotion/type';

/** po-artifact's host storage, read by name; only the session-root lookup image promotion needs. */
export const IMAGE_ARTIFACTS_CONTRACT = defineServiceContract<ImageArtifactStorage>()('po/artifacts', {
  scope: 'host',
  description: 'Session artifact folders that generated images are copied into.',
});

interface StoredImage {
  name: string;
  width: number;
  height: number;
  size: number;
  mimeType: 'image/png';
}

/** Bound to one authorized session. The host owns admission, provider credentials and original bytes. */
export interface SessionImageArtifacts {
  generate(request: ChatgptImageRequest, cancellation?: AbortSignal): Promise<StoredImage>;
  download(name: string): Promise<Uint8Array<ArrayBuffer>>;
  list(): Promise<Array<StoredImage & { createdAt: string; toolCallId?: string }>>;
}

export const SESSION_IMAGE_ARTIFACTS_CONTRACT = defineServiceContract<SessionImageArtifacts>()(
  'po/session-image-artifacts',
  {
    scope: 'session',
    description: 'Generate and read images in the authorized session artifact store.',
  },
);
