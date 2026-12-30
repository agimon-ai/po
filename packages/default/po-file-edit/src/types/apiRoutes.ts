import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { FileEditsDetailView, FileEditsPreviewView, FileEditsSaveView } from './fileEditsApi';

/**
 * This package's routes, as data.
 *
 * No scope and no base path. The build reads both off
 * `src/extensions/workspaces/sessions/(backend)/api/file-edits/`, so the mount
 * is stated once, by the folder that creates it. They used to be written here,
 * in the contract and again inside every URL the page built, and the copies
 * were free to disagree.
 *
 * This is the one file the routes, the Hono app and the browser all read, so a
 * path cannot move on one side alone.
 */
export const routes = {
  detail: {
    method: 'GET',
    path: '/detail',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<FileEditsDetailView>,
  },
  preview: {
    method: 'GET',
    path: '/preview',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<FileEditsPreviewView>,
  },
  save: {
    method: 'PUT',
    path: '/content',
    response: undefined as unknown as ApiResponseOf<FileEditsSaveView>,
  },
  /** The same path as `save`; the method is the whole of the difference. */
  remove: {
    method: 'DELETE',
    path: '/content',
    query: ['path'],
  },
  /**
   * The host's own bytes route, not this package's.
   *
   * `host: true` hangs it off the session root rather than under `/plugins`,
   * which is how the cockpit already serves it. Declaring it here is the first
   * time anything records that this package's previews depend on it.
   */
  file: {
    method: 'GET',
    path: '/file',
    raw: true,
    query: ['path'],
    host: true,
  },
} as const satisfies ApiRoutes;
