import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { computerUse as api } from '../../generated/client';
import { computerUse as nativeApi } from '../../generated/client.native';
import { routes } from '../../src/types/apiRoutes';
import { COMPUTER_USE_ROUTES } from '../../src/types/computerUseApi';
import { DESKTOP_PERMISSIONS_PATH } from '../../src/types/desktopPermissions';

/**
 * Pins the URL the panel sends, as a literal string.
 *
 * It was captured from the hand-written `activationUrl` before that builder was
 * deleted, so it is the shape the cockpit has always sent rather than the shape
 * the current code happens to produce. A mistyped mount is not reported by the
 * route it misses: the service worker answers any unrecognised path out of the
 * signed bundle cache.
 *
 * One difference from the old builder is deliberate. `?session=` is gone; the
 * session is already a path segment, the broker never read the parameter, and
 * no contract declared it.
 */

const SESSION = 's1';

beforeAll(() => {
  bindSessionApiWorkspace(() => 'test-workspace');
});

const MOUNT = '/api/workspaces/test-workspace/sessions/s1';

describe('the URLs this package sends', () => {
  it('has no activation client method or route: activation is approval-only', () => {
    expect(api.session(SESSION)).not.toHaveProperty('activate');
    expect(api.session(SESSION)).not.toHaveProperty('activationState');
    expect(api.session(SESSION)).not.toHaveProperty('cancelActivation');
    expect(nativeApi.session(SESSION)).not.toHaveProperty('activate');
    expect(COMPUTER_USE_ROUTES).not.toHaveProperty('activate');
    expect(Object.values(routes).map((spec) => spec.path)).not.toContain('/activate');
  });

  it('declares every broker path from the table the dispatcher reads', () => {
    expect(Object.fromEntries(Object.entries(routes).map(([name, spec]) => [name, spec.path]))).toEqual({
      ...COMPUTER_USE_ROUTES,
      desktopPermissions: DESKTOP_PERMISSIONS_PATH,
      requestDesktopPermission: DESKTOP_PERMISSIONS_PATH,
    });
    expect(COMPUTER_USE_ROUTES.hubRequestStop).toBe('/hub/request-stop');
    expect(routes.hubRequestStop.method).toBe('POST');
  });

  it('keeps remaining client URLs root-relative under the session mount', () => {
    const url = api.session(SESSION).desktopPermissions.url();
    expect(url.startsWith(MOUNT)).toBe(true);
    expect(url.startsWith('//')).toBe(false);
  });

  it('sends native requests through the host-bound transport', async () => {
    const transport = vi.fn(async () => Response.json({}));
    bindNativeApiTransport(transport);
    try {
      await nativeApi.session(SESSION).desktopPermissions();
      expect(transport).toHaveBeenLastCalledWith(
        api.session(SESSION).desktopPermissions.url(),
        expect.objectContaining({ method: api.session(SESSION).desktopPermissions.spec.method }),
      );
    } finally {
      bindNativeApiTransport(undefined);
    }
  });
});
