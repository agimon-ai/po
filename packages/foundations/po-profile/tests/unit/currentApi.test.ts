import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import {
  PoHeadlessPromptAdmissionError,
  type PoHeadlessHostService,
  type PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Check } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_SOURCES_SERVICE } from '../../src/constants/profileSources';
import route from '../../src/extensions/workspaces/sessions/(backend)/api/profile/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import { PERSON_PROFILE_SERVICE } from '../../src/services/personProfile';
import type { PersonProfileService } from '../../src/services/personProfile/type';
import { createProfileSources } from '../../src/services/profileSources';
import type { ProfileSource } from '../../src/services/profileSources/type';
import { buildSessionContribution, sessionRootValue, testHost, TestScope } from '../support/routeHarness';

vi.mock('@agimon-ai/po-config/profiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/profiles')>()),
  loadProfilesAsync: vi.fn(async () => []),
}));

async function start(
  source?: ProfileSource,
  initialProfile?: string,
  people?: {
    service: PersonProfileService;
    entries?: readonly unknown[];
    sessionId?: string;
  },
) {
  const sources = createProfileSources();
  if (source) sources.register('mail', source);
  const context = new TestScope('session');
  context.provide(PROFILE_SOURCES_SERVICE, sources);
  if (people) context.provide(PERSON_PROFILE_SERVICE, people.service);
  let selection: PoHeadlessSelection = {
    preset: 'work',
    activeLayers: ['base'],
    domains: ['work'],
    state: {},
    ...(initialProfile === undefined ? {} : { profile: initialProfile }),
  };
  const sessionSwitch = { enabled: false };
  const changeSelection = vi.fn(
    async (change: { profile?: string }, _options?: Parameters<PoHeadlessHostService['changeSelection']>[1]) => {
      selection = { ...selection, profile: change.profile };
    },
  );
  const agent = {
    get context() {
      return {
        selection,
        repoRoot: '/session',
        environment: { HOME: '/session-home' },
        sessionId: 'untrusted-execution-id',
        session: {
          ...(sessionSwitch.enabled ? { settingsSwitch: {} } : {}),
          async *entriesNewestFirst() {
            yield* people?.entries ?? [];
          },
        },
      };
    },
    changeSelection,
    inspectCapabilities: vi.fn(() => ({ ready: true })),
  } as unknown as PoHeadlessHostService;
  const controller = new AbortController();
  const api = await buildSessionContribution(
    route,
    sessionRootValue({
      agent,
      fs: createNodePlatform().env('/session'),
      scope: context,
      host: testHost('session', {
        workspaceId: 'ws-1',
        ...(people?.sessionId === undefined ? {} : { sessionId: people.sessionId }),
        startedBy: { issuer: 'trusted', subject: 'starter' } as unknown as PoApiContext['startedBy'],
      }),
      signal: controller.signal,
    }),
  );
  expect(api.basePath).toBe('profile');
  return { sessionSwitch, handler: api.start({} as PoApiContext), agent, changeSelection, controller, context };
}
const request = (path = '/current', method = 'GET', body?: string, signal?: AbortSignal) =>
  new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body }), signal });
const put = (profile: string | null) => request('/current', 'PUT', JSON.stringify({ profile }));
const contributed = (name: string) => ({ name, source: `test:${name}`, files: { 'SOUL.md': name } });

beforeEach(() => {
  vi.mocked(loadProfilesAsync).mockResolvedValue([]);
});
afterEach(async () => {
  vi.useRealTimers();
});

