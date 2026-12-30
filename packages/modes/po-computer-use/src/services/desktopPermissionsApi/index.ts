import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';

import { routes } from '../../types/apiRoutes';
import { isDesktopPermission } from '../../types/desktopPermissions';

/**
 * Desktop's macOS permissions for the settings page.
 *
 * Hub-scoped because the permissions belong to the Mac, not a session. The server's
 * Desktop link reads and requests them; without Desktop the mount answers 404, so
 * the page can say so instead of guessing.
 */
export async function desktopPermissionsResponse(
  access: PoApiContext['desktopPermissions'],
  request: Request,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const change = request.method === routes.requestDesktopPermission.method;
  if (path !== routes.desktopPermissions.path || (!change && request.method !== routes.desktopPermissions.method))
    return Response.json({ error: 'Not found.' }, { status: 404 });
  if (access === undefined) return Response.json({ error: 'Po Desktop is not running this server.' }, { status: 404 });
  if (!access.authorize(request.headers, change))
    return Response.json({ error: 'Open Po Desktop on that Mac, or confirm with your passkey.' }, { status: 403 });
  let permission: string | undefined;
  if (change) {
    const body = (await request.json().catch(() => undefined)) as { permission?: unknown } | undefined;
    if (!isDesktopPermission(body?.permission))
      return Response.json({ error: 'Name one permission to ask for.' }, { status: 400 });
    permission = body.permission;
  }
  try {
    return Response.json(await access.request(permission));
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}

export const desktopPermissionsApi: PoApi = {
  basePath: 'desktop-permissions',
  start: (context) => ({
    fetch: (request) => desktopPermissionsResponse(context.desktopPermissions, request),
    close: () => undefined,
  }),
};
