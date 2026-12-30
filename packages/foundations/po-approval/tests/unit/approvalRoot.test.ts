import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { describe, expect, it, vi } from 'vitest';

import {
  createApprovalGlobalDecideMethod,
  createApprovalSnapshotMethod,
} from '../../src/extensions/(backend)/_lib/approval-methods.server';
import type { ApprovalSessionBinding } from '../../src/services/approvalRoot/type';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';
const request = (patch: Partial<PoApprovalRequest> = {}): PoApprovalRequest => ({
  sessionId: 's1',
  toolCallId: 'call-1',
  operation: { kind: 'tool', name: 'calendar_schedule' },
  requirement: 'human',
  description: { title: 'Schedule a check', summary: 'Every hour' },
  input: { every: 3600 },
  ...patch,
});

function binding(
  run = vi.fn(async (_record: unknown, _signal: AbortSignal) => ({ content: [{ type: 'text', text: 'scheduled' }] })),
) {
  const delivered: string[] = [];
  const controller = new AbortController();
  let ready = true;
  const value: ApprovalSessionBinding = {
    ready: () => ready,
    run,
    deliver: async (_record, text) => void delivered.push(text),
    signal: controller.signal,
  };
  return { value, run, delivered, controller, setReady: (next: boolean) => (ready = next) };
}

