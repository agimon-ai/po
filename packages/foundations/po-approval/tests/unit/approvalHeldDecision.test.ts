import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { describe, expect, it, vi } from 'vitest';

import { createApprovalSession } from '../../src/services/approvalSession';
import type { ApprovalParticipation } from '../../src/services/approvalSession/type';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

const request = (sessionId: string): PoApprovalRequest => ({
  sessionId,
  toolCallId: 'call-held',
  operation: { kind: 'tool', name: 'send' },
  requirement: 'human',
  description: { title: 'Send it?', summary: 'To Ann' },
  input: { to: 'ann' },
});

// Mirrors PoHeadlessHoldState from @agimon-ai/po-core/headless without depending on a rebuilt dist.
interface HoldState {
  readonly stopped: boolean;
  readonly paused: boolean;
  readonly switchGate: boolean;
  readonly state: 'Idle';
}

const hold = (stopped: boolean): HoldState => ({ stopped, paused: stopped, switchGate: false, state: 'Idle' });

describe('approval decisions while the session is stopped (plan 6.6)', () => {
  it.each([
    [true, 'followUp'],
    [false, undefined],
  ])('stopped=%s delivers with stable requestId and holds instead of steering', async (stopped, expectedDelivery) => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const admitMessage = vi.fn(async (_message: unknown, _delivery?: string, _requestId?: string) => undefined);
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      session: {
        admitMessage,
        lifecycle: { holdState: async () => hold(stopped) } as never,
      },
    });
    session.service.registerExecutor('tool', async () => ({ content: [{ type: 'text', text: 'sent' }] }) as never);
    session.start();
    const { id } = await session.service.submit(request('s1'));
    const card = (await session.cards()).find((entry) => entry.id === id);
    await session.decide(id, card!.revision, 'deny');
    await vi.waitFor(() => expect(admitMessage).toHaveBeenCalled());
    const [, delivery, requestId] = admitMessage.mock.calls.at(-1)!;
    expect(requestId).toMatch(new RegExp(`^approval:${id}:`));
    if (expectedDelivery) expect(delivery).toBe(expectedDelivery);
    session.dispose();
    root.dispose();
    await store.close();
  });
});

