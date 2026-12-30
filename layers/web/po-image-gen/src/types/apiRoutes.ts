// Type-only imports: the native bundle loads this file and may not import po-core/web at runtime.
import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { ImageArtifact, ImageArtifactList } from './imageArtifacts';

export const routes = {
  listImages: {
    method: 'GET',
    path: '/artifacts',
    query: ['limit', 'cursor'],
    response: undefined as unknown as ApiResponseOf<ImageArtifactList>,
  },
  promoteImage: {
    method: 'POST',
    path: '/promote',
    response: undefined as unknown as ApiResponseOf<{ sessionId: string; path: string }>,
  },
  readImage: {
    method: 'GET',
    path: '/artifact',
    query: ['id', 'toolCallId', 'offset', 'count', 'sourceSha256'],
    response: undefined as unknown as ApiResponseOf<ImageArtifact>,
  },
} as const satisfies ApiRoutes;
