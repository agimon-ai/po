import { describe, expect, it, vi } from 'vitest';

import { serveBrowseProfiles } from '../../../src/services/browseProfiles';

const profile = (name: string) => ({
  name,
  browserType: 'chromium' as const,
  userAgent: 'secret-ua',
  createdAt: '2026-10-01T12:00:00.000Z',
  updatedAt: '2026-10-02T12:00:00.000Z',
});

function store(overrides: { list?: () => Promise<unknown[]>; delete?: (name: string) => Promise<void> } = {}) {
  return {
    list: vi.fn(
      overrides.list ??
        (async () => [{ ...profile('work'), lastUsedAt: '2026-10-03T12:00:00.000Z' }, profile('default')]),
    ),
    delete: vi.fn(overrides.delete ?? (async (_name: string) => undefined)),
  } as unknown as Parameters<typeof serveBrowseProfiles>[0] & { delete: ReturnType<typeof vi.fn> };
}

const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
const remote = (stepUp: string) => ({
  'x-po-api-caller-locality': 'remote',
  'x-po-api-caller-device-id': 'phone',
  'x-po-api-caller-step-up': stepUp,
});
const at = (path: string, method = 'GET', headers: Record<string, string> = LOCAL) =>
  new Request(`http://po.local${path}`, { method, headers });

describe('serveBrowseProfiles', () => {
  it('keeps managed storage out of raw listing and deletion', async () => {
    const profiles = store({ list: async () => [profile('po-shared-search')] });
    expect(await (await serveBrowseProfiles(profiles, at('/profiles')))?.json()).toEqual({ profiles: [] });
    expect((await serveBrowseProfiles(profiles, at('/profiles/PO-shared-search', 'DELETE')))?.status).toBe(403);
    expect(profiles.delete).not.toHaveBeenCalled();
  });
  it('lists profiles by name with only the fields the page shows', async () => {
    const response = await serveBrowseProfiles(store(), at('/profiles'));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      profiles: [
        { name: 'default', createdAt: profile('').createdAt, updatedAt: profile('').updatedAt },
        {
          name: 'work',
          createdAt: profile('').createdAt,
          updatedAt: profile('').updatedAt,
          lastUsedAt: '2026-10-03T12:00:00.000Z',
        },
      ],
    });
  });

  it('deletes the decoded profile name', async () => {
    const profiles = store();
    const response = await serveBrowseProfiles(profiles, at('/profiles/my%20work', 'DELETE'));
    expect(response?.status).toBe(200);
    expect(profiles.delete).toHaveBeenCalledWith('my work');
  });

  it('refuses a profile a running browser holds', async () => {
    const profiles = store({
      delete: async () => {
        throw new Error('Cannot delete an active browser profile');
      },
    });
    const response = await serveBrowseProfiles(profiles, at('/profiles/work', 'DELETE'));
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'This profile is open in a browser. Close it, then delete it.' });
  });

  it('answers 404 for a missing profile and 400 for a malformed name', async () => {
    const missing = store({
      delete: async (name) => {
        throw new Error(`Profile "${name}" not found`);
      },
    });
    expect((await serveBrowseProfiles(missing, at('/profiles/gone', 'DELETE')))?.status).toBe(404);
    expect((await serveBrowseProfiles(store(), at('/profiles/%E0%A4%A', 'DELETE')))?.status).toBe(400);
  });

  it('leaves other paths and methods to the extension link or rejects them', async () => {
    expect(await serveBrowseProfiles(store(), at('/extension/ping'))).toBeUndefined();
    expect((await serveBrowseProfiles(store(), at('/profiles', 'DELETE')))?.status).toBe(405);
    expect((await serveBrowseProfiles(store(), at('/profiles/work')))?.status).toBe(405);
  });

  it('refuses a remote or unstamped delete without a verified passkey step-up', async () => {
    for (const headers of [remote('not-required'), remote('unavailable'), {}]) {
      const profiles = store();
      expect((await serveBrowseProfiles(profiles, at('/profiles/work', 'DELETE', headers)))?.status).toBe(403);
      expect(profiles.delete).not.toHaveBeenCalled();
    }
    const profiles = store();
    expect((await serveBrowseProfiles(profiles, at('/profiles/work', 'DELETE', remote('verified'))))?.status).toBe(200);
    expect(profiles.delete).toHaveBeenCalledWith('work');
  });
});

it('does not start a profile deletion after request cancellation', async () => {
  const profiles = store();
  const request = new Request(at('/profiles/work', 'DELETE'), { signal: AbortSignal.abort() });
  await serveBrowseProfiles(profiles, request);
  expect(profiles.delete).not.toHaveBeenCalled();
});
