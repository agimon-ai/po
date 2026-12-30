import { describe, expect, it, vi } from 'vitest';

import { teamResolver, makeOpenRunAction } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/openRun';
import type { SubagentRun } from '../../src/types/webSubagents';
const live: SubagentRun = {
  runId: 'r1',
  agent: 'review',
  identity: 'review-1',
  state: 'running',
  rawState: 'running',
  task: 'sensitive',
  cwd: '/w',
  startedAt: 1,
  lastUpdate: 2,
  tail: [],
};
const sessionId = 'session';
const target = { sessionId, identity: live.identity!, runId: live.runId };
function setup(runs: SubagentRun[], next?: number) {
  const read = vi.fn(async () => ({ runs: [] as SubagentRun[] }));
  const tab = vi.fn((row: SubagentRun) => ({ id: row.runId, label: row.agent, panel: () => null }));
  const action = makeOpenRunAction((id) => ({ runs: id === sessionId ? runs : [], next }), read, tab);
  const controller = new AbortController();
  return { read, tab, action, resolve: action.resolveRun!, controller, signal: controller.signal };
}
describe('shared web and native run resolution', () => {
  it('prioritizes exact live ID and strips withheld prompts', async () => {
    const { read, resolve, tab, signal } = setup([
      { ...live, runId: 'other' },
      { ...live, promptWithheld: true },
    ]);
    expect(await resolve({ ...target, anchor: { kind: 'live' } }, signal)).toMatchObject({
      state: 'available',
      section: 'live',
      tab: { id: 'r1' },
    });
    expect(read).not.toHaveBeenCalled();
    expect(tab.mock.calls[0]?.[0].task).toBe('');
  });
  it('accepts only unique legacy identities within a complete session', async () => {
    const legacy = { sessionId, identity: target.identity };
    const { action, resolve, signal } = setup([live]);
    expect(action.createTab(legacy)?.id).toBe('r1');
    expect((await resolve(legacy, signal)).state).toBe('available');
    expect((await resolve({ ...legacy, sessionId: 'other' }, signal)).state).toBe('missing');
    expect((await setup([live, { ...live, runId: 'other' }]).resolve(legacy, signal)).state).toBe('missing');
    expect((await setup([live], 1).resolve(legacy, signal)).state).toBe('missing');
  });
  it('queries the exact ID and never substitutes another run for missing or expired history', async () => {
    const { read, resolve, signal, tab } = setup([{ ...live, runId: 'other' }]);
    read
      .mockResolvedValueOnce({ runs: [{ ...live, runId: 'other' }] })
      .mockRejectedValueOnce(new Error('not authorized'));
    expect((await resolve(target, signal)).state).toBe('missing');
    expect(read).toHaveBeenCalledWith(sessionId, { runId: 'r1' }, signal);
    expect((await resolve(target, signal)).state).toBe('unavailable');
    expect(tab).not.toHaveBeenCalled();
  });
  it('discards responses after a session switch', async () => {
    const { read, resolve, signal, controller, tab } = setup([]);
    read.mockResolvedValue({ runs: [live] });
    const pending = resolve(target, signal);
    controller.abort();
    expect((await pending).state).toBe('unavailable');
    expect(tab).not.toHaveBeenCalled();
  });
  it('targets only available result and failure evidence, never synthetic events', async () => {
    const { read, resolve, signal } = setup([]);
    read
      .mockResolvedValueOnce({ runs: [{ ...live, state: 'done', summary: 'ok' }] })
      .mockResolvedValueOnce({ runs: [{ ...live, state: 'failed', error: 'failed' }] })
      .mockResolvedValueOnce({ runs: [{ ...live, state: 'failed' }] });
    expect(await resolve({ ...target, anchor: { kind: 'result' } }, signal)).toMatchObject({
      state: 'available',
      section: 'result',
    });
    const failed = { ...target, anchor: { kind: 'failure' as const, eventId: 'absent' } };
    expect(await resolve(failed, signal)).toMatchObject({ state: 'available', section: 'failure' });
    expect(await resolve(failed, signal)).not.toHaveProperty('section');
  });
});

it('resolves paginated in-app targets and rejects denied, stale and aborted authorizations', async () => {
  const { action, controller, read, signal } = setup([], 1);
  const resolver = teamResolver(action);
  const status = {
    authorization: 'read-only',
    connection: 'connected',
    freshness: 'live',
    authGeneration: 'a',
  } as const;
  const request = {
    version: 1,
    descriptor: { v: 1, kind: 'team-run', params: { runId: live.runId } },
    groupId: 'agents',
  } as const;
  const resolve = (current: object) =>
    resolver(request, {
      sessionId,
      signal,
      slotProps: { sessionId, ownerLiveStatus: status, resolveSessionLiveStatus: () => current } as never,
    });
  read.mockResolvedValue({ runs: [live] });
  expect((await resolve(status)).status).toBe('resolved');
  expect((await resolve({ ...status, authorization: 'denied' })).status).toBe('denied');
  expect((await resolve({ ...status, authGeneration: 'b' })).status).toBe('stale-generation');
  read.mockResolvedValueOnce({ runs: [] });
  expect((await resolve(status)).status).toBe('unavailable');
  controller.abort();
  expect((await resolve(status)).status).toBe('unavailable');
  expect(read).toHaveBeenCalledTimes(4);
});