async function setup(file = ':memory:', sessions?: Parameters<typeof createApprovalRoot>[0]['sessions']) {
  const store = await createApprovalStore({ database: await database(file) });
  const counts: [string, number][] = [];
  const root = createApprovalRoot({
    store,
    ...(sessions === undefined ? {} : { sessions }),
    setPendingCount: (sessionId, count) => counts.push([sessionId, count]),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  return { store, root, counts };
}

describe('approval root', () => {
  it('queues decisions by id, rechecks after failure and leaves other ids independent', async () => {
    const { root, store } = await setup();
    const first = await root.submit(request());
    const second = await root.submit(request({ sessionId: 's2', toolCallId: 'call-2' }));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const get = vi.spyOn(store, 'get').mockImplementationOnce(async () => {
      await gate;
      throw new Error('read failed');
    });
    const failed = root.decide(first.id, 1, 'approve');
    const queued = root.decide(first.id, 1, 'deny');
    expect((await root.decide(second.id, 1, 'deny')).state).toBe('denied');
    expect(get.mock.calls.filter(([id]) => id === first.id)).toHaveLength(1);
    resume();
    await expect(failed).rejects.toThrow('read failed');
    expect((await queued).state).toBe('denied');
    await root.quiesce();
    root.dispose();
    await store.close();
  });

  it('uses persisted activity for this session and expires terminal approvals at 30 seconds', async () => {
    let clock = 100_000;
    const now = () => clock;
    const store = await createApprovalStore({ database: await database(':memory:'), now });
    const onError = (error: unknown) => {
      throw error instanceof Error ? error : new Error(String(error));
    };
    const root = createApprovalRoot({ store, now, onError });
    root.attach('s1', binding().value);
    await root.drain('s1');
    expect(await root.active('s1')).toBe(false);
    const { id } = await root.submit(request());
    clock += 60_000;
    expect(await root.active('s1')).toBe(true);
    expect(await root.active('other')).toBe(false);
    await store.update(id, ['pending'], { state: 'approved', decidedAt: now() });
    await store.update(id, ['approved'], { state: 'running' });
    clock += 60_000;
    expect(await root.active('s1')).toBe(true);
    await store.update(id, ['running'], { state: 'succeeded', finishedAt: now() });
    root.dispose();

    const reopened = createApprovalRoot({ store, now, onError });
    clock += 29_999;
    expect(await reopened.active('s1')).toBe(true);
    clock += 1;
    expect(await reopened.active('s1')).toBe(false);
    reopened.dispose();
    await store.close();
  });
  it('lets only a trusted host owner decide an owner-only request', async () => {
    const { root } = await setup();
    const { id } = await root.submit(
      request({ description: { title: 'Grant', summary: 'Owner only', ownerOnly: true } }),
    );
    await expect(root.decide(id, 1, 'approve')).rejects.toThrow('owner of this host');
    await expect(root.decide(id, 1, 'approve', undefined, { hostOwner: false })).rejects.toThrow('owner of this host');
    expect((await root.decide(id, 1, 'approve', undefined, { hostOwner: true })).state).toBe('approved');
    const plain = await root.submit(request({ toolCallId: 'call-2' }));
    expect((await root.decide(plain.id, 1, 'deny')).state).toBe('denied');
  });

  it('approves a card that needs a device check only from the route that checked it', async () => {
    const { root } = await setup();
    const description = { title: 'Rules', summary: 'Owner only', ownerOnly: true, verifyDevice: true } as const;
    const { id } = await root.submit(request({ description }));
    await expect(root.decide(id, 1, 'approve', undefined, { hostOwner: true })).rejects.toThrow('device check');
    await expect(root.decide(id, 1, 'approve', undefined, { deviceVerified: true })).rejects.toThrow('owner of this');
    const checked = { hostOwner: true, deviceVerified: true };
    expect((await root.decide(id, 1, 'approve', undefined, checked)).state).toBe('approved');
    const declined = await root.submit(request({ toolCallId: 'call-2', description }));
    expect((await root.decide(declined.id, 1, 'deny', undefined, { hostOwner: true })).state).toBe('denied');
  });

  it('records a request, refuses a stale answer, runs an approved call once, and reports it once', async () => {
    const { root, store, counts } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    expect(counts.at(-1)).toEqual(['s1', 1]);
    const [open] = await root.open('s1');
    expect(open).toMatchObject({ id, state: 'pending', revision: 1 });
    await expect(root.decide(id, 0, 'approve')).rejects.toThrow('already changed');
    await root.decide(id, 1, 'approve');
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(session.run.mock.calls[0]?.[0]).toMatchObject({ id, input: { every: 3600 } });
    expect(session.delivered).toEqual([expect.stringContaining('approved calendar_schedule')]);
    expect(session.delivered[0]).toContain('scheduled');
    expect(counts.at(-1)).toEqual(['s1', 0]);
    await expect(root.decide(id, 2, 'approve')).rejects.toThrow('already changed');
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(session.delivered).toHaveLength(1);
    expect((await store.get(id))?.state).toBe('succeeded');
  });

  it('reports a denial without running anything', async () => {
    const { root } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'deny');
    await root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([expect.stringContaining('Nothing ran.')]);
  });

  it('wakes a dormant session on approve and runs once it attaches with its executor', async () => {
    const revive = vi.fn(async () => 'revived' as const);
    const { root } = await setup(':memory:', {
      isLive: () => false,
      dormant: () => [{ sessionId: 's1' } as never],
      revive,
    });
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await vi.waitFor(() => expect(revive).toHaveBeenCalledWith('s1', { automatic: true }));
    const session = binding();
    session.setReady(false);
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    session.setReady(true);
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
  });

  describe('a parked workflow step session', () => {
    const step = { sessionId: 's1', sessionProvenance: 'workflow', parentSessionId: 'owner' } as never;
    const owner = { sessionId: 'owner' } as never;

    it.each(['approve', 'deny'] as const)(
      'revives its dormant owner on %s, never the step session',
      async (decision) => {
        const revive = vi.fn(async () => 'revived' as const);
        const { root } = await setup(':memory:', { isLive: () => false, dormant: () => [step, owner], revive });
        const { id } = await root.submit(request());
        await root.decide(id, 1, decision);
        await vi.waitFor(() => expect(revive).toHaveBeenCalledExactlyOnceWith('owner', { automatic: true }));
      },
    );

    it('leaves a live owner to resume the step itself', async () => {
      const revive = vi.fn(async () => 'revived' as const);
      const changed = vi.fn();
      const { root, store } = await setup(':memory:', {
        isLive: (sessionId) => sessionId === 'owner',
        dormant: () => [step],
        revive,
      });
      root.onChanged(changed);
      const { id } = await root.submit(request());
      await root.decide(id, 1, 'approve');
      expect(changed).toHaveBeenLastCalledWith('s1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(revive).not.toHaveBeenCalled();
      expect((await store.get(id))?.reason).toBeUndefined();
    });

    it('revives its owner at start for an answer nothing acted on', async () => {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'approval-wake-')), 'approval.sqlite');
      const first = await setup(file);
      const { id } = await first.root.submit(request());
      await first.root.decide(id, 1, 'deny');
      first.root.dispose();
      await first.store.close();

      const revive = vi.fn(async () => 'revived' as const);
      await setup(file, { isLive: () => false, dormant: () => [step, owner], revive });
      await vi.waitFor(() => expect(revive).toHaveBeenCalledExactlyOnceWith('owner', { automatic: true }));
    });
  });

  it('wakes an ordinary dormant session on deny and delivers the refusal once', async () => {
    const revive = vi.fn(async () => 'revived' as const);
    const { root } = await setup(':memory:', {
      isLive: () => false,
      dormant: () => [{ sessionId: 's1' } as never],
      revive,
    });
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'deny', 'Not needed');
    await vi.waitFor(() => expect(revive).toHaveBeenCalledExactlyOnceWith('s1', { automatic: true }));
    const session = binding();
    root.attach('s1', session.value);
    await root.drain('s1');
    await root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([expect.stringContaining('Not needed')]);
  });

  it.each([
    ['a flagged request', request({ description: { title: 'Plan', summary: 'Review', waitForDecision: true } })],
    ['a plan review saved before the flag', request({ operation: { kind: 'tool', name: 'complete_plan' } })],
  ])('wakes a dormant session on deny for %s that ended its turn to wait', async (_label, waiting) => {
    const revive = vi.fn(async () => 'revived' as const);
    const { root } = await setup(':memory:', {
      isLive: () => false,
      dormant: () => [{ sessionId: 's1' } as never],
      revive,
    });
    const { id } = await root.submit(waiting);
    await root.decide(id, 1, 'deny', 'Split step 2');
    await vi.waitFor(() => expect(revive).toHaveBeenCalledExactlyOnceWith('s1', { automatic: true }));
    const session = binding();
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([expect.stringContaining('Split step 2')]);
  });

  it('wakes yielded sessions at start only for undelivered, unquarantined outcomes, never replaying a run', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'approval-yield-')), 'approval.sqlite');
    const first = await setup(file);
    const waiting = (sessionId: string) =>
      request({ sessionId, description: { title: 'Plan', summary: 'Review', waitForDecision: true } });
    await first.root.submit(waiting('pending'));
    const ids: Record<string, string> = {};
    for (const sessionId of ['approved', 'denied', 'running', 'delivered', 'quarantined', 'ordinary']) {
      ids[sessionId] = (
        await first.root.submit(sessionId === 'ordinary' ? request({ sessionId }) : waiting(sessionId))
      ).id;
      await first.root.decide(
        ids[sessionId]!,
        1,
        sessionId === 'approved' || sessionId === 'running' ? 'approve' : 'deny',
      );
    }
    await first.store.update(ids.running!, ['approved'], { state: 'running' });
    await first.store.update(ids.delivered!, ['denied'], { deliveredAt: 1 });
    await first.store.update(ids.quarantined!, ['denied'], { quarantined: true });
    first.root.dispose();
    await first.store.close();

    const revive = vi.fn(async () => 'revived' as const);
    const all = ['pending', 'approved', 'denied', 'running', 'delivered', 'quarantined', 'ordinary'];
    const second = await setup(file, {
      isLive: () => false,
      dormant: () => all.map((sessionId) => ({ sessionId }) as never),
      revive,
    });
    await vi.waitFor(() => expect(revive).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(new Set(revive.mock.calls.map((call) => (call as unknown[])[0]))).toEqual(
      new Set(['approved', 'denied', 'running', 'ordinary']),
    );
    const session = binding();
    second.root.attach('running', session.value);
    await second.root.drain('running');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([expect.stringContaining('not retried')]);
  });

  it('wakes every undelivered approved or denied call at start so each outcome executes once', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'approval-startup-')), 'approval.sqlite');
    const first = await setup(file);
    const approved = await first.root.submit(
      request({ sessionId: 'approved', operation: { kind: 'codemode', name: 'calendar.schedule' } }),
    );
    await first.root.decide(approved.id, 1, 'approve');
    const denied = await first.root.submit(request({ sessionId: 'denied' }));
    await first.root.decide(denied.id, 1, 'deny');
    first.root.dispose();
    await first.store.close();

    const revive = vi.fn(async () => 'revived' as const);
    const second = await setup(file, {
      isLive: () => false,
      dormant: () => [{ sessionId: 'approved' } as never, { sessionId: 'denied' } as never],
      revive,
    });
    await vi.waitFor(() => expect(revive).toHaveBeenCalledTimes(2));
    expect(new Set(revive.mock.calls.map((call) => (call as unknown[])[0]))).toEqual(new Set(['approved', 'denied']));
    const session = binding();
    second.root.attach('approved', session.value);
    await second.root.drain('approved');
    await second.root.drain('approved');
    expect(session.run).toHaveBeenCalledTimes(1);
    const later = binding();
    second.root.attach('denied', later.value);
    await second.root.drain('denied');
    await second.root.drain('denied');
    expect(later.run).not.toHaveBeenCalled();
    expect(later.delivered).toHaveLength(1);
  });

  it('reports durableDormancy only when pending records are persisted, wakeable, and sole owed items', async () => {
    const reports: Array<{ sessionId: string; count: number; options?: { readonly durableDormancy?: boolean } }> = [];
    const noReviveStore = await createApprovalStore({ database: await database(':memory:') });
    const noReviveRoot = createApprovalRoot({
      store: noReviveStore,
      setPendingCount: (sessionId, count, options) => {
        reports.push({ sessionId, count, options });
      },
      onError: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    await noReviveRoot.submit(request({ sessionId: 'no-revive' }));
    expect(reports.at(-1)).toEqual({ sessionId: 'no-revive', count: 1, options: { durableDormancy: false } });
    noReviveRoot.dispose();
    await noReviveStore.close();

    const wakeReports: Array<{ sessionId: string; count: number; options?: { readonly durableDormancy?: boolean } }> =
      [];
    const wakeableStore = await createApprovalStore({ database: await database(':memory:') });
    const wakeableRoot = createApprovalRoot({
      store: wakeableStore,
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 's1' } as never], revive: async () => 'revived' },
      setPendingCount: (sessionId, count, options) => {
        wakeReports.push({ sessionId, count, options });
      },
      onError: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    const first = await wakeableRoot.submit(request({ sessionId: 's1', toolCallId: 'c1' }));
    expect(wakeReports.at(-1)).toEqual({ sessionId: 's1', count: 1, options: { durableDormancy: true } });

    // An undelivered approved record alongside a pending one blocks dormancy.
    await wakeableRoot.submit(request({ sessionId: 's1', toolCallId: 'c2' }));
    await wakeableRoot.decide(first.id, 1, 'approve');
    expect(wakeReports.at(-1)).toEqual({ sessionId: 's1', count: 1, options: { durableDormancy: false } });

    // A private live approval blocks dormancy.
    await wakeableRoot.submit(
      request({ sessionId: 's-live', toolCallId: 'c3', operation: { kind: 'tool', name: 'computer_live_request' } }),
    );
    expect(wakeReports.at(-1)).toEqual({ sessionId: 's-live', count: 1, options: { durableDormancy: false } });
    wakeableRoot.dispose();
    await wakeableStore.close();
  });

  it('revives at most 4 dormant sessions at once at start', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'approval-cap-')), 'approval.sqlite');
    const first = await setup(file);
    const ids = Array.from({ length: 7 }, (_, index) => `s${index}`);
    for (const sessionId of ids) {
      const { id } = await first.root.submit(request({ sessionId }));
      await first.root.decide(id, 1, 'approve');
    }
    first.root.dispose();
    await first.store.close();

    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const revive = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return 'revived' as const;
    });
    await setup(file, { isLive: () => false, dormant: () => ids.map((sessionId) => ({ sessionId }) as never), revive });
    await vi.waitFor(() => expect(revive).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(revive).toHaveBeenCalledTimes(4);
    while (revive.mock.calls.length < 7 || releases.length > 0) {
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(revive).toHaveBeenCalledTimes(7);
    expect(peak).toBe(4);
  });

  it('blocks automatic resume from submission until a yielded outcome is delivered', async () => {
    const { root, store } = await setup();
    expect(await root.blocksAutomaticResume('s1')).toBe(false);
    const ordinary = await root.submit(request({ toolCallId: 'call-0' }));
    expect(await root.blocksAutomaticResume('s1')).toBe(false);
    await root.withdraw('s1', ordinary.id);
    const { id } = await root.submit(request({ operation: { kind: 'tool', name: 'complete_plan' } }));
    expect(await root.blocksAutomaticResume('s1')).toBe(true);
    await root.decide(id, 1, 'approve');
    expect(await root.blocksAutomaticResume('s1')).toBe(true);
    await store.update(id, ['approved'], { state: 'running' });
    expect(await root.blocksAutomaticResume('s1')).toBe(true);
    await store.update(id, ['running'], { state: 'succeeded' });
    expect(await root.blocksAutomaticResume('s1')).toBe(true);
    const session = binding();
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(session.delivered).toHaveLength(1);
    expect(await root.blocksAutomaticResume('s1')).toBe(false);
  });

  it('retries a failed outcome delivery when the agent settles, without running the call again', async () => {
    const errors: unknown[] = [];
    const store = await createApprovalStore({ database: await database(':memory:') });
    const root = createApprovalRoot({ store, onError: (error) => errors.push(error) });
    const session = binding();
    let busy = true;
    session.value.deliver = async (_record, text) => {
      if (busy) throw new Error('agent busy');
      session.delivered.push(text);
    };
    root.attach('s1', session.value);
    const { id } = await root.submit(request({ operation: { kind: 'tool', name: 'complete_plan' } }));
    await root.decide(id, 1, 'approve');
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(errors[0]).toMatchObject({ message: 'agent busy' });
    expect(await root.blocksAutomaticResume('s1')).toBe(true);
    busy = false;
    await root.retryDeliveryIfNeeded('s1');
    expect(session.delivered).toEqual([expect.stringContaining('scheduled')]);
    await root.retryDeliveryIfNeeded('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(session.delivered).toHaveLength(1);
    expect(await root.blocksAutomaticResume('s1')).toBe(false);
  });
  it('marks a call left running by a stopped process interrupted and never replays it', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'po-approval-')), 'approval.sqlite');
    const first = await setup(file);
    const { id } = await first.root.submit(request());
    await first.root.decide(id, 1, 'approve');
    await first.store.update(id, ['approved'], { state: 'running' });
    first.root.dispose();
    await first.store.close();
    const second = await setup(file);
    expect((await second.store.get(id))?.state).toBe('interrupted');
    const session = binding();
    second.root.attach('s1', session.value);
    await second.root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([expect.stringContaining('not retried')]);
  });

  it('lets only the owning session withdraw a pending request, and refuses dismissal without session evidence', async () => {
    const { root } = await setup();
    const { id } = await root.submit(request());
    expect(await root.withdraw('other', id)).toBeUndefined();
    await expect(root.dismiss(id)).rejects.toThrow('session is gone');
    expect((await root.withdraw('s1', id))?.state).toBe('withdrawn');
    expect(await root.open()).toEqual([]);
  });

  it.each(['pending', 'approved'] as const)(
    'dismisses only a gone session’s %s request at its current revision',
    async (state) => {
      const revive = vi.fn(async () => 'not_found' as const);
      const { root, store, counts } = await setup(':memory:', { isLive: () => false, dormant: () => [], revive });
      const { id } = await root.submit(request());
      if (state === 'approved') await store.update(id, ['pending'], { state: 'approved' }, 1);
      const revision = state === 'pending' ? 1 : 2;
      expect((await root.open())[0]).toMatchObject({ id, state, revision, sessionGone: true });
      expect(revive).not.toHaveBeenCalled();
      await expect(root.dismiss(id, revision + 1)).rejects.toThrow('already changed');
      expect((await store.get(id))?.state).toBe(state);
      expect(await root.dismiss(id, revision)).toMatchObject({ state: 'cancelled', revision: revision + 1 });
      expect(counts.at(-1)).toEqual(['s1', 0]);
      await expect(root.dismiss(id, revision)).rejects.toThrow('already changed');
      await expect(root.decide(id, revision, 'approve')).rejects.toThrow('already changed');
      const session = binding();
      root.attach('s1', session.value);
      await root.drain('s1');
      expect(session.run).not.toHaveBeenCalled();
      expect(session.delivered).toEqual([expect.stringContaining('Nothing ran.')]);
    },
  );

  it.each(['live', 'dormant', 'attached', 'unknown', 'uncatalogued'] as const)(
    'does not offer or accept dismissal for a %s session, including a paused approved call',
    async (presence) => {
      const sessions =
        presence === 'unknown'
          ? undefined
          : {
              isLive: () => presence === 'live',
              ...(presence === 'uncatalogued'
                ? {}
                : {
                    dormant: () => (presence === 'dormant' ? [{ sessionId: 's1' } as never] : []),
                  }),
              revive: vi.fn(async () => 'paused' as const),
            };
      const { root, store } = await setup(':memory:', sessions);
      if (presence === 'attached') {
        const session = binding();
        session.setReady(false);
        root.attach('s1', session.value);
      }
      const { id } = await root.submit(request());
      expect((await root.open())[0]).not.toHaveProperty('sessionGone');
      await expect(root.dismiss(id, 1)).rejects.toThrow('session is gone');
      await store.update(id, ['pending'], { state: 'approved', reason: 'The session is paused.' }, 1);
      expect((await root.open())[0]).not.toHaveProperty('sessionGone');
      await expect(root.dismiss(id, 2)).rejects.toThrow('session is gone');
      expect((await store.get(id))?.state).toBe('approved');
    },
  );

  it('names who asks: the assistant and its position, awake or asleep, or the session title', async () => {
    const { root } = await setup(':memory:', {
      isLive: () => true,
      scopes: () => [
        { sessionId: 'awake', name: 'Pipeline review', assistantLabel: 'Mira · Director of Sales' } as never,
        { sessionId: 'plain', name: 'release' } as never,
      ],
      dormant: () => [{ sessionId: 'asleep', name: 'Budget', assistantLabel: 'Noor · Finance' } as never],
      revive: vi.fn(async () => 'not_found' as const),
    });
    for (const sessionId of ['awake', 'plain', 'asleep'])
      await root.submit(request({ sessionId, toolCallId: sessionId }));
    const names = new Map((await root.open()).map(({ sessionId, sessionName }) => [sessionId, sessionName]));
    expect(Object.fromEntries(names)).toEqual({
      awake: 'Mira · Director of Sales',
      plain: 'release',
      asleep: 'Noor · Finance',
    });
  });

  it('reports a failed run and a dismissed call, and refuses an answer to a missing approval', async () => {
    const { root, store } = await setup(':memory:', {
      isLive: () => false,
      dormant: () => [],
      revive: vi.fn(async () => 'not_found' as const),
    });
    const session = binding(
      vi.fn(async () => {
        throw new Error('calendar is down');
      }),
    );
    session.setReady(false);
    root.attach('s1', session.value);
    const failing = await root.submit(request());
    const dismissed = await root.submit(request({ sessionId: 'gone', toolCallId: 'call-2' }));
    await root.decide(failing.id, 1, 'approve');
    await root.dismiss(dismissed.id, 1);
    session.setReady(true);
    await root.drain('s1');
    root.attach('gone', session.value);
    await root.drain('gone');
    expect((await store.get(failing.id))?.state).toBe('failed');
    expect(session.delivered).toHaveLength(2);
    expect(session.delivered).toEqual(
      expect.arrayContaining([
        expect.stringContaining('did not complete: calendar is down'),
        expect.stringContaining('dismissed calendar_schedule'),
      ]),
    );
    await expect(root.decide('missing', 1, 'approve')).rejects.toThrow('no longer here');
  });

  it.each([
    ['a live session still opening', { isLive: (): boolean => true }, 'finish opening'],
    ['a session that is gone', { isLive: (): boolean => false, dormant: () => [] }, 'session is gone'],
    [
      'a paused session',
      { isLive: () => false, dormant: () => [{ sessionId: 's1' }], revive: async () => 'paused' },
      'paused',
    ],
    [
      'a session revive cannot find',
      { isLive: () => false, dormant: () => [{ sessionId: 's1' }], revive: async () => 'not_found' },
      'session is gone',
    ],
  ])('says why an approved call waits for %s', async (_name, sessions, reason) => {
    const { root, store } = await setup(':memory:', sessions as never);
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await vi.waitFor(async () => expect((await store.get(id))?.reason).toContain(reason));
    expect((await store.get(id))?.state).toBe('approved');
  });

  it.each([
    ['a plain value as JSON', async () => ({ id: 7 }), '{"id":7}'],
    ['nothing as null', async () => undefined, 'Result:\nnull'],
    ['a value JSON cannot hold as text', async () => 1n, 'Result:\n1'],
    [
      'a long result cut short',
      async () => ({ content: [{ type: 'text', text: 'x'.repeat(9_000) }] }),
      `${'x'.repeat(8_000)}…`,
    ],
    ['a thrown non-error', async () => Promise.reject('quota'), 'did not complete: quota'],
  ])('reports %s', async (_name, run, expected) => {
    const { root } = await setup();
    const session = binding(vi.fn(run) as never);
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await root.drain('s1');
    expect(session.delivered[0]).toContain(expected);
    if (expected.endsWith('…')) expect(session.delivered[0]).not.toContain('x'.repeat(8_001));
  });

  it('counts what a session is still owed until its outcome is delivered', async () => {
    const { root, store } = await setup();
    const { id } = await root.submit(request());
    const states = async () => (await root.unsettled('s1')).map((record) => record.state);
    expect(await states()).toEqual(['pending']);
    await store.update(id, ['pending'], { state: 'approved' });
    expect(await states()).toEqual(['approved']);
    await store.update(id, ['approved'], { state: 'running' });
    expect(await states()).toEqual(['running']);
    await store.update(id, ['running'], { state: 'succeeded', finishedAt: 1 });
    expect(await states()).toEqual(['succeeded']);
    await store.update(id, ['succeeded'], { deliveredAt: 2 });
    expect(await states()).toEqual([]);
    const withdrawn = await root.submit(request({ toolCallId: 'call-2' }));
    await root.withdraw('s1', withdrawn.id);
    expect(await states()).toEqual([]);
  });

  it('detaches a session only while everything it is owed is undecided', async () => {
    const { root } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    expect(await root.detachIfPending('s1')).toBe(false);
    const first = await root.submit(request());
    const second = await root.submit(request({ toolCallId: 'call-2' }));
    session.setReady(false);
    await root.decide(second.id, 1, 'approve');
    expect(await root.detachIfPending('s1')).toBe(false);
    session.setReady(true);
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(await root.detachIfPending('s1')).toBe(true);
    await root.decide(first.id, 1, 'approve');
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledTimes(2);
  });

  it('keeps the session and runs a decision that lands while it is detaching', async () => {
    const { root, store } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    const list = store.list.bind(store);
    let reads = 0;
    vi.spyOn(store, 'list').mockImplementation(async (filter) => {
      const records = await list(filter);
      if (filter?.states?.includes('running') && ++reads === 1)
        await store.update(id, ['pending'], { state: 'approved' });
      return records;
    });
    expect(await root.detachIfPending('s1')).toBe(false);
    await root.drain('s1');
    expect(session.run).toHaveBeenCalledOnce();
    expect(session.delivered).toHaveLength(1);
  });

  it('abandons undecided and approved calls quietly so nothing runs or reaches the agent', async () => {
    const { root, store, counts } = await setup();
    const pending = await root.submit(request());
    const approved = await root.submit(request({ toolCallId: 'call-2' }));
    await store.update(approved.id, ['pending'], { state: 'approved' });
    const other = await root.submit(request({ sessionId: 's2', toolCallId: 'call-3' }));
    expect(await root.abandon('s1')).toBe(2);
    expect((await store.get(pending.id))?.state).toBe('withdrawn');
    expect((await store.get(approved.id))?.state).toBe('cancelled');
    expect((await store.get(other.id))?.state).toBe('pending');
    expect(await root.unsettled('s1')).toEqual([]);
    expect(counts.at(-1)).toEqual(['s1', 0]);
    const session = binding();
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.delivered).toEqual([]);
    expect(await root.abandon('s1')).toBe(0);
  });

  it('tells listeners which session changed until they unsubscribe', async () => {
    const { root } = await setup();
    const seen: string[] = [];
    const stop = root.onChanged((sessionId) => seen.push(sessionId));
    await root.submit(request());
    stop();
    await root.submit(request({ sessionId: 's2' }));
    expect(seen).toEqual(['s1']);
  });

  it('stops taking requests once disposed', async () => {
    const { root } = await setup();
    root.dispose();
    await expect(root.submit(request())).rejects.toThrow('closed');
  });
});