describe('assistant participation', () => {
  it('keeps approved work and denied outcomes through restart until separately authorized', async () => {
    const connection = await database();
    let enabled = false;
    let execute = false;
    let resume = false;
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach((listener) => listener());
    const executor = vi.fn(async () => ({ content: [] }) as never);
    const admitMessage = vi.fn(async () => undefined);
    const open = async () => {
      const store = await createApprovalStore({ database: connection });
      const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
      const session = createApprovalSession({
        root,
        sessionId: 's1',
        session: { admitMessage },
        participation: {
          isEnabled: () => enabled,
          canResume: ({ stage, decidedBy }) => decidedBy === 'host:owner' && (stage === 'execute' ? execute : resume),
          onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      });
      session.service.registerExecutor('tool', executor);
      session.start();
      return {
        session,
        store,
        drain: () => root.drain('s1'),
        async close() {
          await root.quiesce();
          session.dispose();
          root.dispose();
          await store.close();
        },
      };
    };
    const first = await open();
    for (const decision of ['approve', 'deny'] as const) {
      const { id } = await first.session.service.submit({ ...request('s1'), toolCallId: decision });
      const card = (await first.session.cards()).find((entry) => entry.id === id)!;
      await first.session.decide(id, card.revision, decision, undefined, { hostOwner: true });
      await first.drain();
      const record = await first.store.get(id);
      expect(record?.state).toBe(decision === 'approve' ? 'approved' : 'denied');
      expect(record?.deliveredAt).toBeUndefined();
    }
    await first.close();
    expect(listeners.size).toBe(0);
    const second = await open();
    await second.drain();
    enabled = true;
    notify();
    await second.drain();
    expect(executor).not.toHaveBeenCalled();
    expect(admitMessage).not.toHaveBeenCalled();
    execute = true;
    notify();
    await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
    await second.drain();
    expect(admitMessage).not.toHaveBeenCalled();
    await second.close();
    const third = await open();
    await third.drain();
    expect(admitMessage).not.toHaveBeenCalled();
    resume = true;
    notify();
    notify();
    await third.drain();
    expect(admitMessage).toHaveBeenCalledTimes(2);
    expect(executor).toHaveBeenCalledOnce();
    await third.close();
  });

  it('rechecks after verification and holds the outcome if switched off during execution', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    let enabled = true;
    const verify = vi
      .fn(async () => undefined)
      .mockImplementationOnce(async () => {
        enabled = false;
        return undefined;
      });
    let recheckDelivery: (() => Promise<boolean>) | undefined;
    const deliver = vi.fn(async (_id: string, _state: string, _text: string, recheck?: () => Promise<boolean>) => {
      recheckDelivery = recheck;
    });
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      continuation: { verify, deliver },
      participation: {
        isEnabled: () => enabled,
        canResume: () => true,
        onChange: () => () => undefined,
      },
    });
    const executor = vi.fn(async () => {
      enabled = false;
      return { content: [] } as never;
    });
    session.service.registerExecutor('tool', executor);
    session.start();
    const { id } = await session.service.submit(request('s1'));
    await session.decide(id, (await session.cards())[0]!.revision, 'approve');
    await root.drain('s1');
    expect(verify).toHaveBeenCalledOnce();
    expect(executor).not.toHaveBeenCalled();
    expect((await store.get(id))?.state).toBe('approved');
    enabled = true;
    await root.drain('s1');
    expect((await store.get(id))?.state).toBe('succeeded');
    expect(deliver).not.toHaveBeenCalled();
    enabled = true;
    await root.drain('s1');
    expect(deliver).toHaveBeenCalledOnce();
    expect(await recheckDelivery?.()).toBe(true);
    enabled = false;
    expect(await recheckDelivery?.()).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
    session.dispose();
    root.dispose();
    await store.close();
  });

  it('preserves the deciding membership for both execution and continuation across restart', async () => {
    const connection = await database();
    let enabled = false;
    const canResume = vi.fn(() => true);
    const admitMessage = vi.fn(async () => undefined);
    const mount = async () => {
      const store = await createApprovalStore({ database: connection });
      const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
      const session = createApprovalSession({
        root,
        sessionId: 's1',
        session: { admitMessage },
        participation: { isEnabled: () => enabled, canResume, onChange: () => () => {} },
      });
      session.service.registerExecutor('tool', async () => ({ content: [{ type: 'text', text: 'sent' }] }) as never);
      session.start();
      return { store, root, session };
    };
    const before = await mount();
    const { id } = await before.session.service.submit(request('s1'));
    const actor = Object.defineProperty(
      { kind: 'member' as const, issuer: 'team', subject: 'ada' },
      'membershipIncarnation',
      { value: 2 },
    );
    await before.session.decide(id, 1, 'approve', undefined, { actor });
    const decidedBy = JSON.stringify(['team', 'ada', 2]);
    expect(await before.store.get(id)).toMatchObject({ state: 'approved', decidedBy });
    await before.root.quiesce();
    before.session.dispose();
    before.root.dispose();
    await before.store.close();
    enabled = true;
    const after = await mount();
    await after.root.drain('s1');
    for (const stage of ['execute', 'continue']) {
      expect(canResume).toHaveBeenCalledWith(expect.objectContaining({ approvalId: id, stage, decidedBy }));
    }
    expect(admitMessage).toHaveBeenCalledOnce();
    after.session.dispose();
    after.root.dispose();
    await after.store.close();
  });

  it('discards stale async eligibility even if already enabled again when the check settles', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    let enabled = true;
    let notify = () => {};
    const admitMessage = vi.fn(async () => undefined);
    const canResume = vi
      .fn(async () => false)
      .mockImplementationOnce(async () => {
        enabled = false;
        notify();
        enabled = true;
        notify();
        return true;
      });
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      session: { admitMessage },
      participation: {
        isEnabled: () => enabled,
        canResume,
        onChange(listener) {
          notify = listener;
          return () => {};
        },
      },
    });
    session.start();
    const { id } = await session.service.submit(request('s1'));
    await session.decide(id, (await session.cards())[0]!.revision, 'deny');
    await root.drain('s1');
    expect(canResume).toHaveBeenCalled();
    expect(admitMessage).not.toHaveBeenCalled();
    expect((await store.get(id))?.deliveredAt).toBeUndefined();
    canResume.mockResolvedValue(true);
    notify();
    await root.drain('s1');
    expect(admitMessage).toHaveBeenCalledOnce();
    session.dispose();
    root.dispose();
    await store.close();
  });
});

