import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  ArtifactActions,
  ArtifactMoveResult,
  ArtifactPreview,
  ArtifactRevealResult,
  ArtifactShareResult,
  ArtifactSnapshot,
} from './artifacts';

export const routes = {
  list: {
    method: 'GET',
    path: '/',
    query: ['scope'],
    response: undefined as unknown as ApiResponseOf<ArtifactSnapshot>,
  },
  preview: {
    method: 'GET',
    path: '/preview',
    query: ['path', 'scope'],
    response: undefined as unknown as ApiResponseOf<ArtifactPreview>,
  },
  content: {
    method: 'GET',
    path: '/content',
    query: ['path', 'scope', 'preview'],
    raw: true,
  },
  move: {
    method: 'POST',
    path: '/move',
    response: undefined as unknown as ApiResponseOf<ArtifactMoveResult>,
  },
  actions: {
    method: 'GET',
    path: '/actions',
    response: undefined as unknown as ApiResponseOf<ArtifactActions>,
  },
  reveal: {
    method: 'POST',
    path: '/reveal',
    response: undefined as unknown as ApiResponseOf<ArtifactRevealResult>,
  },
  share: {
    method: 'POST',
    path: '/share',
    response: undefined as unknown as ApiResponseOf<ArtifactShareResult>,
  },
} as const satisfies ApiRoutes;