describe('persisted dormant recovery through global methods', () => {
  it('shows the original pending ID after reopen and Approve alone revives, executes saved args and delivers once', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'po-approval-recovery-')), 'approval.sqlite');
    const first = await setup(file);
    const { id } = await first.root.submit(
      request({
        description: { title: 'Schedule a check', summary: 'Every hour', ownerOnly: true },
        input: { every: 42, token: 'saved-only-on-server' },
      }),
    );
    first.root.dispose();
    await first.store.close();
    const revive = vi.fn(async () => 'revived' as const);
    const second = await setup(file, { isLive: () => false, dormant: () => [{ sessionId: 's1' } as never], revive });
    const handler = (method: ReturnType<typeof createApprovalSnapshotMethod>) => {
      let run!: (input: never, caller: { hostOwner?: boolean }) => Promise<unknown>;
      method.register({
        registerMethod: (_definition: unknown, fn: typeof run) => {
          run = fn;
        },
      } as never);
      return (input: never, caller: { hostOwner?: boolean } = {}) => run(input, caller);
    };
    try {
      const snapshot = await handler(createApprovalSnapshotMethod(second.root))({ offset: 0 } as never);
      expect(snapshot).toMatchObject({ cards: [{ id, sessionId: 's1', state: 'pending', revision: 1 }] });
      expect(JSON.stringify(snapshot)).not.toContain('saved-only-on-server');
      expect(revive).not.toHaveBeenCalled();
      const decide = handler(createApprovalGlobalDecideMethod(second.root));
      const decision = { sessionId: 's1', id, revision: 1, decision: 'approve' } as never;
      expect(await decide(decision, { hostOwner: false })).toMatchObject({ ok: false });
      expect(revive).not.toHaveBeenCalled();
      expect(await decide(decision, { hostOwner: true })).toEqual({ ok: true });
      await vi.waitFor(() => expect(revive).toHaveBeenCalledExactlyOnceWith('s1', { automatic: true }));
      const session = binding();
      second.root.attach('s1', session.value);
      await second.root.drain('s1');
      await second.root.drain('s1');
      expect(session.run).toHaveBeenCalledOnce();
      expect(session.run.mock.calls[0]?.[0]).toMatchObject({ id, input: { every: 42, token: 'saved-only-on-server' } });
      expect(session.delivered).toHaveLength(1);
      expect(await handler(createApprovalSnapshotMethod(second.root))({ offset: 0 } as never)).toEqual({
        cards: [],
        nextOffset: null,
      });
    } finally {
      second.root.dispose();
      await second.store.close();
    }
  });
});

