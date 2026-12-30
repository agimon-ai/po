import { pluginApiUrl, sessionApiAddress } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, expect, it, vi } from 'vitest';

import { applySelectionAnswer, initialSessionState } from '../../src/web/lib/sessionModel';
import { fetchSessionSelection } from '../../src/web/lib/sessionSelectionApi';
import {
  applySessionFrame,
  dropSessionStore,
  refreshSessionSelection,
  resetSessionStore,
  sessionStoreFor,
} from '../../src/web/stores/sessionStore';

const id = 'selection/a b';
const context = { version: 1 as const, revision: 1, groups: [], totalTokens: 0, inactiveTokens: 0, estimator: 'test' };
const modes = { version: 1 as const, revision: 1, modes: [] };
const answer = {
  preset: { preset: 'work', activeLayers: [] },
  domains: { domains: ['code'] },
  profile: { profile: null },
  context,
  modes,
};
const bodies = [answer.preset, answer.domains, answer.profile, modes, context];
function respond(body: unknown) {
  return new Response(JSON.stringify(body));
}
afterEach(() => {
  vi.restoreAllMocks();
  dropSessionStore(id);
});

it('fetches all five encoded current URLs through the sealed transport', async () => {
  const fetch = vi.spyOn(browserTransport, 'fetch');
  for (const body of bodies) fetch.mockResolvedValueOnce(respond(body));
  expect(await fetchSessionSelection(id)).toEqual(answer);
  for (const [index, base] of ['preset', 'domains', 'profile', 'modes', 'context'].entries()) {
    expect(fetch).toHaveBeenNthCalledWith(index + 1, pluginApiUrl(sessionApiAddress(id), base, '/current'), {
      cache: 'no-store',
    });
  }
});

it('accepts a shared skill group without dropping the context projection', async () => {
  const shared = {
    ...context,
    groups: [
      {
        id: 'po:shared',
        label: 'shared',
        kind: 'shared',
        tokens: 32,
        inactiveTokens: 0,
        items: [
          {
            name: 'po-runner',
            itemKind: 'skill',
            source: 'plugin',
            owner: '@agimon-ai/po-skill',
            tokens: 32,
            active: true,
          },
        ],
      },
    ],
    totalTokens: 32,
  };
  const fetch = vi.spyOn(browserTransport, 'fetch');
  for (const body of [...bodies.slice(0, 4), shared]) fetch.mockResolvedValueOnce(respond(body));
  expect((await fetchSessionSelection(id)).context).toEqual(shared);
});

it('omits failed and malformed parts, retaining last values and requiring all selection axes', async () => {
  const fetch = vi.spyOn(browserTransport, 'fetch');
  fetch
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('', { status: 404 }))
    .mockResolvedValueOnce(respond({ profile: 3 }))
    .mockResolvedValueOnce(respond({ ...modes, modes: [{}] }))
    .mockResolvedValueOnce(respond(context));
  const partial = await fetchSessionSelection(id);
  expect(partial).toEqual({ context });
  const state = applySelectionAnswer(initialSessionState, answer);
  expect(applySelectionAnswer(state, partial)).toEqual(state);
  expect(applySelectionAnswer(state, { preset: { preset: 'other', activeLayers: [] } }).statuses).toEqual(
    state.statuses,
  );
});

it('preserves projections and selection statuses on reset but not unrelated statuses', () => {
  sessionStoreFor(id).setState(() => ({
    ...applySelectionAnswer(initialSessionState, answer),
    statuses: { ...applySelectionAnswer(initialSessionState, answer).statuses, transient: 'gone' },
  }));
  resetSessionStore(id);
  expect(sessionStoreFor(id).state.context).toEqual(context);
  expect(sessionStoreFor(id).state.modes).toEqual(modes);
  expect(sessionStoreFor(id).state.statuses).toEqual({
    'po-preset': '[work]:code',
    'po-domain': 'code',
    'po-profile': '',
  });
});

