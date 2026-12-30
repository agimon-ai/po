import { beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => vi.fn());
vi.mock('../src/services/apiTransport', () => ({ hostApiTransport: transport }));
vi.mock('@agimon-ai/po-core/web', async () => ({
  ...(await import('../../../core/po-core/src/web/services/apiPaths')),
  ...(await import('../../../core/po-core/src/web/services/apiRoutes')),
}));

import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';

import { loadSessionProfiles, profileChoices, selectSessionProfile } from '../src/services/sessionProfiles';

const catalog = {
  profiles: [{ name: 'unsendbox-person', sourceId: 'unsendbox', identity: { name: 'A Person', role: 'Reviewer' } }],
  readiness: 'ready' as const,
};
const signal = () => new AbortController().signal;

beforeEach(() => {
  transport.mockReset();
  bindSessionApiWorkspace((id) => (id === 's1' ? 'host:workspace' : undefined));
});

describe('session Profile API', () => {
  it('loads the session-owned catalog without a dialog, retaining partial readiness', async () => {
    transport.mockResolvedValue(Response.json({ ...catalog, readiness: 'unavailable', secret: 'never shown' }));
    const owner = signal();
    expect(await loadSessionProfiles('s1', owner)).toEqual({
      kind: 'ok',
      catalog: { ...catalog, readiness: 'unavailable' },
    });
    expect(transport).toHaveBeenCalledWith('/api/workspaces/host%3Aworkspace/sessions/s1/plugins/profile/profiles', {
      signal: owner,
      cache: 'no-store',
    });
  });

  it.each(['unsendbox-person', null])(
    'applies %s exactly once and validates the returned current profile',
    async (profile) => {
      transport.mockResolvedValue(Response.json({ profile }));
      const owner = signal();
      expect(await selectSessionProfile('s1', profile, owner)).toEqual({ kind: 'ok', profile });
      expect(transport).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledWith('/api/workspaces/host%3Aworkspace/sessions/s1/plugins/profile/current', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile }),
        signal: owner,
      });
    },
  );

  it.each(['Session selection is not ready.', 'Session selection changed before dispatch.'])(
    'recovers only for dispatch-gate 503: %s',
    async (error) => {
      transport.mockImplementation(async () => Response.json({ error }, { status: 503 }));
      expect(await loadSessionProfiles('s1', signal())).toEqual({ kind: 'recover' });
      expect(await selectSessionProfile('s1', null, signal())).toEqual({ kind: 'recover' });
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [400, 'Invalid profile selection'],
    [404, 'Unknown profile'],
    [503, 'Profiles are not ready. Try again.'],
    [503, 'Profile integration is unavailable. Restore its credential or choose another profile.'],
  ])('shows the known sanitized %s error without recovering or retrying', async (status, error) => {
    transport.mockResolvedValue(Response.json({ error }, { status }));
    expect(await selectSessionProfile('s1', 'person', signal())).toEqual({ kind: 'error', message: error });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([400, 404, 500, 503])('does not expose arbitrary error bodies on %s', async (status) => {
    transport.mockResolvedValue(Response.json({ error: 'credential=secret' }, { status }));
    expect(await loadSessionProfiles('s1', signal())).toEqual({
      kind: 'error',
      message: 'Could not reach the session. Try again.',
    });
  });

  it.each([{}, { profiles: [], readiness: 'loading' }, null])('rejects a malformed catalog %s', async (body) => {
    transport.mockResolvedValue(Response.json(body));
    expect((await loadSessionProfiles('s1', signal())).kind).toBe('error');
  });

  it.each([{}, { profile: '' }, { profile: 4 }, null])('rejects a malformed selection %s', async (body) => {
    transport.mockResolvedValue(Response.json(body));
    expect((await selectSessionProfile('s1', null, signal())).kind).toBe('error');
    expect(transport).toHaveBeenCalledOnce();
  });

  it('does not send a request for an unknown session', async () => {
    expect((await loadSessionProfiles('missing', signal())).kind).toBe('error');
    expect(transport).not.toHaveBeenCalled();
  });

  it('returns network failures without automatically replaying a write', async () => {
    transport.mockRejectedValue(new Error('network down'));
    expect((await selectSessionProfile('s1', null, signal())).kind).toBe('error');
    expect(transport).toHaveBeenCalledOnce();
  });

  it('does not send an already-aborted request and discards a late response', async () => {
    const controller = new AbortController();
    controller.abort(new Error('left page'));
    await expect(loadSessionProfiles('s1', controller.signal)).rejects.toThrow('left page');
    expect(transport).not.toHaveBeenCalled();
    const late = new AbortController();
    transport.mockImplementation(async () => {
      late.abort(new Error('switched session'));
      return Response.json(catalog);
    });
    await expect(loadSessionProfiles('s1', late.signal)).rejects.toThrow('switched session');
  });
});

it('uses profile names for values and checkmarks even when the identity name differs', () => {
  expect(profileChoices(catalog, 'unsendbox-person')).toEqual([
    { key: '', label: 'None', on: false },
    { key: 'unsendbox-person', label: 'A Person', hint: 'Reviewer', on: true },
  ]);
  expect(profileChoices(catalog, null).map(({ on }) => on)).toEqual([true, false]);
  expect(profileChoices(catalog, '').map(({ on }) => on)).toEqual([true, false]);
  expect(profileChoices(catalog, undefined).every(({ on }) => !on)).toBe(true);
});
