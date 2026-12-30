import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';
import type { ReviewView } from '@agimon-ai/po-core/web';

/** Every Review action answers with the fresh view, including 404 and 409, so the tab refreshes in place. */
export interface ReviewActionResponse {
  readonly view?: ReviewView;
  readonly error?: string;
}

/**
 * This package's session routes, as data. No scope and no base path: the build reads both off
 * `src/extensions/workspaces/sessions/(backend)/api/review/`.
 */
export const routes = {
  /** The person tells Po how to handle an item that needs them. */
  guidance: {
    method: 'POST',
    path: '/guidance',
    response: undefined as unknown as ApiResponseOf<ReviewActionResponse>,
  },
  /** Accept findings for this session. */
  accept: { method: 'POST', path: '/accept', response: undefined as unknown as ApiResponseOf<ReviewActionResponse> },
  /** Undo an accept. */
  undoAccept: {
    method: 'POST',
    path: '/undo-accept',
    response: undefined as unknown as ApiResponseOf<ReviewActionResponse>,
  },
  /** Fix suggestions, change the rule, or let Po continue after a runaway. */
  request: { method: 'POST', path: '/request', response: undefined as unknown as ApiResponseOf<ReviewActionResponse> },
} as const satisfies ApiRoutes;
