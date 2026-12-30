import { formatMessage } from '@agimon-ai/po-core/locale';
import { createApiClient, sessionApiAddress } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import { personDraft, validateMyProfile } from '../../src/extensions/(frontend)/_components/myProfileTypes';
import { saveMyProfile } from '../../src/extensions/(frontend)/_lib/myProfileApi';
import { routes } from '../../src/types/apiRoutes';
import type { PersonProfile } from '../../src/types/personProfile';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
function jsonBody(body: RequestInit['body']): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'string') throw new Error('Expected a JSON string body');
  return JSON.parse(body) as Record<string, unknown>;
}

const profile: PersonProfile = {
  id: 'u-123456789abc',
  name: 'Maya',
  role: 'Designer',
  objective: 'Focus',
  aboutMe: 'Clear options',
  revision: 3,
};
const draft = { ...personDraft(profile), occupation: 'Researcher' };
const avatar = 'data:image/png;base64,iVBORw0KGgo=';
function client(respond: (path: string, body: Record<string, unknown>) => Response | Promise<Response>) {
  const transport = vi.fn(async (input: string, init?: RequestInit) => respond(input, jsonBody(init?.body)));
  return {
    transport,
    api: createApiClient(routes, {
      scopes: ['host'],
      basePath: 'profile',
      transport,
      sessionAddress: sessionApiAddress,
    }).host,
  };
}

