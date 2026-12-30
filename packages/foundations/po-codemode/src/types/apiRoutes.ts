import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import { SCRIPT_ID_PARAM, SCRIPT_REV_PARAM } from '../constants/backgroundScripts';
import type { BackgroundScriptDetail } from './backgroundScripts';

/**
 * Session-scoped HTTP routes for inspecting background Codemode scripts.
 * The build derives scope and base path from `src/extensions/workspaces/sessions/(backend)/api/codemode/`.
 */
export const routes = {
  scriptDetail: {
    method: 'GET',
    path: `/scripts/:${SCRIPT_ID_PARAM}`,
    query: [SCRIPT_REV_PARAM],
    response: undefined as unknown as ApiResponseOf<BackgroundScriptDetail>,
  },
} as const satisfies ApiRoutes;
