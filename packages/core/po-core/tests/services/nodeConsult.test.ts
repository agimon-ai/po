import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { nodeConsult, consultPayloadDigest, type NodeConsultProvider } from '../../src/server/nodeConsult';
vi.mock('../../src/server/sessionParticipation', () => ({ sessionParticipation: (runtime: object) => runtime }));
function fixture() {
  const sessionId = 'room';
  const call = (subject = 'alice') => ({
    principal: {
      sessionId,
      humanActor: { kind: 'member' as const, issuer: 'issuer', subject },
      canOwnSession: false,
      canHostOwner: false,
    },
    signal: new AbortController().signal,
  });
  const input = {
    message: 'question',
    assistantTurnIds: ['turn'],
    targetProfileId: 'reviewer',
    targetProfileVersion: 'v3',
    audienceRevision: 0,
    participationRevision: 1,
    expiresAt: Date.now() + 60000,
    clientRequestId: '00000000-0000-7000-8000-000000000001',
    payloadDigest: '',
  };
  input.payloadDigest = consultPayloadDigest(sessionId, input);
  const answers: string[] = [];
  const records = new Map<string, Parameters<NodeConsultProvider['commit']>[2]>();
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const result = { promise, resolve, reject };
  const run = vi.fn(() => result.promise);
  const target = { profileId: 'reviewer', version: 'v3', name: 'Reviewer', current: () => true, run };
  const provider: NodeConsultProvider = {
    async read(_, id) {
      return records.get(id);
    },
    async commit(_, prev, next, current, answer) {
      if (!current() || records.get(next.operationId)?.status !== prev) throw Error('conflict');
      records.set(next.operationId, next);
      if (answer) answers.push(answer);
    },
    async resolve() {
      return target;
    },
    async assistantTurns() {
      return [{ lane: 'assistant', id: 'turn', text: 'public' }];
    },
  };
  const route = { current: () => true, node: async () => true, owner: async () => false };
  const runtime = {
    sessionId,
    assertWritable: vi.fn(),
    controller: { isEnabled: () => true, onChange: () => () => {} },
    stores: { participation: { read: () => Effect.succeed({ state: 'on', revision: 1 }) } },
  };
  const bind = () => nodeConsult(runtime, provider, route)!;
  return { methods: bind(), bind, route, provider, target, call, run, result, input, answers, records, runtime };
}
it('isolates one pinned turn across connections and publishes only a complete tagged answer', async () => {
  const { methods, bind, call, run, result, input, answers, records } = fixture();
  const queued = await methods.consultProfileOnce(input, call());
  expect(queued.status).toBe('queued');
  expect(await bind().consultProfileOnce(input, call())).toMatchObject({ operationId: queued.operationId });
  await expect(bind().consultProfileOnce(input, call('bob'))).rejects.toThrow();
  expect(await methods.lookupConsultReceipt(input, call('bob'))).toEqual({ status: 'not_seen' });
  expect(run).toHaveBeenCalledWith({
    message: 'question',
    turns: [{ lane: 'assistant', id: 'turn', text: 'public' }],
    tools: [],
    memory: false,
    signal: expect.any(AbortSignal),
  });
  expect(answers).toEqual([]);
  result.resolve('done');
  await vi.waitFor(() => expect(answers).toEqual(['[Consult: Reviewer · v3] done']));
  expect(await methods.consultProfileOnce(input, call())).toEqual({ ...queued, status: 'completed' });
  expect(run).toHaveBeenCalledTimes(1);
  expect(records.get(queued.operationId)).not.toHaveProperty('message');
});
it.each(['owner', 'requester', 'revoke', 'failure'] as const)(
  'suppresses late and partial answers on %s',
  async (reason) => {
    const { methods, call, run, result, input, answers, route } = fixture();
    const key = await methods.consultProfileOnce(input, call());
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await expect(methods.cancelConsult(key, call('bob'))).rejects.toThrow();
    if (reason === 'revoke') route.current = () => false;
    else if (reason !== 'failure') {
      route.owner = async () => reason === 'owner';
      await methods.cancelConsult(key, call(reason === 'owner' ? 'bob' : 'alice'));
    }
    if (reason === 'failure') result.reject(Error('private partial'));
    else result.resolve('late');
    await new Promise((resolve) => setTimeout(resolve, 0));
    route.current = () => true;
    expect(await methods.lookupConsultReceipt(input, call())).toEqual({
      ...key,
      status: reason === 'failure' ? 'failed' : reason === 'revoke' ? 'interrupted' : 'cancelled',
    });
    expect(answers).toEqual([]);
  },
);
it('projects stale receipts as interrupted without replay or writes', async () => {
  const { methods, call, run, input, records } = fixture();
  const { sha256 } = await import('../../src/services/runtimeIdentity');
  const actorId = JSON.stringify(['issuer', 'alice']);
  const operationId = sha256(JSON.stringify(['room', actorId, input.clientRequestId]));
  const stale = { ...input, actorId, operationId, status: 'running' as const };
  records.set(operationId, stale);
  expect(await methods.lookupConsultReceipt(input, call())).toEqual({ operationId, status: 'interrupted' });
  expect(await methods.consultProfileOnce(input, call())).toEqual({ operationId, status: 'interrupted' });
  expect(records.get(operationId)).toBe(stale);
  expect(run).not.toHaveBeenCalled();
});
it('fails closed for Cloud, disabled participation, wrong version and People-only context', async () => {
  const { methods, call, run, input, records, route, runtime, target, provider } = fixture();
  route.node = async () => false;
  await expect(methods.consultProfileOnce(input, call())).rejects.toThrow();
  route.node = async () => true;
  runtime.controller.isEnabled = () => false;
  await expect(methods.consultProfileOnce(input, call())).rejects.toThrow();
  runtime.controller.isEnabled = () => true;
  target.version = 'v4';
  await expect(methods.consultProfileOnce(input, call())).rejects.toThrow();
  target.version = 'v3';
  provider.assistantTurns = async () => [{ lane: 'people_only' as 'assistant', id: 'turn', text: 'private' }];
  await expect(methods.consultProfileOnce(input, call())).rejects.toThrow();
  expect(records.size).toBe(0);
  expect(run).not.toHaveBeenCalled();
});
it('recovers a timed-out lane even when the provider ignores abort', async () => {
  vi.useFakeTimers();
  try {
    const { methods, input, call, run, answers, result, records } = fixture();
    const first = await methods.consultProfileOnce(input, call());
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(records.get(first.operationId)?.status).toBe('interrupted');
    const next = { ...input, expiresAt: Date.now() + 60000, clientRequestId: '00000000-0000-7000-8000-000000000002' };
    next.payloadDigest = consultPayloadDigest('room', next);
    expect(await methods.consultProfileOnce(next, call())).toMatchObject({ status: 'queued' });
    await vi.advanceTimersByTimeAsync(60000);
    result.resolve('late');
    await vi.advanceTimersByTimeAsync(1);
    expect(answers).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
