import { describe, expect, it, vi } from 'vitest';

import { readDesktopPermissions } from '../../src/extensions/(frontend)/setting/_lib/desktopPermissions.native';
import type { DesktopPermissionStates } from '../../src/types/desktopPermissions';

const ENDPOINT = '/api/plugins/desktop-permissions';
const STATES: DesktopPermissionStates = {
  accessibility: 'granted',
  'screen-recording': 'not-determined',
  microphone: 'denied',
  automation: 'per-app',
  'input-monitoring': 'not-determined',
  'full-disk-access': 'denied',
};

describe('native desktop permissions transport', () => {
  it('reads the existing global mount through the supplied host transport', async () => {
    const request = vi.fn(async () => Response.json(STATES));
    expect(await readDesktopPermissions(request)).toEqual({ status: 'ready', states: STATES });
    expect(request).toHaveBeenCalledExactlyOnceWith(ENDPOINT, undefined);
  });

  it.each(['microphone', 'input-monitoring'] as const)(
    'posts %s and trusts the reply, never inventing a grant',
    async (permission) => {
      const stepUp = vi.fn(async () => Response.json(STATES));
      expect(await readDesktopPermissions(stepUp, permission)).toEqual({ status: 'ready', states: STATES });
      expect(stepUp).toHaveBeenCalledExactlyOnceWith(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permission }),
      });
    },
  );

  it('distinguishes missing Desktop, refused authorization and transport failures', async () => {
    expect(await readDesktopPermissions(async () => new Response(null, { status: 404 }))).toEqual({
      status: 'unavailable',
    });
    expect(
      await readDesktopPermissions(async () => Response.json({ error: 'Confirm with your passkey.' }, { status: 403 })),
    ).toEqual({ status: 'error', error: 'Confirm with your passkey.' });
    expect(
      await readDesktopPermissions(() => {
        throw new Error('Mac disconnected.');
      }),
    ).toEqual({ status: 'error', error: 'Mac disconnected.' });
  });

  it.each(
    [null, [], {}, { ...STATES, microphone: 'unknown' }, { ...STATES, error: 'Not authorized.' }].map((body) => ({
      body,
    })),
  )('rejects incomplete or invalid states: $body', async ({ body }) => {
    expect(await readDesktopPermissions(async () => Response.json(body))).toMatchObject({ status: 'error' });
  });

  it('handles a non-JSON tunnel response and a failed response containing otherwise valid states', async () => {
    expect(await readDesktopPermissions(async () => new Response('<html>Offline</html>'))).toMatchObject({
      status: 'error',
    });
    expect(await readDesktopPermissions(async () => Response.json(STATES, { status: 502 }))).toMatchObject({
      status: 'error',
    });
  });
});
