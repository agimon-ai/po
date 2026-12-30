import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, onTestFinished, vi } from 'vitest';

import { cloudExecutionSource } from '../src/composition/cloudExecutionSource';

const target = { networkId: 'mesh', hostId: 'peer' };
const probe = {
  kind: 'session',
  workspaceId: 'w',
  placement: { mode: 'auto' },
  name: 'Private',
  brief: 'Secret',
} as const;
const input = { ...probe, attemptId: 'attempt' };
async function fixture(enabled = true) {
  const database = fromSqliteDatabase(await createNodePlatform().sqlite.open(':memory:', BACKGROUND_CONTEXT));
  onTestFinished(() => database.close());
  const grants = ['probe', 'admit', 'read'].map((op) => ({
    host: target,
    workspaceId: 'w',
    operations: ['execution.' + op],
    grantId: op,
    enrollmentGeneration: 1,
  }));
  const dispatch = vi.fn<Parameters<typeof cloudExecutionSource>[0]['dispatch']>(async (_, op) => ({
    status: 200,
    body: op === 'probe' ? [target] : { attemptId: input.attemptId, state: 'uncertain' },
  }));
  const approvals = {
    submit: vi.fn(async () => ({ id: 'a' })),
    registerExecutor: () => () => {},
    checkHookGrants: vi.fn(async () => [true]),
    commitHookGrants: vi.fn(async () => true),
  };
  const restart = () =>
    cloudExecutionSource({
      database,
      sessionId: 'source',
      workspaceId: 'w',
      principal: { issuer: 'issuer', subject: 'owner' },
      callingHost: { networkId: 'mesh', hostId: 'po-cloud' },
      parentGeneration: 1,
      current: () => true,
      enabled,
      approvals: () => approvals,
      candidates: async () => grants,
      dispatch,
    });
  return { service: await restart(), restart, dispatch, grants, approvals };
}
it('does not dispatch a probe when rollout is disabled', async () => {
  const { service, dispatch } = await fixture(false);
  expect(await service.probe(probe)).toEqual([]);
  expect(dispatch).not.toHaveBeenCalled();
});
it('uses only the read grant for a redacted probe and never spends an approval', async () => {
  const { service, dispatch, approvals } = await fixture();
  expect(await service.probe(probe)).toEqual([target]);
  expect(dispatch).toHaveBeenCalledWith(
    target,
    'probe',
    expect.objectContaining({ brief: 'probe', name: 'probe' }),
    'probe',
    undefined,
  );
  expect(approvals.submit).not.toHaveBeenCalled();
});
it('refuses a rotated destination between approval and admission', async () => {
  const { service, dispatch, approvals, grants } = await fixture();
  approvals.submit.mockImplementation(async () => {
    grants[1]!.enrollmentGeneration++;
    return { id: 'a' };
  });
  await service.admit(input);
  expect(approvals.submit).toHaveBeenCalledOnce();
  expect(approvals.commitHookGrants).not.toHaveBeenCalled();
  expect(dispatch.mock.calls.map((c) => c[1])).toEqual(['probe']);
});

it('resumes the exact pending approval after a Cloud source remount without re-submitting or re-dispatching', async () => {
  const { service, restart, approvals, dispatch } = await fixture();
  approvals.checkHookGrants.mockRejectedValueOnce(new Error('owner disconnected'));
  expect(await service.admit(input)).toMatchObject({ state: 'rejected' });
  expect(approvals.commitHookGrants).not.toHaveBeenCalled();
  dispatch.mockImplementation(async (_, operation) => ({
    status: 200,
    body:
      operation === 'probe'
        ? [target]
        : {
            attemptId: input.attemptId,
            state: 'registered',
            generation: 1,
            ref: { kind: 'session', target: { ...target, workspaceId: 'w', sessionId: 'remote' } },
          },
  }));
  const resumed = await restart();
  expect(await resumed.admit(input)).toMatchObject({ state: 'registered' });
  expect(await (await restart()).admit(input)).toMatchObject({ state: 'registered' });
  expect(approvals.submit).toHaveBeenCalledOnce();
  expect(approvals.checkHookGrants.mock.calls[1]).toEqual(approvals.checkHookGrants.mock.calls[0]);
  expect(approvals.commitHookGrants).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ approvalId: 'a' })], {
    requireInteractiveOwner: true,
  });
  expect(dispatch.mock.calls.map((c) => c[1])).toEqual(['probe', 'probe', 'admit']);
});

it('keeps the original deadline through slow submission, silence and restart', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const now = Date.now();
  const { service, restart, approvals, dispatch } = await fixture();
  approvals.submit.mockImplementationOnce(async () => {
    vi.setSystemTime(now + 20_000);
    return { id: 'a' };
  });
  approvals.checkHookGrants.mockResolvedValueOnce([false]);
  expect(await service.admit(input)).toMatchObject({ state: 'rejected' });
  vi.setSystemTime(now + 60_000);
  expect(await (await restart()).admit(input)).toMatchObject({ state: 'rejected' });
  expect(approvals.submit).toHaveBeenCalledOnce();
  expect(approvals.checkHookGrants).toHaveBeenCalledOnce();
  expect(approvals.commitHookGrants).not.toHaveBeenCalled();
  expect(dispatch.mock.calls.map((c) => c[1])).toEqual(['probe', 'probe']);
});

it('refuses an approval when consent disappears during the resumed check', async () => {
  const { service, restart, grants, approvals, dispatch } = await fixture();
  approvals.checkHookGrants.mockResolvedValueOnce([false]).mockImplementationOnce(async () => {
    grants.splice(1, 1);
    return [true];
  });
  await service.admit(input);
  expect(await (await restart()).admit(input)).toMatchObject({ state: 'rejected' });
  expect(approvals.submit).toHaveBeenCalledOnce();
  expect(approvals.checkHookGrants).toHaveBeenCalledTimes(2);
  expect(approvals.commitHookGrants).not.toHaveBeenCalled();
  expect(dispatch.mock.calls.map((c) => c[1])).toEqual(['probe', 'probe']);
});
