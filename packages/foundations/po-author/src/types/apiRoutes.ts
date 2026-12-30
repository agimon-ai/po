import { apiResponse, defineApiRoutes } from '@agimon-ai/po-core/native';

import type { AuthorOpenFileResult } from './author';
import type { AuthorAnnotationsView, AuthorSessionView } from './authorApi';
import type { DocumentPreflightReport, ParsedStructuredDocument } from './structuredDocuments';

/**
 * This package's routes, as data.
 *
 * No scope and no base path. The build reads both off
 * `src/extensions/workspaces/sessions/(backend)/api/author/`, so the mount is
 * stated once, by the folder that creates it. The browser used to restate it:
 * `authorStateUrl` built one URL from `API_BASE_PATH` and the document helper
 * two files away spelled `author` out again as a literal, so the two could
 * disagree and nothing would say so.
 *
 * The order below is the order the three Hono apps register in: `/state` and
 * `/annotations` in `authorApi`, the eight bridge routes in `authorBridgeApi`,
 * the three document routes in `authorDocumentApi`. A reviewer can read the two
 * side by side.
 *
 * Response types are named only where a caller reads the body. The bridge
 * routes are called by the hub's author channel over `requestSessionApi`, which
 * has its own message vocabulary and never sees this client.
 */
export const routes = defineApiRoutes({
  state: {
    method: 'GET',
    path: '/state',
    response: apiResponse<AuthorSessionView>(),
  },
  /** Read-only feedback ledger: every capture the person sent and where each annotation stands. */
  annotations: {
    method: 'GET',
    path: '/annotations',
    response: apiResponse<AuthorAnnotationsView>(),
  },
  bridgeRegister: {
    method: 'POST',
    path: '/bridge/register',
  },
  bridgeCatalog: {
    method: 'POST',
    path: '/bridge/catalog',
  },
  /** Long-polls for the next capability request, so it settles when one arrives. */
  bridgeNext: {
    method: 'POST',
    path: '/bridge/next',
  },
  bridgeResult: {
    method: 'POST',
    path: '/bridge/result',
  },
  bridgeCancelled: {
    method: 'POST',
    path: '/bridge/cancelled',
  },
  bridgeDisconnect: {
    method: 'POST',
    path: '/bridge/disconnect',
  },
  bridgeClose: {
    method: 'POST',
    path: '/bridge/close',
  },
  bridgeDescribe: {
    method: 'GET',
    path: '/bridge/describe',
    query: ['alias'],
  },
  bridgeInvoke: {
    method: 'POST',
    path: '/bridge/invoke',
  },
  /**
   * Parses one structured document.
   *
   * Answers a byte-length summary instead when the request names no format,
   * which is the agent-side tool path; the page always names one.
   */
  documentsOpen: {
    method: 'POST',
    path: '/documents/open',
    query: ['session'],
    response: apiResponse<ParsedStructuredDocument | AuthorOpenFileResult>(),
  },
  documentsPreflight: {
    method: 'POST',
    path: '/documents/preflight',
    query: ['session'],
    response: apiResponse<DocumentPreflightReport>(),
  },
  documentsSerialize: {
    method: 'POST',
    path: '/documents/serialize',
    query: ['session'],
    response: apiResponse<{ bytes: string; encoding: string }>(),
  },
  /** Exact source bytes and conditional replacement, scoped to this Author session. */
  file: {
    method: 'GET',
    path: '/file',
    query: ['path'],
    raw: true,
  },
  fileWrite: {
    method: 'PUT',
    path: '/file',
    query: ['path'],
    raw: true,
  },
});
