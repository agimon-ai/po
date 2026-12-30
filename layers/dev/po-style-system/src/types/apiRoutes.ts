import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  BuildStoryPreviewView,
  DisposeStoryPreviewView,
  ExportStoryPreviewImageView,
  StoryPreviewMetadataView,
} from './previewApi';
import type { PromotedRenderImage, RenderImage, RenderImagesPage } from './renderImages';
import type { StoryReviewDetail, StoryReviewPage, StoryReviewReceipt } from './storyReviewApi';
import type { StyleSystemCatalogView } from './styleSystemCatalog';

export const routes = {
  catalog: {
    method: 'POST',
    path: '/catalog',
    response: undefined as unknown as ApiResponseOf<StyleSystemCatalogView>,
  },
  metadata: {
    method: 'POST',
    path: '/metadata',
    response: undefined as unknown as ApiResponseOf<StoryPreviewMetadataView>,
  },
  build: {
    method: 'POST',
    path: '/build',
    response: undefined as unknown as ApiResponseOf<BuildStoryPreviewView>,
  },
  image: {
    method: 'POST',
    path: '/image',
    response: undefined as unknown as ApiResponseOf<ExportStoryPreviewImageView>,
  },
  dispose: {
    method: 'DELETE',
    path: '/artifact',
    response: undefined as unknown as ApiResponseOf<DisposeStoryPreviewView>,
  },
  thumbnail: {
    method: 'GET',
    path: '/thumbnail',
    query: ['storyPath', 'appPath', 'exportName', 'theme'],
    raw: true,
  },
  promoteRender: {
    method: 'POST',
    path: '/render/promote',
    response: undefined as unknown as ApiResponseOf<PromotedRenderImage>,
  },
  renders: {
    method: 'GET',
    path: '/renders',
    response: undefined as unknown as ApiResponseOf<RenderImagesPage>,
  },
  render: {
    method: 'GET',
    path: '/render',
    query: ['id', 'offset', 'count', 'sourceSha256'],
    response: undefined as unknown as ApiResponseOf<RenderImage>,
  },
  list: { method: 'GET', path: '/reviews', response: undefined as unknown as ApiResponseOf<StoryReviewPage> },
  detail: { method: 'GET', path: '/reviews/:id', response: undefined as unknown as ApiResponseOf<StoryReviewDetail> },
  frame: { method: 'GET', path: '/reviews/:id/frames/:frameId', raw: true },
  requests: {
    method: 'POST',
    path: '/reviews/:id/requests',
    response: undefined as unknown as ApiResponseOf<StoryReviewReceipt>,
  },
  dispositions: {
    method: 'POST',
    path: '/reviews/:id/dispositions',
    response: undefined as unknown as ApiResponseOf<{ revision: number; status: string }>,
  },
  rerun: {
    method: 'POST',
    path: '/reviews/:id/rerun',
    response: undefined as unknown as ApiResponseOf<{ status: string; reason?: string; reviewId?: string }>,
  },
} as const satisfies ApiRoutes;