describe('My profile host writes', () => {
  it('uses the self-only host route and maps occupation to role, then advances the avatar revision', async () => {
    const text = { ...profile, role: 'Researcher', revision: 4 };
    const { api, transport } = client((path, body) =>
      Response.json(path.endsWith('/avatar') ? { ...text, avatar: body.avatar, revision: 5 } : text),
    );
    const result = await saveMyProfile(english, api, profile, draft, avatar);
    expect(result).toEqual({ kind: 'saved', profile: { ...text, avatar, revision: 5 } });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      '/api/plugins/profile/me',
      '/api/plugins/profile/me/avatar',
    ]);
    expect(jsonBody(transport.mock.calls[0][1]?.body)).toEqual({
      name: 'Maya',
      role: 'Researcher',
      objective: 'Focus',
      aboutMe: 'Clear options',
      expectedRevision: 3,
      expectedProfileId: profile.id,
    });
    expect(jsonBody(transport.mock.calls[1][1]?.body)).toEqual({
      avatar,
      expectedRevision: 4,
      expectedProfileId: profile.id,
    });
  });
  it('does not write unchanged fields, and allows clearing an avatar', async () => {
    const { api, transport } = client(() => Response.json({ ...profile, revision: 4 }));
    expect(await saveMyProfile(english, api, profile, personDraft(profile), null)).toEqual({ kind: 'saved', profile });
    expect(transport).not.toHaveBeenCalled();
    await saveMyProfile(english, api, { ...profile, avatar }, personDraft(profile), null);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(jsonBody(transport.mock.calls[0][1]?.body)).toEqual({
      avatar: null,
      expectedRevision: 3,
      expectedProfileId: profile.id,
    });
  });
  it('stops on a text conflict, preserving the draft without attempting an avatar write', async () => {
    const { api, transport } = client(() => Response.json({ error: 'Changed' }, { status: 409 }));
    const before = { ...draft };
    const result = await saveMyProfile(english, api, profile, draft, avatar);
    expect(result.kind).toBe('conflict');
    expect(result).not.toHaveProperty('committed');
    expect(draft).toEqual(before);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([409, 422, 503])(
    'reports text saved but avatar incomplete on %s, retaining the last committed revision',
    async (status) => {
      const text = { ...profile, role: 'Researcher', revision: 4 };
      const { api, transport } = client((path) =>
        path.endsWith('/avatar') ? Response.json({ error: 'Avatar failed' }, { status }) : Response.json(text),
      );
      const result = await saveMyProfile(english, api, profile, draft, avatar);
      expect(result).toMatchObject({ kind: status === 409 ? 'conflict' : 'failed', committed: text });
      if (result.kind === 'saved') throw new Error('Expected incomplete save');
      expect(result.message).toContain('Your text was saved.');
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );
  it('retries only the unsaved image after a partial save', async () => {
    const text = { ...profile, role: 'Researcher', revision: 4 };
    const { api, transport } = client(() => Response.json({ ...text, avatar, revision: 5 }));
    await saveMyProfile(english, api, text, draft, avatar);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toBe('/api/plugins/profile/me/avatar');
    expect(jsonBody(transport.mock.calls[0][1]?.body).expectedRevision).toBe(4);
  });
  it('does not claim success after an unknown transport failure', async () => {
    const { api } = client(() => {
      throw new Error('offline');
    });
    const result = await saveMyProfile(english, api, profile, draft, avatar);
    expect(result.kind).toBe('failed');
    if (result.kind === 'saved') throw new Error('Expected failed save');
    expect(result.message).toContain('Could not confirm');
  });
  it('validates names and all field limits before writing', async () => {
    const { api, transport } = client(() => Response.json(profile));
    expect(validateMyProfile({ ...draft, name: '  ' }, english)).toContain('name');
    for (const [key, limit] of [
      ['name', 80],
      ['occupation', 120],
      ['objective', 240],
      ['aboutMe', 400],
    ] as const) {
      expect(validateMyProfile({ ...draft, [key]: 'x'.repeat(limit) }, english)).toBeUndefined();
      expect(validateMyProfile({ ...draft, [key]: 'x'.repeat(limit + 1) }, english)).toContain(`at most ${limit}`);
    }
    expect((await saveMyProfile(english, api, profile, { ...draft, name: '' }, avatar)).kind).toBe('failed');
    expect(transport).not.toHaveBeenCalled();
  });
  it('saves only the avatar of a Global profile, even when its synced name is empty', async () => {
    const synced: PersonProfile = { ...profile, name: '', source: 'global' };
    const { api, transport } = client(() => Response.json({ ...synced, avatar, revision: 4 }));
    const result = await saveMyProfile(english, api, synced, personDraft(synced), avatar);
    expect(result.kind).toBe('saved');
    expect(transport.mock.calls.map(([url]) => url)).toEqual(['/api/plugins/profile/me/avatar']);
  });
  it('reads self through the same sealed host transport without caller-supplied identity', async () => {
    const { api, transport } = client(() => Response.json(profile));
    const result = await api.me();
    expect(result.ok && result.data).toEqual(profile);
    expect(transport.mock.calls[0][0]).toBe('/api/plugins/profile/me');
    expect(transport.mock.calls[0][1]?.method).toBe('GET');
    expect(transport.mock.calls[0][1]?.body).toBeUndefined();
  });
});

it('uses the account document hash for text and advances it before saving the separate avatar', async () => {
  const baseline: PersonProfile = { ...profile, source: 'account', hash: 'first-hash', personMissing: false };
  const text = { ...baseline, role: 'Researcher', hash: 'second-hash' };
  const { api, transport } = client((path) => Response.json(path.endsWith('/avatar') ? { ...text, avatar } : text));
  expect(await saveMyProfile(english, api, baseline, draft, avatar)).toEqual({
    kind: 'saved',
    profile: { ...text, avatar },
  });
  expect(jsonBody(transport.mock.calls[0][1]?.body)).toMatchObject({ expectedHash: 'first-hash' });
  expect(jsonBody(transport.mock.calls[1][1]?.body)).toMatchObject({ expectedHash: 'second-hash' });
});

it('saves an account avatar without creating an absent person block or inventing a required name', async () => {
  const baseline: PersonProfile = {
    ...profile,
    name: '',
    role: '',
    objective: '',
    aboutMe: '',
    source: 'account',
    hash: 'empty-hash',
    personMissing: true,
  };
  const { api, transport } = client(() => Response.json({ ...baseline, avatar }));
  expect(await saveMyProfile(english, api, baseline, personDraft(baseline), avatar)).toEqual({
    kind: 'saved',
    profile: { ...baseline, avatar },
  });
  expect(transport).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0][0]).toBe('/api/plugins/profile/me/avatar');
  expect(jsonBody(transport.mock.calls[0][1]?.body)).toMatchObject({ expectedHash: baseline.hash });
});
