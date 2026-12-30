import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { PlanDetailView, PlanSaveView } from './planApi';
import type { PlanDecision, PlanDecisionsView } from './planDecisions';
import type { PlanModesView, PlanModesWrite } from './planModes';

/**
 * This package's routes, as data.
 *
 * No scope and no base path. The build reads both off
 * `src/extensions/workspaces/sessions/(backend)/api/plans/`, so the mount is
 * stated once, by the folder that creates it. The paths used to be written
 * here as helpers, again in the contract, and again inside every URL the page
 * built, and the copies were free to disagree.
 *
 * This is the one file the routes, the Hono app and the browser all read, so a
 * path cannot move on one side alone.
 *
 * The `plans` routes take no query or path parameter: a session has one current
 * plan, so `current` answers it and `save` takes the manual write back.
 *
 * The `plan-modes` routes are mounted for the host and for each workspace, from
 * `src/extensions/(backend)/api/plan-modes/`. The mount, never the body, picks
 * which config file a write lands in.
 */
export const routes = {
  current: {
    method: 'GET',
    path: '/current',
    response: undefined as unknown as ApiResponseOf<PlanDetailView>,
  },
  save: {
    method: 'PUT',
    path: '/content',
    response: undefined as unknown as ApiResponseOf<PlanSaveView>,
  },
  /** The current plan's decision records and the ones still in force. */
  decisions: {
    method: 'GET',
    path: '/decisions',
    response: undefined as unknown as ApiResponseOf<PlanDecisionsView>,
  },
  /** Body `{ topic, decision, rationale, alternatives?, supersedesId? }`; recorded with author 'person'. */
  correctDecision: {
    method: 'POST',
    path: '/decisions',
    response: undefined as unknown as ApiResponseOf<PlanDecision>,
  },
  modes: {
    method: 'GET',
    path: '/modes',
    response: undefined as unknown as ApiResponseOf<PlanModesView>,
  },
  /** Body `{ id, label, description?, brief, expectedHash }`. */
  saveMode: {
    method: 'PUT',
    path: '/modes',
    response: undefined as unknown as ApiResponseOf<PlanModesWrite>,
  },
  /** Body `{ id, expectedHash }`; the same path as `saveMode`. */
  removeMode: {
    method: 'DELETE',
    path: '/modes',
    response: undefined as unknown as ApiResponseOf<PlanModesWrite>,
  },
} as const satisfies ApiRoutes;
