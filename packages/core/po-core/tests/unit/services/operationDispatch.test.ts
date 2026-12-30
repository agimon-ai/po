import { describe, expect, it, vi } from 'vitest';

import type { PoApprovalService } from '../../../src/schemas/approval';
import { observeApprovalSettlement } from '../../../src/services/approvalSettlement';
import type { GrantLedger } from '../../../src/services/grantLedger/type';
import { dispatchOperation, type OperationHookEntry } from '../../../src/services/operationDispatch';

const approvingHook: OperationHookEntry = {
  owner: 'guard',
  event: 'operation_before',
  handle: () => ({ approval: { requirement: 'human', pin: 'p1', describe: () => ({ title: 't', summary: 's' }) } }),
};

function failingLedger(error: Error): GrantLedger & { commitAll: ReturnType<typeof vi.fn> } {
  return {
    mint: () => undefined,
    consume: () => true,
    clear: () => undefined,
    checkAll: async (keys) => keys.map(() => true),
    commitAll: vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw error;
    }),
  };
}

const call = { operation: { kind: 'tool' as const, name: 'write' }, callId: 'c1', args: [{ path: 'a' }] };

describe('dispatchOperation grant commit', () => {
  it('blocks without running when an eager commit throws', async () => {
    const perform = vi.fn(async () => 'ran');
    const result = await dispatchOperation({
      call,
      sessionId: 's1',
      hooks: [approvingHook],
      ledger: failingLedger(new Error('ledger offline')),
      onError: () => undefined,
      perform,
    });

    expect(result).toMatchObject({ status: 'blocked', code: 'operation/grant-unavailable' });
    expect(result.status === 'blocked' && result.reason).toContain('ledger offline');
    expect(perform).not.toHaveBeenCalled();
  });
});

describe('dispatchOperation execution boundary', () => {
  it.each(['ApprovalPendingError', 'Error'])('retains %s identity and the legacy hook outcome', async (name) => {
    const error = Object.assign(new Error('foreign failure'), { name });
    const after = vi.fn();
    await expect(
      dispatchOperation({
        call,
        sessionId: 's1',
        hooks: [{ owner: 'guard', event: 'operation_after', handle: after }],
        ledger: failingLedger(new Error('unused')),
        onError: () => undefined,
        perform: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(after).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: name === 'ApprovalPendingError' ? 'pending' : 'failed' }),
    );
    expect(after.mock.calls[0]?.[0]).not.toHaveProperty('pendingApproval');
  });
});

describe('dispatchOperation fail-closed hooks', () => {
  const failing = (failure: 'block' | undefined, error: Error): OperationHookEntry => ({
    owner: 'plan',
    event: 'operation_before',
    ...(failure ? { failure } : {}),
    handle: () => {
      throw error;
    },
  });

  it.each([
    ['throws', new Error('policy crashed')],
    ['times out', Object.assign(new Error('hook timed out'), { name: 'TimeoutError' })],
  ])('blocks with hook/blocked when a failure: block hook %s', async (_label, error) => {
    const perform = vi.fn(async () => 'ran');
    const errors: unknown[] = [];
    const result = await dispatchOperation({
      call,
      sessionId: 's1',
      hooks: [failing('block', error)],
      ledger: failingLedger(new Error('unused')),
      onError: (reported) => errors.push(reported),
      perform,
    });

    expect(result).toMatchObject({ status: 'blocked', code: 'hook/blocked' });
    expect(errors).toEqual([error]);
    expect(perform).not.toHaveBeenCalled();
  });

  it('still fails open for a throwing hook without failure: block', async () => {
    const perform = vi.fn(async () => 'ran');
    const result = await dispatchOperation({
      call,
      sessionId: 's1',
      hooks: [failing(undefined, new Error('observer crashed'))],
      ledger: failingLedger(new Error('unused')),
      onError: () => undefined,
      perform,
    });

    expect(result).toMatchObject({ status: 'executed', value: 'ran' });
  });
});

it('holds a Live hook for owner approval and accepts only its exact one-shot retry', async () => {
  const liveApproval = {
    liveFenceId: 'fence',
    firstDeadlineAt: Date.now() + 55_000,
    approvalScope: 'po-live-pin-v1:' + 'a'.repeat(64),
  };
  const submit = vi.fn(async () => ({ id: 'id' }));
  const service: PoApprovalService = {
    submit,
    registerExecutor: vi.fn(),
    grantDecisionStatus: async () => 'minted',
    decisionStatus: async () => ({
      approvalId: 'id',
      operation: { kind: 'grant', name: call.operation.name },
      requirement: 'human',
      state: 'succeeded',
      decidedChannel: 'web',
      decidedBy: 'host:owner',
      liveFenceId: 'fence',
      liveExpiresAt: liveApproval.firstDeadlineAt,
    }),
    commitHookGrants: vi.fn(async () => true),
    markLiveSettlementDelivered: async () => true,
    expireHookGrantsByApprovalIds: vi.fn(),
    listDecisions: async () => [],
    withdraw: vi.fn(),
  };
  const perform = vi.fn(async () => 'done');
  const run = (receipt?: object) =>
    dispatchOperation({
      call: { ...call, liveApproval: { ...liveApproval, receipt } },
      hooks: [approvingHook],
      approval: service,
      sessionId: 's1',
      ledger: failingLedger(new Error('no legacy ledger')),
      perform,
      onError: vi.fn(),
    });
  const pending = await run();
  if (pending.status !== 'pending' || !pending.liveGrant) throw new Error('missing hold');
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.objectContaining({ ownerOnly: true }),
      input: expect.objectContaining({
        settlementOwner: 'live-router',
        liveFenceId: 'fence',
        liveExpiresAt: liveApproval.firstDeadlineAt,
      }),
    }),
  );
  expect(pending.liveGrant.pin).toMatch(/^po-live-pin-v1:[a-f0-9]{64}$/u);
  expect((await run({})).status).toBe('blocked');
  expect(perform).not.toHaveBeenCalled();
  const settled = await observeApprovalSettlement({
    ...liveApproval,
    service,
    keys: [pending.liveGrant],
    signal: new AbortController().signal,
    revalidate: async () => true,
    dispatch: async (receipt) => {
      const first = await run(receipt);
      expect((await run(receipt)).status).toBe('blocked');
      return first;
    },
  });
  expect(settled).toMatchObject({ status: 'active', result: { status: 'executed', value: 'done' } });
  expect(service.commitHookGrants).toHaveBeenCalledExactlyOnceWith([pending.liveGrant], {
    requireInteractiveOwner: true,
  });
  expect(perform).toHaveBeenCalledTimes(1);
});