describe('session participant avatars', () => {
  const starter = 'u-111111111111';
  const participant = 'u-222222222222';
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const avatar = `data:image/jpeg;base64,${btoa(String.fromCharCode(...png))}`;
  const author = (profileId: string, sessionId = 'host-session') => ({
    type: 'message',
    humanAuthor: { version: 1, profileId, sessionId },
  });
  async function setup(entries: readonly unknown[] = [], sessionId = 'host-session') {
    const card = { id: starter, name: '', role: '', objective: '', aboutMe: '', revision: 0, avatar };
    const service: PersonProfileService = {
      read: vi.fn(async () => card),
      findById: vi.fn(async (id) => ({ ...card, id })),
      update: vi.fn(),
      setOwner: vi.fn(),
    };
    const started = await start(undefined, undefined, { service, entries, sessionId });
    return { ...started, service };
  }
  const get = (id: string) => request(`/person/${id}/avatar?sessionId=forged`);

  it('serves trusted starter bytes with detected MIME and private no-store', async () => {
    const { handler, service } = await setup();
    const response = await handler.fetch(get(starter));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(service.read).toHaveBeenCalledWith({ issuer: 'trusted', subject: 'starter' });
    expect(service.findById).toHaveBeenCalledWith(starter, true);
  });

  it('serves a committed participant even beyond the rendered roster', async () => {
    const { handler } = await setup([
      ...Array.from({ length: 70 }, () => author('u-333333333333')),
      author(participant),
    ]);
    expect((await handler.fetch(get(participant))).status).toBe(200);
  });

  it('answers a trusted participant name and nothing else, and refuses outsiders', async () => {
    const { handler, service } = await setup([author(participant)]);
    vi.mocked(service.findById).mockResolvedValueOnce({
      id: participant,
      name: 'Bea',
      role: 'secret role',
      objective: '',
      aboutMe: '',
      revision: 0,
    });
    const named = await handler.fetch(request(`/person/${participant}?sessionId=forged`));
    expect(named.status).toBe(200);
    expect(await named.json()).toEqual({ name: 'Bea' });
    expect(named.headers.get('Cache-Control')).toBe('private, no-store');
    expect(service.findById).toHaveBeenCalledWith(participant, false);
    expect((await handler.fetch(request('/person/u-333333333333'))).status).toBe(404);
  });
  it('never grants access from display senders, copied forks, execution IDs or request IDs', async () => {
    const { handler, service } = await setup([
      { type: 'message', sender: { profileId: participant } },
      author(participant, 'other-session'),
      author(participant, 'untrusted-execution-id'),
      author(participant, 'forged'),
    ]);
    expect((await handler.fetch(get(participant))).status).toBe(404);
    expect(service.findById).not.toHaveBeenCalled();
  });

  it('returns identical 404s for invalid IDs, outsiders, missing profiles and missing or unsafe avatars', async () => {
    const { handler, service } = await setup([author(participant)]);
    const responses: Response[] = [];
    responses.push(await handler.fetch(get('invalid')));
    responses.push(await handler.fetch(get('u-333333333333')));
    vi.mocked(service.findById).mockResolvedValueOnce(undefined);
    responses.push(await handler.fetch(get(participant)));
    vi.mocked(service.findById).mockResolvedValueOnce({
      id: participant,
      name: '',
      role: '',
      objective: '',
      aboutMe: '',
      revision: 0,
    });
    responses.push(await handler.fetch(get(participant)));
    vi.mocked(service.findById).mockResolvedValueOnce({
      id: participant,
      name: '',
      role: '',
      objective: '',
      aboutMe: '',
      revision: 0,
      avatar: `data:image/svg+xml;base64,${btoa('<svg/>')}`,
    });
    responses.push(await handler.fetch(get(participant)));
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found' });
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    }
  });

  it('requires host session identity and only allows GET', async () => {
    const { handler } = await setup([author(participant)], '');
    expect((await handler.fetch(get(starter))).status).toBe(404);
    const response = await handler.fetch(request(`/person/${starter}/avatar`, 'PUT'));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });
});

