import * as nativeHost from '@agimon-ai/po-core/native';
import { t, type ApiResult, type ApiTransport } from '@agimon-ai/po-core/native';

import { routes } from '../../../../types/apiRoutes';
import type { CalendarTargetsView } from '../../../../types/calendarApi';

/** Metadata is owned by the context session, not the hub that supplied this plugin's code. */
export async function nativeCalendarTargets(
  sessionId: string,
  workspace = false,
): Promise<ApiResult<CalendarTargetsView>> {
  const read = (
    nativeHost as typeof nativeHost & {
      calendarTargetsForSession?: (
        id: string,
      ) => { status: 'ok'; targets: CalendarTargetsView } | { status: 'unavailable'; message: string };
    }
  ).calendarTargetsForSession;
  const result = read?.(sessionId);
  if (!result || result.status !== 'ok')
    return {
      ok: false,
      status: 503,
      error: result?.message ?? t('calendar.native.workspaceUnavailable', 'This workspace is unavailable.'),
      data: undefined,
    };
  const targets = result.targets;
  const owner = targets.owner;
  return {
    ok: true,
    status: 200,
    response: new Response(),
    data: {
      ...targets,
      owner: workspace && owner.level !== 'global' ? { level: 'workspace', workspaceId: owner.workspaceId } : owner,
    },
  };
}

/** Only the native shell provides this factory. It seals at call time, never through page props. */
export function calendarTransportForHost(hostId: string) {
  const factory = (nativeHost as typeof nativeHost & { transportForHost?: (hostId: string) => ApiTransport })
    .transportForHost;
  if (!factory)
    throw new Error(t('calendar.native.unsupportedHost', 'This native host does not support connected calendars yet.'));
  return factory(hostId);
}

export function calendarClientForHost(hostId: string) {
  return nativeHost.createApiClient(routes, {
    scopes: ['host', 'workspace', 'session'],
    basePath: 'calendar',
    transport: calendarTransportForHost(hostId),
    sessionAddress: nativeHost.sessionApiAddress,
  });
}
