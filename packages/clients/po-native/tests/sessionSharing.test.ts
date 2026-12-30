import { beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  effects: [] as Array<() => void | (() => void)>,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  request: vi.fn(),
  host: vi.fn(),
  roster: vi.fn(),
  cookie: vi.fn(),
  identityCookie: vi.fn(),
  teamClient: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = fake.cursor++;
    if (!(index in fake.values)) fake.values[index] = initial;
    return [
      fake.values[index],
      (next: unknown) => {
        fake.values[index] = typeof next === 'function' ? next(fake.values[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = fake.refCursor++;
    return fake.refs[index] ?? (fake.refs[index] = { current: initial });
  },
  useEffect: (run: () => void | (() => void)) => {
    fake.effects.push(run);
  },
}));
vi.mock('@agimon-ai/po-identity/team', () => ({
  createTeamClient: () => ({
    read: async () => {
      throw new Error('No active organization');
    },
  }),
  teamRequestOver: (...args: unknown[]) => {
    fake.teamClient(...args);
    return fake.roster;
  },
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('../src/services/accountClient', () => ({
  hostedAccount: { cookie: fake.cookie },
  identityCookie: fake.identityCookie,
}));
vi.mock('../src/services/apiTransport', () => ({ apiTransportForHost: fake.host }));
vi.mock('../src/services/deviceTrust', () => ({ requestWithStepUp: vi.fn() }));
vi.mock('../src/screens/SessionSharingView', () => ({ SessionSharingView: 'sharing' }));

import {
  SessionSharingRoute,
  sharingBody,
  sharingGrants,
  sharingRoster,
  type SharingAccess,
} from '../src/app/SessionSharingRoute';

const access: SharingAccess = {
  visibility: 'private',
  interact: ['jules'],
  view: ['ari'],
  level: 'own',
  owner: { issuer: 'https://identity.example', subject: 'owner', org: 'studio' },
};
const team = {
  id: 'studio',
  name: 'Studio Team',
  members: [
    { id: 'membership-owner', userId: 'owner', user: { name: 'Maya', email: 'maya@example.com' } },
    { id: 'membership-ari', userId: 'ari', user: { name: 'Ari', email: 'ari@example.com' } },
    { id: 'membership-jules', userId: 'jules', user: { name: 'Jules', email: 'jules@example.com' } },
  ],
};
const target = {
  hostId: 'mac-b',
  workspaceId: 'mac-b/work',
  sessionId: 'mac-b/same',
  name: 'Website refresh',
  hostName: 'Studio Mac',
};
const close = vi.fn();
function render() {
  fake.cursor = 0;
  fake.refCursor = 0;
  return SessionSharingRoute({ target, onClose: close }).props;
}
const flush = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};
async function load() {
  render();
  const cleanup = fake.effects[0]!();
  await flush();
  return cleanup;
}
beforeEach(() => {
  vi.clearAllMocks();
  fake.values = [];
  fake.refs = [];
  fake.effects = [];
  fake.host.mockReturnValue(fake.request);
  fake.request.mockImplementation(async () => Response.json(access));
  fake.cookie.mockResolvedValue('existing-cookie');
  fake.roster.mockResolvedValue(team);
});

it('uses live user subjects, never membership IDs, and checks the exact owner issuer and org', () => {
  expect(sharingRoster(access, access.owner!.issuer, team).people[1]!.id).toBe('ari');
  expect(() => sharingRoster(access, 'https://another.example', team)).toThrow('owns this session');
  expect(() => sharingRoster(access, access.owner!.issuer, { ...team, id: 'other' })).toThrow('owns this session');
});
it('refuses malformed people, duplicate subjects and a roster missing the session owner', () => {
  const read = (members: unknown[]) => sharingRoster(access, access.owner!.issuer, { ...team, members });
  expect(() => read([{ userId: 'owner', user: {} }])).toThrow('invalid');
  expect(() => read([team.members[1]])).toThrow('owner');
  expect(() => read([team.members[0], team.members[0]])).toThrow('invalid');
});
it('reads legacy absent view as empty; revocation removes only the named grant, not Team baseline', () => {
  expect(sharingGrants({ ...access, view: undefined })).toEqual({ jules: 'interact' });
  expect(sharingBody('team', { ari: 'none', jules: 'interact', mina: 'view' })).toEqual({
    visibility: 'team',
    view: ['mina'],
    interact: ['jules'],
  });
  expect(sharingBody('private', { ari: 'none' })).toEqual({ visibility: 'private', view: [], interact: [] });
});
it('loads the selected host via sealed transport, then the exact issuer team with existing cookie', async () => {
  expect(render().state).toBe('loading');
  await load();
  const view = render();
  expect(fake.host).toHaveBeenCalledWith('mac-b');
  expect(fake.request.mock.calls[0]![0]).toBe('/api/workspaces/mac-b%2Fwork/sessions/mac-b%2Fsame/access');
  expect(fake.cookie).toHaveBeenCalledWith(access.owner!.issuer);
  expect(fake.roster).toHaveBeenCalledWith({
    method: 'GET',
    path: '/api/auth/organization/get-full-organization?organizationId=studio',
  });
  expect(fake.teamClient).toHaveBeenCalledWith(expect.anything(), access.owner!.issuer, {
    cookie: 'existing-cookie',
    origin: 'po://',
  });
  expect(view.canSave).toBe(true);
  expect(view.owner.name).toBe('Maya');
  expect(view.teammates.map((person: { id: string }) => person.id)).toEqual(['ari', 'jules']);
});
it('falls back to identity sign-in and reads the exact encoded owner team without selecting an active one', async () => {
  const org = 'studio/a?x=y';
  fake.cookie.mockResolvedValue(undefined);
  fake.identityCookie.mockResolvedValue('identity-cookie');
  fake.request.mockResolvedValue(Response.json({ ...access, owner: { ...access.owner, org } }));
  fake.roster.mockResolvedValue({ ...team, id: org });
  await load();
  expect(render().canSave).toBe(true);
  expect(fake.identityCookie).toHaveBeenCalledWith(access.owner!.issuer);
  expect(fake.teamClient).toHaveBeenCalledWith(expect.anything(), access.owner!.issuer, {
    cookie: 'identity-cookie',
    origin: 'po://',
  });
  expect(fake.roster).toHaveBeenCalledOnce();
  expect(fake.roster).toHaveBeenCalledWith({
    method: 'GET',
    path: '/api/auth/organization/get-full-organization?organizationId=studio%2Fa%3Fx%3Dy',
  });
});
it('retains edits on failed save, blocks duplicate saves and sends named subject arrays on retry', async () => {
  await load();
  render().onGrant('ari', 'none');
  render().onVisibility('team');
  let reject!: (cause: Error) => void;
  fake.request.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  render().onSave();
  render().onSave();
  expect(render().state).toBe('saving');
  expect(fake.request).toHaveBeenCalledTimes(2);
  reject(new Error('Host unavailable'));
  await flush();
  expect(render().error).toContain('Your edits are still here');
  expect(render().grants.ari).toBe('none');
  expect(render().visibility).toBe('team');
  render().onSave();
  await flush();
  expect(JSON.parse(fake.request.mock.calls.at(-1)![1].body)).toEqual({
    visibility: 'team',
    view: [],
    interact: ['jules'],
  });
  expect(close).toHaveBeenCalledOnce();
});
it.each(['view', 'interact'] as const)('does not let a %s recipient save', async (level) => {
  fake.request.mockResolvedValue(Response.json({ ...access, level }));
  await load();
  expect(render().state).toBe('viewer');
  render().onSave();
  expect(fake.request).toHaveBeenCalledTimes(1);
});
it('all inherited children are read-only, even for the owner', async () => {
  fake.request.mockResolvedValue(
    Response.json({ ...access, inheritedFrom: { sessionId: 'parent', workspaceId: 'work', name: 'Parent' } }),
  );
  await load();
  expect(render().state).toBe('inherited');
  expect(render().inheritedName).toBe('Parent');
  render().onSave();
  expect(fake.request).toHaveBeenCalledTimes(1);
});
it('fails closed for a mismatched roster and offers retry without using membership IDs', async () => {
  fake.roster.mockResolvedValueOnce({ ...team, id: 'wrong' });
  await load();
  expect(render().canSave).toBe(false);
  expect(render().error).toContain('owns this session');
  expect(render().onRetry).toBeTypeOf('function');
  render().onSave();
  expect(fake.request).toHaveBeenCalledTimes(1);
});
it('supports empty team state without fabricated people', async () => {
  fake.request.mockResolvedValue(Response.json({ ...access, view: [], interact: [] }));
  fake.roster.mockResolvedValue({ ...team, members: [team.members[0]] });
  await load();
  expect(render().teammates).toEqual([]);
  expect(render().canSave).toBe(true);
});
it('aborts unmounted reads and ignores their late responses', async () => {
  let resolve!: (response: Response) => void;
  fake.request.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render();
  const cleanup = fake.effects[0]!();
  if (typeof cleanup === 'function') cleanup();
  expect(fake.request.mock.calls[0]![1].signal.aborted).toBe(true);
  resolve(Response.json(access));
  await flush();
  expect(fake.roster).not.toHaveBeenCalled();
  expect(render().state).toBe('loading');
});
it('ignores a late roster response after the selected host editor unmounts', async () => {
  let resolve!: (value: typeof team) => void;
  fake.roster.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const cleanup = await load();
  expect(render().state).toBe('loading');
  if (typeof cleanup === 'function') cleanup();
  resolve(team);
  await flush();
  expect(render().canSave).toBe(false);
  expect(render().state).toBe('loading');
});

it('retries a failed GET and replaces the unknown default only with confirmed access', async () => {
  fake.request.mockResolvedValueOnce(Response.json({ error: 'Disconnected' }, { status: 503 }));
  const cleanup = await load();
  expect(render().canSave).toBe(false);
  render().onRetry();
  if (typeof cleanup === 'function') cleanup();
  render();
  fake.effects.at(-1)!();
  await flush();
  expect(render().canSave).toBe(true);
  expect(render().grants).toEqual({ ari: 'view', jules: 'interact' });
  expect(render().error).toBe('');
});

it('cancellation fences late saves and never dismisses a new target', async () => {
  await load();
  let resolve!: (response: Response) => void;
  fake.request.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render().onSave();
  render().onClose();
  expect(close).toHaveBeenCalledOnce();
  resolve(Response.json(access));
  await flush();
  expect(close).toHaveBeenCalledOnce();
});
it('shows read errors and offers retry, never a writable default share', async () => {
  fake.request.mockResolvedValueOnce(Response.json({ error: 'Session not found' }, { status: 404 }));
  await load();
  expect(render().error).toBe('Session not found');
  expect(render().canSave).toBe(false);
  expect(render().onRetry).toBeTypeOf('function');
});