describe('current selection API', () => {
  it('returns the operation ID with the applied profile while switching', async () => {
    const { handler, changeSelection, sessionSwitch } = await start({ list: () => [contributed('personal')] }, 'work');
    sessionSwitch.enabled = true;
    changeSelection.mockImplementationOnce(async (_change, options) => {
      await options?.validate?.();
      options?.onAccepted?.({ id: 'op', status: 'accepted', settled: new Promise(() => {}) });
    });
    expect(await (await handler.fetch(put('personal'))).json()).toEqual({
      id: 'op',
      status: 'accepted',
      profile: 'work',
    });
  });
  it('reads live selection and matches its owner-only session contract', async () => {
    const { handler, agent } = await start({ list: () => [contributed('personal')] });
    const operation = apiContracts.http.find(({ id }) => id === 'profile.current')!;
    expect(operation).toMatchObject({
      scope: 'session',
      basePath: 'profile',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
    });
    const read = async () => {
      const response = await handler.fetch(request());
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(Check(operation.responses['200']!.schema!, body)).toBe(true);
      return body;
    };
    expect(await read()).toEqual({ profile: null });
    await agent.changeSelection({ axis: 'profile', profile: 'personal' });
    expect(await read()).toEqual({ profile: 'personal' });
  });

  it('applies named and null picks at a tool boundary, returning live selection', async () => {
    const { handler, changeSelection } = await start({ list: () => [contributed('personal')] });
    const operation = apiContracts.http.find(({ id }) => id === 'profile.select')!;
    expect(operation).toMatchObject({ scope: 'session', method: 'PUT', authentication: 'owner' });
    const response = await handler.fetch(put('personal'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ profile: 'personal' });
    expect(Check(operation.responses['200']!.schema!, body)).toBe(true);
    expect(changeSelection).toHaveBeenLastCalledWith(
      { axis: 'profile', profile: 'personal' },
      { atToolBoundary: true },
    );
    expect(await (await handler.fetch(put(null))).json()).toEqual({ profile: null });
    expect(changeSelection).toHaveBeenLastCalledWith({ axis: 'profile', profile: undefined }, { atToolBoundary: true });
  });

  it('keeps the response pending until the queued application completes', async () => {
    const { handler, changeSelection } = await start({ list: () => [contributed('personal')] });
    const apply = changeSelection.getMockImplementation()!;
    let finish!: () => void;
    changeSelection.mockImplementationOnce(async (change) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await apply(change);
    });
    const pending = handler.fetch(put('personal'));
    let responded = false;
    void Promise.resolve(pending).then(() => {
      responded = true;
    });
    await vi.waitFor(() => expect(changeSelection).toHaveBeenCalledOnce());
    expect(responded).toBe(false);
    finish();
    expect(await (await pending).json()).toEqual({ profile: 'personal' });
  });

  it('rejects malformed bodies and empty names without applying', async () => {
    const { handler, changeSelection } = await start();
    for (const body of ['{', '{}', '{"profile":1}', '{"profile":""}', '{"profile":null,"extra":true}'])
      expect((await handler.fetch(request('/current', 'PUT', body))).status).toBe(400);
    expect(changeSelection).not.toHaveBeenCalled();
  });

  it('accepts an already-listed name immediately and does not impose a new name ceiling', async () => {
    const name = 'a'.repeat(201);
    const ready = vi.fn(async () => undefined);
    const { handler } = await start({ list: () => [contributed(name)], ready });
    expect((await handler.fetch(put(name))).status).toBe(200);
    expect(ready).not.toHaveBeenCalled();
  });

  it('rechecks a missing name after discovery and applies it when it arrives', async () => {
    let loaded = false;
    const { handler } = await start({
      list: () => (loaded ? [contributed('late')] : []),
      ready: async (scope) => {
        expect(scope).toEqual({ workspaceId: 'ws-1' });
        loaded = true;
      },
    });
    expect(await (await handler.fetch(put('late'))).json()).toEqual({ profile: 'late' });
  });

  it('only returns unknown after successful readiness and never echoes the name', async () => {
    const { handler, changeSelection } = await start({ list: () => [], ready: async () => undefined });
    const response = await handler.fetch(put('secret-SENTINEL'));
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('SENTINEL');
    expect(changeSelection).not.toHaveBeenCalled();
  });

  it('uses a distinct sanitized 503 when readiness fails or times out', async () => {
    const failed = await start({
      list: () => [],
      ready: async () => {
        throw new Error('secret-SENTINEL');
      },
    });
    const response = await failed.handler.fetch(put('late'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Profiles are not ready. Try again.' });
    expect(failed.changeSelection).not.toHaveBeenCalled();
    vi.useFakeTimers();
    const slow = await start({ list: () => [], ready: () => new Promise<void>(() => undefined) });
    const pending = slow.handler.fetch(put('late'));
    await vi.advanceTimersByTimeAsync(10_000);
    const timed = await pending;
    expect(timed.status).toBe(503);
    expect(await timed.json()).toEqual({ error: 'Profiles are not ready. Try again.' });
    expect(slow.changeSelection).not.toHaveBeenCalled();
  });

  it('accepts a usable name even if readiness reports failure', async () => {
    let loaded = false;
    const { handler } = await start({
      list: () => (loaded ? [contributed('late')] : []),
      ready: async () => {
        loaded = true;
        throw new Error('other source failed');
      },
    });
    expect((await handler.fetch(put('late'))).status).toBe(200);
  });

  it('sanitizes admission failure without using a dispatch-gate recovery body', async () => {
    const { handler, changeSelection } = await start({ list: () => [contributed('personal')] });
    changeSelection.mockRejectedValue(new PoHeadlessPromptAdmissionError({ cause: new Error('secret-SENTINEL') }));
    const response = await handler.fetch(put('personal'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'Profile integration is unavailable. Restore its credential or choose another profile.',
    });
  });

  it('records explicit None even when unchanged, whether the host is ready or not', async () => {
    const { handler, changeSelection, agent } = await start();
    expect((await handler.fetch(put(null))).status).toBe(200);
    expect(changeSelection).toHaveBeenCalledOnce();
    vi.mocked(agent.inspectCapabilities).mockReturnValue({ ready: false } as ReturnType<
      typeof agent.inspectCapabilities
    >);
    expect((await handler.fetch(put(null))).status).toBe(200);
    expect(changeSelection).toHaveBeenCalledTimes(2);
  });

  it('aborts before enqueue and while waiting for discovery, without applying', async () => {
    const { handler, changeSelection, controller } = await start({
      list: () => [],
      ready: () => new Promise<void>(() => undefined),
    });
    const pending = handler.fetch(put('late'));
    const assertion = expect(pending).rejects.toThrow('ended');
    controller.abort(new Error('ended'));
    await assertion;
    await expect(handler.fetch(put(null))).rejects.toThrow('ended');
    expect(changeSelection).not.toHaveBeenCalled();
  });

  it('rejects unknown paths and unsupported methods with path-specific Allow', async () => {
    const { handler } = await start();
    expect((await handler.fetch(request('/unknown'))).status).toBe(404);
    const response = await handler.fetch(request('/current', 'POST'));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, PUT');
    const list = await handler.fetch(request('/profiles', 'PUT'));
    expect(list.status).toBe(405);
    expect(list.headers.get('Allow')).toBe('GET');
  });
});