describe('approval recovery ownership', () => {
  it('refuses stale decisions, cancellations and execution on a retired queue', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const { id } = await root.submit(request('s1'));
    await root.quiesce();
    const closed = /approvals are closed/i;
    await expect(root.decide(id, 1, 'approve')).rejects.toThrow(closed);
    await expect(root.submit(request('s1'))).rejects.toThrow(closed);
    await expect(root.dismiss(id, 1)).rejects.toThrow(closed);
    await expect(root.abandon('s1')).rejects.toThrow(closed);
    await expect(root.abandonIds([id])).rejects.toThrow(closed);
    await expect(root.withdraw('s1', id)).rejects.toThrow(closed);
    await expect(root.unsettled('s1')).rejects.toThrow(closed);
    await expect(root.open('s1')).rejects.toThrow(closed);
    await expect(root.grantDecisionStatus!('s1', id)).rejects.toThrow(closed);
    await expect(root.checkHookGrants!([])).rejects.toThrow(closed);
    await expect(root.commitHookGrants!([])).rejects.toThrow(closed);
    expect(await root.blocksAutomaticResume('s1')).toBe(false);
    expect(await root.detachIfPending('s1')).toBe(false);
    const stale = createApprovalSession({ root, sessionId: 's1' });
    stale.start();
    await root.drain('s1');
    expect((await store.get(id))?.state).toBe('pending');
    stale.dispose();
    root.dispose();
    await store.close();
  });

  it('keeps single-use grant decisions inert while off, including revoked and cancelled grants', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    let enabled = false;
    const admitMessage = vi.fn(async () => undefined);
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      session: { admitMessage },
      participation: {
        isEnabled: () => enabled,
        onChange: () => () => undefined,
        canResume: () => true,
      },
    });
    const mint = vi.fn(async () => {
      throw new Error('authority revoked');
    });
    session.service.registerExecutor('grant', mint);
    session.start();
    const grant = (pin: string) =>
      root.submit({
        ...request('s1'),
        toolCallId: pin,
        operation: { kind: 'grant', name: 'send' },
        input: { owner: '@test/guard', operationName: 'send', pin },
      });
    const first = await grant('a');
    const second = await grant('b');
    await root.decide(first.id, 1, 'approve');
    await root.decide(second.id, 1, 'approve');
    for (const feedback of [undefined, 'not now']) {
      const denied = await grant(feedback ?? 'c');
      await root.decide(denied.id, 1, 'deny', feedback);
      expect(await session.service.grantDecisionStatus!(denied.id)).toBe('denied');
    }
    await root.drain('s1');
    expect(await session.service.grantDecisionStatus!(first.id)).toBe('approved');
    expect(await root.abandonIds([second.id, first.id + '-missing'])).toBe(1);
    expect(await root.abandonIds([second.id])).toBe(0);
    expect(await session.service.grantDecisionStatus!(second.id)).toBe('cancelled');
    expect(mint).not.toHaveBeenCalled();
    expect(admitMessage).not.toHaveBeenCalled();
    enabled = true;
    await root.drain('s1');
    expect(mint).toHaveBeenCalledOnce();
    expect(await session.service.grantDecisionStatus!(first.id)).toBe('failed');
    expect(admitMessage).toHaveBeenCalledTimes(3);
    expect(await root.unsettled('s1')).toEqual([]);
    session.dispose();
    root.dispose();
    await store.close();
  });
});

it('binds decisions only for this session and checks fresh authority before committing a revision', async () => {
  const store = await createApprovalStore({ database: await database() });
  const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
  const unbind = vi.fn();
  const bindDecision = vi.fn<NonNullable<ApprovalParticipation['bindDecision']>>(() => unbind);
  const session = createApprovalSession({
    root,
    sessionId: 's1',
    participation: {
      bindDecision,
      isEnabled: () => false,
      onChange: () => () => {},
      canResume: () => false,
    },
  });
  session.start();
  try {
    const [sessionId, decide] = bindDecision.mock.calls[0]!;
    expect(sessionId).toBe('s1');
    const actor = { kind: 'member' as const, issuer: 'team', subject: 'ada' };
    const recheck = vi.fn(async (id: string) => id === 's1');
    const context = { actor, hostOwner: true, recheck };
    const foreign = await root.submit(request('other'));
    await expect(decide(foreign.id, 1, 'approve', context)).rejects.toThrow();
    const { id } = await session.service.submit({
      ...request('s1'),
      description: { ...request('s1').description, ownerOnly: true },
    });
    await expect(decide(id, 1, 'deny', { ...context, hostOwner: false })).rejects.toThrow();
    expect(recheck).not.toHaveBeenCalled();
    recheck.mockResolvedValueOnce(false);
    await expect(decide(id, 1, 'approve', context)).rejects.toThrow();
    expect(recheck).toHaveBeenCalledWith('s1');
    await expect(decide(id, 2, 'approve', context)).rejects.toThrow();
    expect((await store.get(id))?.state).toBe('pending');
    await decide(id, 1, 'deny', context);
    expect(await store.get(id)).toMatchObject({ state: 'denied', decidedBy: 'member:team\0ada' });
  } finally {
    session.dispose();
    expect(unbind).toHaveBeenCalledOnce();
    await root.quiesce();
    root.dispose();
    await store.close();
  }
});