describe('denial feedback', () => {
  it('delivers a plain denial without feedback and tells the agent not to retry unchanged', async () => {
    const { root, store } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'deny', '   ');
    await root.drain('s1');
    expect((await store.get(id))?.feedback).toBeUndefined();
    expect(session.delivered[0]).toContain('Nothing ran.');
    expect(session.delivered[0]).toContain('Do not retry the same call unchanged unless the person asks');
    expect(session.delivered[0]).not.toContain('feedback');
  });

  it('trims feedback, stores it with the denial, and labels it in the delivered text', async () => {
    const { root, store } = await setup();
    const session = binding();
    root.attach('s1', session.value);
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'deny', '  Use a softer tone.\nKeep it short.  ');
    await root.drain('s1');
    expect((await store.get(id))?.feedback).toBe('Use a softer tone.\nKeep it short.');
    const text = session.delivered[0]!;
    expect(text).toContain("The person's feedback:\nUse a softer tone.\nKeep it short.\nEnd of the person's feedback.");
    expect(text).toContain('submit the revised version for approval again');
    expect(text).toContain('does not approve anything');
    expect(text).not.toContain('—');
    expect(session.run).not.toHaveBeenCalled();
  });

  it('refuses oversize feedback and feedback with an approval, leaving the request pending', async () => {
    const { root, store } = await setup();
    const { id } = await root.submit(request());
    await expect(root.decide(id, 1, 'deny', 'x'.repeat(2001))).rejects.toThrow('too long');
    await expect(root.decide(id, 1, 'approve', 'looks fine')).rejects.toThrow('only come with a denial');
    expect((await store.get(id))?.state).toBe('pending');
    await root.decide(id, 1, 'deny', 'x'.repeat(2000));
    expect((await store.get(id))?.feedback).toHaveLength(2000);
  });

  it('accepts blank feedback with an approval as absent', async () => {
    const { root, store } = await setup();
    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve', '  ');
    expect((await store.get(id))?.state).toBe('approved');
  });

  it('keeps feedback across a reopen and lets a stale answer neither deny nor overwrite it', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'po-approval-feedback-')), 'approval.sqlite');
    const first = await setup(file);
    const { id } = await first.root.submit(request());
    await first.root.decide(id, 1, 'deny', 'first note');
    await expect(first.root.decide(id, 1, 'deny', 'second note')).rejects.toThrow('already changed');
    await expect(first.root.decide(id, 2, 'deny', 'third note')).rejects.toThrow('already changed');
    first.root.dispose();
    await first.store.close();
    const second = await setup(file);
    try {
      expect((await second.store.get(id))?.feedback).toBe('first note');
    } finally {
      second.root.dispose();
      await second.store.close();
    }
  });

  it('clears a stale waiting reason on running and succeeded while keeping real failure and interruption reasons', async () => {
    const { root, store } = await setup(':memory:', { isLive: () => true });
    const okReq = await root.submit(request({ toolCallId: 'call-ok' }));
    await root.decide(okReq.id, 1, 'approve');
    await vi.waitFor(async () =>
      expect((await store.get(okReq.id))?.reason).toBe('Waiting for the session to finish opening.'),
    );

    let runningReason: string | undefined = 'not-checked';
    const session = binding(
      vi.fn(async (record: unknown) => {
        runningReason = (await store.get((record as { id: string }).id))?.reason;
        return { content: [{ type: 'text', text: 'ok' }] };
      }),
    );
    root.attach('s1', session.value);
    await root.drain('s1');
    expect(runningReason).toBeUndefined();
    expect(await store.get(okReq.id)).toMatchObject({ state: 'succeeded' });
    expect((await store.get(okReq.id))?.reason).toBeUndefined();

    const failReq = await root.submit(request({ toolCallId: 'call-fail' }));
    const failSession = binding(vi.fn(async () => Promise.reject(new Error('disk full'))));
    root.attach('s1', failSession.value);
    await root.decide(failReq.id, 1, 'approve');
    await root.drain('s1');
    expect(await store.get(failReq.id)).toMatchObject({ state: 'failed', reason: 'disk full' });

    const interruptReq = await root.submit(request({ toolCallId: 'call-interrupt' }));
    let rejectRun!: (error: Error) => void;
    let started!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const interruptSession = binding(
      vi.fn(
        (_record: unknown, signal: AbortSignal) =>
          new Promise<{ content: { type: string; text: string }[] }>((_resolve, reject) => {
            rejectRun = reject;
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            started();
          }),
      ),
    );
    root.attach('s1', interruptSession.value);
    await root.decide(interruptReq.id, 1, 'approve');
    await runStarted;
    interruptSession.controller.abort();
    rejectRun(new Error('aborted'));
    await root.drain('s1');
    expect(await store.get(interruptReq.id)).toMatchObject({
      state: 'interrupted',
      reason: expect.stringContaining('session closed while this was running'),
    });
  });

  it('marks an aborted execution as interrupted even when the executor resolves instead of rejecting', async () => {
    const { root, store } = await setup();
    const controller = new AbortController();
    let releaseRun!: (value: unknown) => void;
    const runStarted = new Promise<void>((resolve) => {
      root.attach('s1', {
        ready: () => true,
        run: () => {
          resolve();
          return new Promise((res) => {
            releaseRun = res;
          });
        },
        deliver: async () => {},
        signal: controller.signal,
      });
    });

    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await runStarted;

    controller.abort();
    releaseRun({ cancelled: true });
    await root.quiesce();

    expect(await store.get(id)).toMatchObject({
      state: 'interrupted',
      reason: expect.stringContaining('session closed while this was running'),
    });
  });

  it('waits in quiesce for in-flight outcome delivery to record deliveredAt before resolving', async () => {
    const { root, store } = await setup();
    let releaseDeliver!: () => void;
    const deliverStarted = new Promise<void>((resolve) => {
      root.attach('s1', {
        ready: () => true,
        run: async () => ({ content: [{ type: 'text', text: 'done' }] }),
        deliver: () => {
          resolve();
          return new Promise<void>((res) => {
            releaseDeliver = res;
          });
        },
        signal: new AbortController().signal,
      });
    });

    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await deliverStarted;

    let quiesced = false;
    const quiescing = root.quiesce().then(() => {
      quiesced = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(quiesced).toBe(false);

    releaseDeliver();
    await quiescing;
    expect(quiesced).toBe(true);
    expect((await store.get(id))?.deliveredAt).toBeDefined();
  });

  it('blocks late store writes when a hung executor resolves after disposal', async () => {
    const { root, store } = await setup();
    let releaseHungRun!: (value: unknown) => void;
    const runStarted = new Promise<void>((resolve) => {
      root.attach('s1', {
        ready: () => true,
        run: () => {
          resolve();
          return new Promise((res) => {
            releaseHungRun = res;
          });
        },
        deliver: async () => {},
        signal: new AbortController().signal,
      });
    });

    const { id } = await root.submit(request());
    await root.decide(id, 1, 'approve');
    await runStarted;

    const updateSpy = vi.spyOn(store, 'update');
    root.dispose();

    // Releasing the hung executor after disposal must never write false success to the closed store.
    releaseHungRun({ text: 'late result' });
    await Promise.resolve();
    await Promise.resolve();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await store.get(id)).toMatchObject({ state: 'running' });
  });

  it('keeps the verbatim content of a description through the store and open list', async () => {
    const { root, store } = await setup();
    const description = { title: 'Type text', summary: 'Into the form', content: '  exact\n text  ' };
    const { id } = await root.submit(request({ description }));
    expect((await store.get(id))?.description).toEqual(description);
    expect((await root.open('s1'))[0]?.description.content).toBe('  exact\n text  ');
  });
});

