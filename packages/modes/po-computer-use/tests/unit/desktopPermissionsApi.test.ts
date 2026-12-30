import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { apiContracts } from '../../src/schemas/apiContracts';
import { desktopPermissionsResponse } from '../../src/services/desktopPermissionsApi';
import { routes } from '../../src/types/apiRoutes';
import type { DesktopPermissionStates } from '../../src/types/desktopPermissions';

const STATES: DesktopPermissionStates = {
  accessibility: 'granted',
  'screen-recording': 'denied',
  microphone: 'not-determined',
  automation: 'per-app',
  'input-monitoring': 'not-determined',
  'full-disk-access': 'denied',
};

const read = () => new Request('http://hub/');
const ask = (body: unknown) =>
  new Request('http://hub/', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

function access(options: { authorized?: (change: boolean) => boolean; fail?: boolean } = {}) {
  return {
    authorize: vi.fn((_headers: Headers, change: boolean) => options.authorized?.(change) ?? true),
    request: vi.fn(async (permission?: string) => {
      if (options.fail) throw new Error('Desktop is unavailable.');
      return permission === 'microphone' ? { ...STATES, microphone: 'granted' } : STATES;
    }),
  };
}

describe('desktop permissions API', () => {
  it('declares every implemented client route with its actual mount', () => {
    for (const [name, route] of Object.entries(routes)) {
      const permissions = name === 'desktopPermissions' || name === 'requestDesktopPermission';
      const path = route.path.replace(/:([A-Za-z0-9_]+)/gu, '{$1}');
      const basePath = permissions ? 'desktop-permissions' : 'computer-use';
      expect(
        apiContracts.http.find(
          (entry) => entry.method === route.method && entry.path === path && entry.basePath === basePath,
        ),
        `${route.method} ${basePath}${path}`,
      ).toMatchObject({
        scope: permissions ? 'host' : 'session',
      });
    }
  });

  it.each(['host', 'workspace', 'session'].flatMap((scope) => ['GET', 'POST'].map((method) => ({ scope, method }))))(
    'describes $scope $method permission responses, authorization and failures',
    async ({ scope, method }) => {
      const contract = apiContracts.http.find(
        (entry) => entry.basePath === 'desktop-permissions' && entry.method === method && entry.scope === scope,
      )!;
      expect(contract).toBeDefined();
      expect(contract.authentication).toBe('owner');
      expect(contract.description).toMatch(/Desktop|passkey/u);
      const request = method === 'GET' ? read() : ask({ permission: 'microphone' });
      const response = await desktopPermissionsResponse(access(), request.clone());
      expect(Value.Check(contract.responses['200'].schema as TSchema, await response.json())).toBe(true);
      expect(Value.Check(contract.responses['200'].schema as TSchema, { ...STATES, microphone: 'unknown' })).toBe(
        false,
      );
      for (const [desktop, status] of [
        [undefined, 404],
        [access({ authorized: () => false }), 403],
        [access({ fail: true }), 502],
      ] as const) {
        const rejected = await desktopPermissionsResponse(desktop, request.clone());
        expect(rejected.status).toBe(status);
        expect(Value.Check(contract.responses[String(status)].schema as TSchema, await rejected.json())).toBe(true);
      }
      if (method === 'POST') {
        expect(Value.Check(contract.body!.schema, { permission: 'microphone' })).toBe(true);
        expect(Value.Check(contract.body!.schema, { permission: 'input-monitoring' })).toBe(true);
        expect(Value.Check(contract.body!.schema, { permission: 'camera' })).toBe(false);
      }
    },
  );
  it('reads the states, and asks for one permission named in the body', async () => {
    const desktop = access();
    expect(await (await desktopPermissionsResponse(desktop, read())).json()).toEqual(STATES);
    const asked = await desktopPermissionsResponse(desktop, ask({ permission: 'microphone' }));
    expect(await asked.json()).toEqual({ ...STATES, microphone: 'granted' });
    expect(desktop.request).toHaveBeenLastCalledWith('microphone');
    expect(desktop.authorize).toHaveBeenLastCalledWith(expect.any(Headers), true);
  });

  it('answers 404 without Desktop, 403 for a refused caller, 400 for an unknown permission, 502 on failure', async () => {
    expect((await desktopPermissionsResponse(undefined, read())).status).toBe(404);
    const readOnly = access({ authorized: (change) => !change });
    expect((await desktopPermissionsResponse(readOnly, read())).status).toBe(200);
    expect((await desktopPermissionsResponse(readOnly, ask({ permission: 'microphone' }))).status).toBe(403);
    expect((await desktopPermissionsResponse(access(), ask({ permission: 'camera' }))).status).toBe(400);
    expect((await desktopPermissionsResponse(access({ fail: true }), read())).status).toBe(502);
    expect((await desktopPermissionsResponse(access(), new Request('http://hub/other'))).status).toBe(404);
  });
});
