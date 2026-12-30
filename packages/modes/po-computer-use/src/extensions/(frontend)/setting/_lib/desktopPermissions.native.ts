import { t } from '@agimon-ai/po-core/native';
import { createApiClient, sessionApiAddress, type SettingsPanelProps } from '@agimon-ai/po-core/native';

import { routes } from '../../../../types/apiRoutes';
import {
  DESKTOP_PERMISSIONS,
  type DesktopPermission,
  type DesktopPermissionStates,
} from '../../../../types/desktopPermissions';

export type DesktopPermissionsViewState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'error'; error: string }
  | {
      status: 'ready';
      states: DesktopPermissionStates;
      asking?: DesktopPermission;
    };

/** Reads the Mac, never the phone. A request uses the host's step-up transport. */
export async function readDesktopPermissions(
  request: SettingsPanelProps['request'],
  permission?: DesktopPermission,
): Promise<DesktopPermissionsViewState> {
  try {
    const api = createApiClient(routes, {
      scopes: ['host'] as const,
      basePath: 'desktop-permissions',
      transport: request,
      sessionAddress: sessionApiAddress,
    });
    const route = permission === undefined ? api.host.desktopPermissions : api.host.requestDesktopPermission;
    const response = await request(
      route.url(),
      permission === undefined
        ? undefined
        : {
            method: route.spec.method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ permission }),
          },
    );
    if (response.status === 404) return { status: 'unavailable' };
    const body: unknown = await response.json().catch(() => undefined);
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      if (
        response.ok &&
        !('error' in record) &&
        DESKTOP_PERMISSIONS.every((key) =>
          ['granted', 'denied', 'not-determined', 'per-app'].includes(record[key] as string),
        )
      ) {
        return { status: 'ready', states: record as DesktopPermissionStates };
      }
      if (typeof record.error === 'string') return { status: 'error', error: record.error };
    }
    return {
      status: 'error',
      get error() {
        return t(
          'computerUse.ui.poDesktopDidNotReturnPermissionStates',
          'Po Desktop did not return permission states. Try again.',
        );
      },
    };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
