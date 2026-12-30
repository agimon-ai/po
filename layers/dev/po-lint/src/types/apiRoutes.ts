import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { CodeReviewRequestResult } from './webCodeReview';

/**
 * This package's routes, as data. No scope and no base path: the build reads
 * both off `src/extensions/workspaces/sessions/(backend)/api/lint/`.
 */
export const routes = {
  /** The person asks Po to fix the selected findings, or to adjust the rules behind them. */
  request: {
    method: 'POST',
    path: '/requests',
    response: undefined as unknown as ApiResponseOf<CodeReviewRequestResult>,
  },
} as const satisfies ApiRoutes;
