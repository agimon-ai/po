import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';
import type { Static } from 'typebox';

import type { LiveActivationSchema } from '../schemas/apiContracts';
import {
  COMPUTER_USE_ROUTES,
  type ComputerUseActivationRequest,
  type ComputerUseChannelPayload,
  type ComputerUseControlRequest,
  type ComputerUseBrokerRequest,
  type ComputerUseSessionView,
} from './computerUseApi';
import { DESKTOP_PERMISSIONS_PATH, type DesktopPermissionStates } from './desktopPermissions';

/**
 * This package's routes, as data.
 *
 * No scope and no base path: the build reads both off
 * `src/extensions/workspaces/sessions/(backend)/api/computer-use/`, so the
 * mount is stated once, by the folder that creates it.
 *
 * The paths come from `COMPUTER_USE_ROUTES` rather than being written out
 * again. That table already addressed the broker from the hub channel and from
 * the broker's own dispatcher, and a second copy here is exactly the
 * disagreement this file exists to prevent. The dispatcher now reads this
 * table, so the page, the broker and the hub all resolve one set of strings.
 *
 * Recording reads can be reached from a browser with recording authorization. The `/agent/` and `/hub/` routes
 * each demand a host-issued bearer token and answer 404 without one; they are
 * declared here because they are this API's surface, not because a page calls
 * them.
 */
export const routes = {
  artifact: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.artifact,
    query: ['artifactId', 'offset'],
    raw: true,
  },
  agentState: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.agentState,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  /** Answers whatever the admitted Desktop provider returned, which is runtime-defined JSON. */
  agentObserve: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.agentObserve,
    response: undefined as unknown as ApiResponseOf<unknown>,
  },
  agentAction: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.agentAction,
    response: undefined as unknown as ApiResponseOf<unknown>,
  },
  agentStop: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.agentStop,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubLiveDetails: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubLiveDetails,
    response: undefined as unknown as ApiResponseOf<unknown>,
  },
  hubState: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.hubState,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView & Pick<ComputerUseChannelPayload, 'vision'>>,
  },
  /** Null until a reader has confirmed one; reading it moves the session to `activating`. */
  hubActivation: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.hubActivation,
    response: undefined as unknown as ApiResponseOf<
      ComputerUseActivationRequest | Static<typeof LiveActivationSchema> | null
    >,
  },
  hubAuthorization: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.hubAuthorization,
    response: undefined as unknown as ApiResponseOf<{
      readonly grantId: string;
      readonly expiresAt?: number;
    } | null>,
  },
  hubControlNext: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.hubControlNext,
    response: undefined as unknown as ApiResponseOf<ComputerUseControlRequest | null>,
  },
  hubControlComplete: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubControlComplete,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubSpeed: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubSpeed,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubResume: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubResume,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubNext: {
    method: 'GET',
    path: COMPUTER_USE_ROUTES.hubNext,
    response: undefined as unknown as ApiResponseOf<ComputerUseBrokerRequest | null>,
  },
  hubComplete: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubComplete,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubRequestLiveActivation: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubRequestLiveActivation,
    response: undefined as unknown as ApiResponseOf<{ readonly approvalId: string }>,
  },
  hubRequestStop: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubRequestStop,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  hubStop: {
    method: 'POST',
    path: COMPUTER_USE_ROUTES.hubStop,
    response: undefined as unknown as ApiResponseOf<ComputerUseSessionView>,
  },
  /** Desktop's macOS permission states, served by the hub's `desktop-permissions` mount. */
  desktopPermissions: {
    method: 'GET',
    path: DESKTOP_PERMISSIONS_PATH,
    response: undefined as unknown as ApiResponseOf<DesktopPermissionStates>,
  },
  /** Asks macOS for the body's permission on the Mac running Desktop; answers the states after. */
  requestDesktopPermission: {
    method: 'POST',
    path: DESKTOP_PERMISSIONS_PATH,
    response: undefined as unknown as ApiResponseOf<DesktopPermissionStates>,
  },
} as const satisfies ApiRoutes;
