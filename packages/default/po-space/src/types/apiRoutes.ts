import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  SpaceFolder,
  SpaceListing,
  SpacePickerSession,
  SpacePreview,
  SpaceRestoreResult,
  SpaceSummary,
  SpaceTemplates,
  SpaceTrashEntry,
  SpaceWriteResult,
} from './space';

/** Where a host mounts this package's API; the segment after /api/plugin/. */
export const API_BASE_PATH = 'space';

export const routes = {
  spaces: {
    method: 'GET',
    path: '/spaces',
    response: undefined as unknown as ApiResponseOf<{ spaces: SpaceSummary[] }>,
  },
  templates: {
    method: 'GET',
    path: '/templates',
    query: ['space'],
    response: undefined as unknown as ApiResponseOf<SpaceTemplates>,
  },
  fromTemplate: {
    method: 'POST',
    path: '/from-template',
    raw: true,
  },
  createSpace: {
    method: 'POST',
    path: '/spaces',
    response: undefined as unknown as ApiResponseOf<{ space: SpaceSummary }>,
  },
  renameSpace: {
    method: 'PATCH',
    path: '/spaces/:id',
    response: undefined as unknown as ApiResponseOf<{ space: SpaceSummary }>,
  },
  deleteSpace: {
    method: 'DELETE',
    path: '/spaces/:id',
    query: ['expectedInventoryDigest'],
    response: undefined as unknown as ApiResponseOf<{ trashEntry: SpaceTrashEntry }>,
  },
  list: {
    method: 'GET',
    path: '/',
    query: ['space'],
    response: undefined as unknown as ApiResponseOf<SpaceListing>,
  },
  preview: {
    method: 'GET',
    path: '/preview',
    query: ['space', 'path'],
    response: undefined as unknown as ApiResponseOf<SpacePreview>,
  },
  content: {
    method: 'GET',
    path: '/content',
    query: ['space', 'path'],
    raw: true,
  },
  createFolder: {
    method: 'POST',
    path: '/folders',
    response: undefined as unknown as ApiResponseOf<{ folder: SpaceFolder }>,
  },
  writeContent: {
    method: 'PUT',
    path: '/content',
    query: ['space', 'path'],
    raw: true,
    response: undefined as unknown as ApiResponseOf<SpaceWriteResult>,
  },
  renameEntry: {
    method: 'POST',
    path: '/rename',
    response: undefined as unknown as ApiResponseOf<{ path: string; kind: 'file' | 'folder' }>,
  },
  moveEntry: {
    method: 'POST',
    path: '/move',
    response: undefined as unknown as ApiResponseOf<{ path: string; reference: string; partial?: string }>,
  },
  deleteEntry: {
    method: 'DELETE',
    path: '/content',
    query: ['space', 'path', 'expectedInventoryDigest'],
    response: undefined as unknown as ApiResponseOf<{ trashEntry: SpaceTrashEntry }>,
  },
  listTrash: {
    method: 'GET',
    path: '/trash',
    response: undefined as unknown as ApiResponseOf<{ entries: SpaceTrashEntry[] }>,
  },
  restoreTrash: {
    method: 'POST',
    path: '/trash/:entryId/restore',
    response: undefined as unknown as ApiResponseOf<SpaceRestoreResult>,
  },
  purgeTrash: {
    method: 'DELETE',
    path: '/trash/:entryId',
    response: undefined as unknown as ApiResponseOf<{ ok: boolean }>,
  },
  pickerSessions: {
    method: 'POST',
    path: '/picker-sessions',
    response: undefined as unknown as ApiResponseOf<{ sessions: SpacePickerSession[] }>,
  },
  sessionPreview: {
    method: 'GET',
    path: '/sessions/:sessionId/preview',
    query: ['space', 'path'],
    response: undefined as unknown as ApiResponseOf<SpacePreview>,
  },
  sessionContent: {
    method: 'GET',
    path: '/sessions/:sessionId/content',
    query: ['space', 'path'],
    raw: true,
  },
} as const satisfies ApiRoutes;
