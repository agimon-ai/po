import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  VideoAssetsResult,
  VideoCreateProjectResult,
  VideoEditorContext,
  VideoImportAssetResult,
  VideoRenderJob,
} from './videoEditor';

export const routes = {
  context: {
    method: 'GET',
    path: '/context',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<VideoEditorContext>,
  },
  /** PNG bytes of one frame. */
  frame: { method: 'GET', path: '/frame', query: ['path', 't'], raw: true },
  /** The composition's render this session, or null. */
  renderStatus: {
    method: 'GET',
    path: '/render',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<VideoRenderJob | null>,
  },
  /** Body: `{ path, jobId }`. Returns at once; the same `jobId` or a running render returns the stored job. */
  startRender: {
    method: 'POST',
    path: '/render',
    response: undefined as unknown as ApiResponseOf<VideoRenderJob>,
  },
  /** Body: `{ path, jobId }`. A no-op returning null unless `jobId` names the stored render. */
  cancelRender: {
    method: 'POST',
    path: '/render/cancel',
    response: undefined as unknown as ApiResponseOf<VideoRenderJob | null>,
  },
  /** Lists assets and recent renders for a composition without starting Studio. */
  assets: {
    method: 'GET',
    path: '/assets',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<VideoAssetsResult>,
  },
  /** Body: `{ path, source, targetName? }`. Copies a session artifact or workspace media file into `<composition-dir>/assets/`. */
  importAsset: {
    method: 'POST',
    path: '/assets/import',
    response: undefined as unknown as ApiResponseOf<VideoImportAssetResult>,
  },
  /** Body: `{ title }`. Scaffolds a new HyperFrames video project under `artifact:videos/<slug>/`. */
  createProject: {
    method: 'POST',
    path: '/projects',
    response: undefined as unknown as ApiResponseOf<VideoCreateProjectResult>,
  },
} as const satisfies ApiRoutes;
