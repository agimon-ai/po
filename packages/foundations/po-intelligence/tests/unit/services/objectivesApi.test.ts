import { expect, it, vi } from 'vitest';

import { ObjectiveBookError } from '../../../src/dataTypes/objectiveBookErrors';
import { createObjectivesApi } from '../../../src/services/objectivesApi';

const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
const remote = (access: string, stepUp: string) => ({
  'x-po-api-caller-locality': 'remote',
  'x-po-api-caller-step-up': stepUp,
  'x-po-api-caller-device-id': 'phone',
  'x-po-api-caller-access': access,
});
const reviewed = { 'if-match': '"abc"' };
const body = { itemRevision: 2, answer: 'approve' };

function setup() {
  const decide = vi.fn(async (_caller: unknown, _input: unknown): Promise<unknown> => ({ state: 'applied' }));
  const waitingFor = vi.fn(async () => [{ decisionId: 'd/1' }]);
  const read = vi.fn(async (id: string): Promise<unknown> =>
    id === 'd/1' ? { decisionId: id, state: 'applied' } : undefined,
  );
  const api = createObjectivesApi(
    () => ({ decisions: { decide, waitingFor, read } }) as never,
    () => [{ id: 'rep', title: 'Rep', workspaceId: 'sales', holderSessionId: 'private', tenure: 3 }] as never,
    (id, title) => (id === 'private' && title === 'Rep' ? 'Mira' : undefined),
  );
  const call = (method: string, path: string, headers: Record<string, string>, payload?: unknown) =>
    api.fetch(
      new Request('http://po' + path, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
    );
  const answer = (headers: Record<string, string>, payload: unknown = body) =>
    call('POST', '/decisions/d%2F1', headers, payload);
  return { api, decide, waitingFor, read, call, answer };
}

it('lists what waits for the owner and applies the exact version they reviewed', async () => {
  const { decide, waitingFor, call, answer } = setup();
  const listed = await call('GET', '/decisions', LOCAL);
  expect(await listed.json()).toEqual({
    decisions: [{ decisionId: 'd/1' }],
    positions: [{ id: 'rep', title: 'Rep', workspaceId: 'sales', holder: { name: 'Mira', tenure: 3 } }],
  });
  expect(listed.headers.get('cache-control')).toBe('no-store');
  expect(waitingFor).toHaveBeenCalledWith();
  expect((await answer({ ...LOCAL, ...reviewed })).status).toBe(200);
  expect(decide).toHaveBeenCalledWith('owner', { decisionId: 'd/1', digest: 'abc', ...body });
});

it('tells the owner what became of one decision, so a lost reply is never answered twice', async () => {
  const { decide, read, call } = setup();
  const found = await call('GET', '/decisions/d%2F1', LOCAL);
  expect(await found.json()).toMatchObject({ decision: { decisionId: 'd/1', state: 'applied' } });
  expect((await call('GET', '/decisions/gone', LOCAL)).status).toBe(404);
  read.mockClear();
  expect((await call('GET', '/decisions/d%2F1', remote('member', 'verified'))).status).toBe(403);
  expect(read).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
});

it('refuses members, relays, voice, unknown callers, and a remote owner without a fresh device check', async () => {
  const { decide, waitingFor, call, answer } = setup();
  const refused: Record<string, string>[] = [
    {},
    remote('member', 'verified'),
    { ...LOCAL, 'x-po-voice-actor': 'someone' },
  ];
  for (const headers of refused) {
    expect((await answer({ ...headers, ...reviewed })).status).toBe(403);
    expect((await call('GET', '/decisions', headers)).status).toBe(403);
  }
  for (const stepUp of ['not-required', 'unavailable'])
    expect((await answer({ ...remote('owner', stepUp), ...reviewed })).status).toBe(403);
  expect(decide).not.toHaveBeenCalled();
  expect(waitingFor).not.toHaveBeenCalled();
  expect((await answer({ ...remote('owner', 'verified'), ...reviewed })).status).toBe(200);
});

it('serves the paired phone of a computer only its owner uses, and never a named caller without a mark', async () => {
  const { decide, waitingFor, call, answer } = setup();
  const phone = (stepUp: string) => ({
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-step-up': stepUp,
    'x-po-api-caller-device-id': 'phone',
  });
  const named = {
    ...phone('verified'),
    'x-po-api-caller-federation': JSON.stringify({
      principal: { issuer: 'https://id.example', subject: 'someone' },
      org: 'org',
      device: { keyId: 'key' },
    }),
  };
  expect((await call('GET', '/decisions', named)).status).toBe(403);
  expect((await answer({ ...named, ...reviewed })).status).toBe(403);
  expect((await answer({ ...phone('unavailable'), ...reviewed })).status).toBe(403);
  expect(waitingFor).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect((await call('GET', '/decisions', phone('unavailable'))).status).toBe(200);
  expect((await answer({ ...phone('verified'), ...reviewed })).status).toBe(200);
});
it('never decides without a reviewed version or with a malformed answer', async () => {
  const { decide, call, answer } = setup();
  expect((await answer(LOCAL)).status).toBe(428);
  expect((await answer({ ...LOCAL, 'if-match': '*' })).status).toBe(412);
  for (const payload of [{}, { ...body, answer: 'maybe' }, { ...body, surprise: 1 }])
    expect((await answer({ ...LOCAL, ...reviewed }, payload)).status).toBe(400);
  expect((await call('POST', '/decisions', LOCAL, body)).status).toBe(405);
  expect((await call('GET', '/decisions?x=1', LOCAL)).status).toBe(404);
  expect(decide).not.toHaveBeenCalled();
});

it('says when an answer was not used, and when storage is missing or fails', async () => {
  const { decide, answer } = setup();
  const headers = { ...LOCAL, ...reviewed };
  decide.mockResolvedValueOnce({ state: 'replaced', reason: 'The chart changed.' });
  expect((await answer(headers)).status).toBe(412);
  decide.mockResolvedValueOnce({ state: 'closed' });
  expect((await answer(headers)).status).toBe(409);
  decide.mockRejectedValueOnce(new ObjectiveBookError({ fault: 'decision-missing' }));
  expect((await answer(headers)).status).toBe(404);
  decide.mockRejectedValueOnce(new Error('secret path /db'));
  const failed = await answer(headers);
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain('secret');
  const absent = createObjectivesApi(
    () => undefined,
    () => undefined,
    () => undefined,
  );
  expect((await absent.fetch(new Request('http://po/decisions', { headers: LOCAL }))).status).toBe(503);
});

it('lists alerts and only the reports the owner asked for, by team, without private text', async () => {
  const period = { start: 1, end: 2 };
  const schedule = { every: 'daily', at: '09:00', timeZone: 'UTC' };
  const rows = [
    {
      positionId: 'rep',
      title: 'Rep',
      health: 'blocked',
      objectives: [{ measure: 'Calls', unit: 'calls', target: 5, key: { ownerId: 'private-key' } }],
      blockers: [{ action: 'private blocker' }],
    },
  ];
  const api = createObjectivesApi(
    () =>
      ({
        alerts: { read: async () => [{ alertId: 'a', positionId: 'rep', kind: 'blocked', since: 1 }] },
        reports: { read: async (id: string) => ({ positionId: id, period, version: 1, createdAt: 2, rows }) },
        rulesFor: async ({ id }: { id: string }) => ({
          report: { ...schedule, to: id === 'rep' ? 'owner' : 'supervisor' },
        }),
      }) as never,
    () => ['rep', 'other'].map((id) => ({ id, title: id, workspaceId: 'w1', tenure: 1 })) as never,
    () => undefined,
    async () => new Map([['w1', 'Sales']]),
  );
  const get = (path: string, headers: Record<string, string> = LOCAL) =>
    api.fetch(new Request('http://po' + path, { headers }));
  expect(await (await get('/overview')).json()).toMatchObject({
    alerts: [{ alertId: 'a' }],
    reports: [{ positionId: 'rep', start: 1, end: 2, timeZone: 'UTC' }],
    positions: [{ workspaceName: 'Sales' }, { workspaceName: 'Sales' }],
  });
  const report = await (await get('/reports/rep/1')).text();
  expect(JSON.parse(report).rows).toEqual([
    {
      positionId: 'rep',
      title: 'Rep',
      health: 'blocked',
      numbers: [{ measure: 'Calls', unit: 'calls', target: 5 }],
    },
  ]);
  expect(report).not.toContain('private');
  expect((await get('/reports/other/1')).status).toBe(404);
  expect((await get('/overview', remote('member', 'verified'))).status).toBe(403);
});

it('says alerts are unreadable instead of showing none', async () => {
  const api = createObjectivesApi(
    () => ({ alerts: { read: async () => undefined } }) as never,
    () => [],
    () => undefined,
  );
  expect((await api.fetch(new Request('http://po/overview', { headers: LOCAL }))).status).toBe(503);
});
