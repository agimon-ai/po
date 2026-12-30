import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  DecisionList,
  DecisionReply,
  OverviewReply,
  PageCorrection,
  PageDocument,
  PageList,
  ReportReply,
} from './objectivesPage';

export const routes = {
  overview: { method: 'GET', path: '/overview', response: undefined as unknown as ApiResponseOf<OverviewReply> },
  report: {
    method: 'GET',
    path: '/reports/:positionId/:start',
    response: undefined as unknown as ApiResponseOf<ReportReply>,
  },
  decisions: { method: 'GET', path: '/decisions', response: undefined as unknown as ApiResponseOf<DecisionList> },
  decision: { method: 'GET', path: '/decisions/:id', response: undefined as unknown as ApiResponseOf<DecisionReply> },
  answer: { method: 'POST', path: '/decisions/:id', response: undefined as unknown as ApiResponseOf<unknown> },
  views: { method: 'GET', path: '/views', response: undefined as unknown as ApiResponseOf<PageList> },
  view: {
    method: 'GET',
    path: '/views/:positionId/:viewId',
    query: ['theme', 'frame'],
    response: undefined as unknown as ApiResponseOf<PageDocument>,
  },
  correct: {
    method: 'POST',
    path: '/views/:positionId/:viewId/corrections',
    response: undefined as unknown as ApiResponseOf<PageCorrection>,
  },
} as const satisfies ApiRoutes;
