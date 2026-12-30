import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { Context, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

const links: { revokeAll: ReturnType<typeof vi.fn> }[] = [];
vi.mock('@agimon-ai/po-browse-tool', () => ({
  createExtensionLink: vi.fn(() => {
    const link = {
      publicRoutes: { paths: ['/extension', '/ws/extension'], authenticate: vi.fn(() => true) },
      handler: { fetch: vi.fn(), upgrade: vi.fn() },
      revokeAll: vi.fn(),
    };
    links.push(link);
    return link;
  }),
}));

const surface = (await import('../../../src/extensions/(backend)/api/browse/route.server')).default;
const root = (await import('../../../src/extensions/(backend)/root.server')).default;

/** Builds the route against a host root value at `scope`, as the mount would. */
const route = (scope: string, runtime: object = {}): PoApi =>
  Effect.runSync(
    buildContribution(
      surface,
      Context.make(root.tag, { browse: { runtime }, scope } as never) as Context.Context<never>,
    ),
  );

function profileRoute() {
  const browserService = {
    getBrowserByProfile: vi.fn(),
    withProfileLock: vi.fn((_name: string, operation: () => Promise<unknown>) => operation()),
  };
  const profileService = { list: vi.fn().mockResolvedValue([]), delete: vi.fn().mockResolvedValue(undefined) };
  const handler = route('host', { browserService, profileService }).start({} as never);
  return { browserService, profileService, handler };
}

function deleteRequest(name: string, locality: 'local' | 'remote' = 'local', stepUp = 'not-required') {
  return new Request(`http://po.local/profiles/${name}`, {
    method: 'DELETE',
    headers: {
      'x-po-api-caller-locality': locality,
      'x-po-api-caller-step-up': stepUp,
      ...(locality === 'remote' ? { 'x-po-api-caller-device-id': 'phone' } : {}),
    },
  });
}

describe('browse api route', () => {
  it('declares public extension routes only on the host mount', () => {
    expect(route('host').publicRoutes?.paths).toEqual(['/extension', '/ws/extension']);
    expect(route('session').publicRoutes).toBeUndefined();
  });

  it('wires one link per start and revokes it on close', () => {
    links.length = 0;
    const api = route('host');
    expect(api.publicRoutes!.authenticate(new Request('http://po.local/extension/status'))).toBe(true);
    const handler = api.start({} as never);
    expect(links).toHaveLength(1);
    handler.close?.();
    expect(links[0]!.revokeAll).toHaveBeenCalledOnce();
    api.start({} as never);
    expect(links).toHaveLength(2);
  });

  it('refuses to delete a profile with an open browser', async () => {
    const { browserService, profileService, handler } = profileRoute();
    browserService.getBrowserByProfile.mockReturnValue({ id: 'open-browser' });

    const response = await handler.fetch(deleteRequest('my%20work'));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This profile is open in a browser. Close it, then delete it.' });
    expect(browserService.getBrowserByProfile).toHaveBeenCalledExactlyOnceWith('my work');
    expect(profileService.delete).not.toHaveBeenCalled();
  });

  it('requires a remote passkey before checking or deleting the profile', async () => {
    const { browserService, profileService, handler } = profileRoute();

    const response = await handler.fetch(deleteRequest('work', 'remote', 'unavailable'));

    expect(response.status).toBe(403);
    expect(browserService.getBrowserByProfile).not.toHaveBeenCalled();
    expect(profileService.list).not.toHaveBeenCalled();
    expect(profileService.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['local', 'not-required'],
    ['remote', 'verified'],
  ] as const)('deletes an inactive profile for a %s caller with step-up %s', async (locality, stepUp) => {
    const { browserService, profileService, handler } = profileRoute();

    const response = await handler.fetch(deleteRequest('work', locality, stepUp));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(browserService.getBrowserByProfile).toHaveBeenCalledExactlyOnceWith('work');
    expect(profileService.delete).toHaveBeenCalledExactlyOnceWith('work');
  });

  it.each([
    [400, 'Invalid browser profile name', 'That is not a browser profile name.'],
    [404, 'Profile "work" not found', 'This profile no longer exists.'],
    [500, '/private/profile: could not remove directory', 'Po could not delete this profile.'],
  ])('returns %i and a safe reply for a deletion failure', async (status, message, error) => {
    const { profileService, handler } = profileRoute();
    profileService.delete.mockRejectedValue(new Error(message));

    const response = await handler.fetch(deleteRequest('work'));

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it('serializes profile deletion behind an in-flight profile lock holder', async () => {
    const { browserService, profileService, handler } = profileRoute();
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    browserService.withProfileLock.mockImplementation(async (_name, operation) => {
      await launchGate;
      return operation();
    });

    const deletePromise = handler.fetch(deleteRequest('work'));
    expect(browserService.withProfileLock).toHaveBeenCalledWith('work', expect.any(Function));
    expect(browserService.getBrowserByProfile).not.toHaveBeenCalled();
    expect(profileService.delete).not.toHaveBeenCalled();

    browserService.getBrowserByProfile.mockReturnValue({ id: 'browser-work' });
    releaseLaunch();
    const response = await deletePromise;

    expect(response.status).toBe(409);
    expect(profileService.delete).not.toHaveBeenCalled();
  });
});