it('shares overlapping reads only for the same session and fetches again after settlement', async () => {
  const otherId = `${id}/other`;
  const fetch = vi.spyOn(browserTransport, 'fetch');
  const pending: Array<(response: Response) => void> = [];
  fetch.mockImplementation(() => new Promise<Response>((resolve) => pending.push(resolve)));
  const settle = (offset: number) => bodies.forEach((body, index) => pending[offset + index]!(respond(body)));
  try {
    const reading = refreshSessionSelection(id);
    expect(refreshSessionSelection(id)).toBe(reading);
    expect(fetch).toHaveBeenCalledTimes(5);
    const other = refreshSessionSelection(otherId);
    expect(fetch).toHaveBeenCalledTimes(10);
    settle(0);
    settle(5);
    await Promise.all([reading, other]);
    const later = refreshSessionSelection(id);
    expect(fetch).toHaveBeenCalledTimes(15);
    settle(10);
    await later;
  } finally {
    dropSessionStore(otherId);
  }
});

it('starts a fresh read after a live change and ignores superseded responses', async () => {
  const fetch = vi.spyOn(browserTransport, 'fetch');
  const pending: Array<(response: Response) => void> = [];
  fetch.mockImplementation(() => new Promise<Response>((resolve) => pending.push(resolve)));
  const older = refreshSessionSelection(id);
  applySessionFrame(id, {
    type: 'extension_ui_request',
    method: 'setStatus',
    statusKey: 'po-profile',
    statusText: 'changed',
  });
  const newer = refreshSessionSelection(id);
  expect(fetch).toHaveBeenCalledTimes(10);
  for (let index = 0; index < 5; index++) pending[index + 5]!(respond(bodies[index]));
  await newer;
  for (let index = 0; index < 5; index++)
    pending[index]!(respond(index === 0 ? { preset: 'old', activeLayers: [] } : bodies[index]));
  await older;
  expect(sessionStoreFor(id).state.statuses['po-preset']).toBe('[work]:code');
});

it('lets live parts beat an in-flight read independently', async () => {
  const pending: Array<(response: Response) => void> = [];
  vi.spyOn(browserTransport, 'fetch').mockImplementation(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
  );
  const liveRead = refreshSessionSelection(id);
  applySessionFrame(id, {
    type: 'extension_ui_request',
    method: 'setStatus',
    statusKey: 'po-profile',
    statusText: 'live',
  });
  applySessionFrame(id, {
    type: 'entry_appended',
    entry: { type: 'custom', customType: 'po-context', data: { ...context, revision: 9 } },
  });
  for (let index = 0; index < 5; index++) pending[index]!(respond(bodies[index]));
  await liveRead;
  expect(sessionStoreFor(id).state.statuses['po-profile']).toBe('live');
  expect(sessionStoreFor(id).state.context?.revision).toBe(9);
  expect(sessionStoreFor(id).state.modes).toEqual(modes);
});

it('does not resurrect a dropped store from an outstanding read', async () => {
  const fetch = vi.spyOn(browserTransport, 'fetch');
  const pending: Array<(response: Response) => void> = [];
  fetch.mockImplementation(() => new Promise<Response>((resolve) => pending.push(resolve)));
  const reading = refreshSessionSelection(id);
  dropSessionStore(id);
  for (const resolve of pending) resolve(respond({}));
  await reading;
  expect(sessionStoreFor(id).state).toBe(initialSessionState);
});

it('keeps a live mode projection while restoring context and all selection axes', async () => {
  const pending: Array<(response: Response) => void> = [];
  vi.spyOn(browserTransport, 'fetch').mockImplementation(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
  );
  const reading = refreshSessionSelection(id);
  applySessionFrame(id, {
    type: 'entry_appended',
    entry: { type: 'custom', customType: 'po-modes', data: { ...modes, revision: 7 } },
  });
  for (let index = 0; index < 5; index++) pending[index]!(respond(bodies[index]));
  await reading;
  expect(sessionStoreFor(id).state.modes?.revision).toBe(7);
  expect(sessionStoreFor(id).state.context).toEqual(context);
  expect(sessionStoreFor(id).state.statuses['po-preset']).toBe('[work]:code');
});

it('preserves last state when every endpoint fails after a successful restore', async () => {
  const fetch = vi.spyOn(browserTransport, 'fetch');
  for (const body of bodies) fetch.mockResolvedValueOnce(respond(body));
  await refreshSessionSelection(id);
  const before = sessionStoreFor(id).state;
  fetch.mockRejectedValue(new Error('unavailable'));
  await refreshSessionSelection(id);
  expect(sessionStoreFor(id).state).toEqual(before);
});