describe('approval root actor authority', () => {
  it('checks current membership and session permission before showing evidence or deciding', async () => {
    const store = await createApprovalStore({ database: await database(':memory:') });
    const actor = { kind: 'member', issuer: 'team', subject: 'reviewer' } as const;
    const isActorCurrent = vi.fn(() => false);
    const canInteract = vi.fn(() => false);
    const onTelemetry = vi.fn();
    const root = createApprovalRoot({
      store,
      isActorCurrent,
      canInteract,
      onTelemetry,
      readSessionArtifact: async () => new TextEncoder().encode('proof'),
      onError: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    try {
      const { id } = await root.submit(
        request({
          description: { title: 'Review', summary: 'Verify', artifacts: [{ path: 'proof.txt', label: 'Proof' }] },
        }),
      );
      await expect(root.readPinnedEvidence('s1', id, 1, 0)).rejects.toThrow('Authentication is required');
      await expect(root.readPinnedEvidence('s1', id, 1, 0, { actor })).rejects.toThrow('no longer on this team');
      await expect(root.decide(id, 1, 'deny', undefined, { actor })).rejects.toThrow('no longer on this team');
      expect(canInteract).not.toHaveBeenCalled();
      isActorCurrent.mockReturnValue(true);
      await expect(root.readPinnedEvidence('s1', id, 1, 0, { actor })).rejects.toThrow('permission to inspect');
      await expect(root.decide(id, 1, 'deny', undefined, { actor })).rejects.toThrow('permission to decide');
      expect(canInteract).toHaveBeenCalledWith(actor, 's1');
      await expect(
        root.decide(id, 1, 'deny', undefined, { actor, channel: 'voice', recheck: async () => true }),
      ).rejects.toThrow('app');
      expect(onTelemetry).toHaveBeenCalledWith('po_approval.voice_stale_rejected', {
        approvalId: id,
        reason: 'app_only',
      });
      expect(await store.get(id)).toMatchObject({ state: 'pending', revision: 1 });
      canInteract.mockReturnValue(true);
      await expect(root.readPinnedEvidence('s1', id, 1, 0, { actor })).resolves.toMatchObject({ content: 'proof' });
      await expect(root.decide(id, 99, 'deny', undefined, { actor: { ...actor, orgIncarnation: 2 } })).rejects.toThrow(
        'already changed',
      );
      expect(await store.get(id)).toMatchObject({ state: 'pending', revision: 1 });
      await expect(root.decide(id, 1, 'deny', 'Hold', { actor })).resolves.toMatchObject({
        state: 'denied',
        decidedBy: 'member:team\0reviewer',
        feedback: 'Hold',
      });
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('abandonIds withdraws only the listed approval IDs and preserves unrelated approvals on the same session', async () => {
    const { store, root } = await setup();
    try {
      const first = await root.submit(request({ sessionId: 's-shared', toolCallId: 'call-1' }));
      const second = await root.submit(request({ sessionId: 's-shared', toolCallId: 'call-2' }));

      const count = await root.abandonIds([first.id]);
      expect(count).toBe(1);
      expect((await store.get(first.id))?.state).toBe('withdrawn');
      expect((await store.get(second.id))?.state).toBe('pending');
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('rejects voice decisions for ask tool, codemode, grant, and escalation while preserving app authority', async () => {
    const store = await createApprovalStore({ database: await database() });
    const onTelemetry = vi.fn();
    const root = createApprovalRoot({
      store,
      onTelemetry,
      onError: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    const hostActor = { kind: 'host' as const };
    const memberActor = { kind: 'member' as const, issuer: 'team', subject: 'reviewer', orgIncarnation: 2 };
    try {
      const cases = [
        { operation: { kind: 'tool' as const, name: 'send' }, requirement: 'ask' as const },
        { operation: { kind: 'codemode' as const, name: 'run' }, requirement: 'ask' as const },
        { operation: { kind: 'grant' as const, name: 'browser.click' }, requirement: 'ask' as const },
        { operation: { kind: 'escalation' as const, name: 'escalate' }, requirement: 'human' as const },
      ];
      for (const [index, entry] of cases.entries()) {
        const { id } = await root.submit(
          request({
            toolCallId: `voice-case-${index}`,
            operation: entry.operation,
            requirement: entry.requirement,
          }),
        );
        const recheck = vi.fn(async () => true);
        for (const decision of ['approve', 'deny'] as const) {
          for (const actor of [hostActor, memberActor, undefined]) {
            await expect(
              root.decide(id, 1, decision, undefined, {
                actor,
                hostOwner: actor?.kind === 'host',
                channel: 'voice',
                recheck,
              }),
            ).rejects.toThrow('app');
          }
        }
        expect(recheck).not.toHaveBeenCalled();
        expect(onTelemetry).toHaveBeenCalledWith('po_approval.voice_stale_rejected', {
          approvalId: id,
          reason: 'app_only',
        });
        expect(await store.get(id)).toMatchObject({ state: 'pending', revision: 1 });
        expect((await root.open('s1')).some((item) => item.id === id && item.state === 'pending')).toBe(true);
        await expect(root.decide(id, 1, 'deny', undefined, { hostOwner: true, channel: 'web' })).resolves.toMatchObject(
          {
            state: 'denied',
            decidedChannel: 'web',
          },
        );
      }
    } finally {
      root.dispose();
      await store.close();
    }
  });
});
