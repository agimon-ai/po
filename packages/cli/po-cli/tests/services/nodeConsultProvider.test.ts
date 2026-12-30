import { expect, it, vi } from 'vitest';

import {
  bindNodeConsultHost,
  createNodeConsultProvider,
  type NodeConsultHost,
} from '../../src/builders/server/nodeConsultProvider';

it('requires one exact host snapshot, pins its prompt and rechecks grant and session profile', async () => {
  const { host, grant, complete } = fixture();
  let allowed = true;
  let primary = 'default';
  const entry = { ...grant, sessionId: 's', actorId: 'a', authorized: () => allowed };
  const make = (...snapshots: (typeof entry)[]) =>
    bindNodeConsultHost({ storage: host, snapshots, defaultProfile: () => primary });
  const bound = make(entry);
  entry.systemPrompt = 'replacement';
  expect(await make().grant('s', 'a', 'review', '3')).toBeUndefined();
  expect(await make(entry, entry).grant('s', 'a', 'review', '3')).toBeUndefined();
  for (const [session, actor, target, version] of [
    ['x', 'a', 'review', '3'],
    ['s', 'b', 'review', '3'],
    ['s', 'a', 'other', '3'],
    ['s', 'a', 'review', '4'],
  ] as const) {
    expect(await bound.grant(session, actor, target, version)).toBeUndefined();
  }
  const result = await bound.grant('s', 'a', 'review', '3');
  expect(result?.systemPrompt).toBe('review only');
  expect(result?.current()).toBe(true);
  primary = 'review';
  expect(result?.current()).toBe(false);
  expect(await bound.grant('s', 'a', 'review', '3')).toBeUndefined();
  primary = 'default';
  allowed = false;
  expect(result?.current()).toBe(false);
  expect(await bound.grant('s', 'a', 'review', '3')).toBeUndefined();
  expect(complete).not.toHaveBeenCalled();
});

function fixture() {
  const complete = vi.fn(async () => ({ stopReason: 'stop', text: 'done' }));
  const grant = {
    defaultProfileId: 'default',
    profileId: 'review',
    version: '3',
    name: 'Review',
    current: () => true,
    systemPrompt: 'review only',
    complete,
  };
  let record: Awaited<ReturnType<NodeConsultHost['read']>>;
  const published: string[] = [];
  const host: NodeConsultHost = {
    grant: async () => grant,
    read: async () => record,
    assistantTurns: async () => [],
    async transaction(_, write) {
      let next = record;
      const pending: string[] = [];
      write({
        receipt: () => record,
        put(entry) {
          next = entry;
        },
        append(turn) {
          pending.push(turn.text);
        },
      });
      record = next;
      published.push(...pending);
    },
  };
  return { grant, complete, host, published, provider: createNodeConsultProvider(host) };
}
it('uses only the pinned profile, rejects default, truncation and revoked grants', async () => {
  const { provider, grant, complete } = fixture();
  const resolve = () => provider.resolve('room', 'actor', 'review', '3');
  grant.defaultProfileId = 'review';
  expect(await resolve()).toBeUndefined();
  grant.defaultProfileId = 'default';
  const target = await resolve();
  const signal = new AbortController().signal;
  const run = () =>
    target!.run({
      message: 'question',
      turns: [{ lane: 'assistant', id: 't', text: 'context' }],
      tools: [],
      memory: false,
      signal,
    });
  expect(await run()).toBe('done');
  expect(complete).toHaveBeenCalledWith({
    systemPrompt: 'review only',
    messages: [
      { role: 'assistant', content: 'context' },
      { role: 'user', content: 'question' },
    ],
    tools: [],
    signal,
  });
  complete.mockResolvedValueOnce({ stopReason: 'length', text: 'partial' });
  await expect(run()).rejects.toThrow();
  grant.current = () => false;
  await expect(run()).rejects.toThrow();
  expect(complete).toHaveBeenCalledTimes(2);
});
it('rolls back lost authority and recovers a committed answer exactly once across provider replacement', async () => {
  const { provider, host, published } = fixture();
  const entry = {
    operationId: 'op',
    actorId: 'actor',
    targetProfileId: 'review',
    targetProfileVersion: '3',
    payloadDigest: 'digest',
    expiresAt: Date.now() + 60000,
    clientRequestId: 'req',
  };
  await provider.commit('room', undefined, { ...entry, status: 'queued' }, () => true);
  await provider.commit('room', 'queued', { ...entry, status: 'running' }, () => true);
  const answer = '[Consult: Review · 3] done';
  const finish = (current: () => boolean) =>
    provider.commit('room', 'running', { ...entry, status: 'completed' }, current, answer);
  await expect(finish(vi.fn(() => false).mockReturnValueOnce(true))).rejects.toThrow();
  expect(published).toEqual([]);
  await finish(() => true);
  expect(await createNodeConsultProvider(host).read('room', 'op')).toMatchObject({ status: 'completed' });
  await expect(finish(() => true)).rejects.toThrow();
  expect(published).toEqual([answer]);
});
