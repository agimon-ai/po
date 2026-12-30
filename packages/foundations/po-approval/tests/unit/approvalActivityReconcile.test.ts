import { afterEach, describe, expect, it, vi } from 'vitest';

import { reconcileChannelCards } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalReconcile';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

const card = (id: string, revision = 1): ApprovalCardWire => ({
  id,
  revision,
  state: 'pending',
  title: 'Review ' + id,
  summary: '',
  toolCallId: 'call-' + id,
  operation: { kind: 'tool', name: 'send' },
  requirement: 'human',
});

type Snapshot = { cards: (ApprovalCardWire & { sessionId: string })[]; nextOffset: null };

/** A host whose snapshot replies resolve only when the test says so. */
function deferredHost() {
  const pending: ((reply: Snapshot) => void)[] = [];
  const invoke = vi.fn((call: { method: string }) => {
    if (call.method === 'snapshot') return new Promise<Snapshot>((resolve) => pending.push(resolve));
    return Promise.resolve({ ok: true });
  });
  return {
    invoke,
    snapshots: () => invoke.mock.calls.filter(([call]) => call.method === 'snapshot').length,
    async reply(cards: (ApprovalCardWire & { sessionId: string })[]) {
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
      pending.shift()!({ cards, nextOffset: null });
    },
  };
}

const ids = (cards: readonly ApprovalCardWire[]) => cards.map(({ id }) => id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('reconcileChannelCards', () => {
  it('replaces the list when nothing is left out', () => {
    const incoming = [card('a', 2), card('b')];
    expect(reconcileChannelCards([card('a')], incoming)).toEqual({ approvals: incoming, shrank: false });
  });

  it('keeps cards a shrinking frame left out and the newer revision of each card', () => {
    expect(reconcileChannelCards([card('a', 3), card('b')], [card('a', 2), card('c')])).toEqual({
      approvals: [card('a', 3), card('b'), card('c')],
      shrank: true,
    });
    expect(reconcileChannelCards([card('a')], [])).toEqual({ approvals: [card('a')], shrank: true });
  });
});

describe.each([
  ['web', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore')],
  ['native', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native')],
] as const)('%s snapshot and channel reconciliation', (_platform, load) => {
  let stop: (() => void) | undefined;
  afterEach(async () => {
    stop?.();
    stop = undefined;
    (await load()).approvalActivity.reset();
  });

  it('keeps a snapshot card when the channel sends an empty frame, then settles through a fresh snapshot', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const host = deferredHost();
    stop = client.startApprovalRuntime({
      invokeServerMethod: host.invoke,
      onHubConnected: () => () => undefined,
    } as never);
    await host.reply([{ ...card('a'), sessionId: 's1' }]);
    await vi.waitFor(() => expect(client.approvalActivitySource.isActive('s1')).toBe(true));
    const before = host.snapshots();

    client.approvalActivityChannel.apply('s1', { approvals: [] });
    expect(ids(client.approvalActivity.select(client.approvalActivity.store.state, 's1').approvals)).toEqual(['a']);
    expect(client.approvalActivitySource.isActive('s1')).toBe(true);
    await vi.waitFor(() => expect(host.snapshots()).toBe(before + 1));

    await host.reply([]);
    await vi.waitFor(() => expect(client.approvalActivitySource.isActive('s1')).toBe(false));
  });

  it('never applies a snapshot fetched across an answer, and settles with a follow-up pass', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const host = deferredHost();
    stop = client.startApprovalRuntime({
      invokeServerMethod: host.invoke,
      onHubConnected: () => () => undefined,
    } as never);
    await host.reply([{ ...card('a'), sessionId: 's1' }]);
    await vi.waitFor(() => expect(client.approvalActivitySource.isActive('s1')).toBe(true));

    const inFlight = client.refreshApprovals();
    await vi.waitFor(() => expect(host.snapshots()).toBe(2));
    await client.answerApproval('s1', 'a', 'decide', { revision: 1, decision: 'approve' }, { optimistic: false });
    const decided = client.approvalActivity.select(client.approvalActivity.store.state, 's1').approvals;

    // The stale pass still lists the card; it must not overwrite the store.
    await host.reply([{ ...card('a'), sessionId: 's1' }]);
    await settle();
    expect(client.approvalActivity.select(client.approvalActivity.store.state, 's1').approvals).toBe(decided);

    await vi.waitFor(() => expect(host.snapshots()).toBe(3));
    await host.reply([]);
    await inFlight;
    await vi.waitFor(() =>
      expect(client.approvalActivity.select(client.approvalActivity.store.state, 's1').approvals).toEqual([]),
    );
    expect(client.approvalActivitySource.isActive('s1')).toBe(false);
  });

  it('keeps a card the channel delivered while an older snapshot was in flight', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const host = deferredHost();
    stop = client.startApprovalRuntime({
      invokeServerMethod: host.invoke,
      onHubConnected: () => () => undefined,
    } as never);
    await vi.waitFor(() => expect(host.snapshots()).toBe(1));
    client.approvalActivityChannel.apply('s1', { approvals: [card('new')] });
    await host.reply([]);
    await settle();
    expect(client.approvalActivitySource.isActive('s1')).toBe(true);
    await host.reply([{ ...card('new'), sessionId: 's1' }]);
    await settle();
    expect(ids(client.approvalActivity.select(client.approvalActivity.store.state, 's1').approvals)).toEqual(['new']);
  });
});

describe('web channel-only sessions keep channel replace semantics', () => {
  afterEach(async () => {
    (
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore')
    ).approvalActivity.reset();
  });

  it('applies an empty frame directly on a session-scoped page', async () => {
    const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore');
    const stop = client.startApprovalRuntime({
      hostMethods: false,
      invokeServerMethod: vi.fn(),
      onHubConnected: () => () => undefined,
    } as never);
    try {
      client.approvalActivityChannel.apply('s1', { approvals: [card('a')] });
      expect(client.approvalActivitySource.isActive('s1')).toBe(true);
      client.approvalActivityChannel.apply('s1', { approvals: [] });
      expect(client.approvalActivitySource.isActive('s1')).toBe(false);
    } finally {
      stop();
    }
  });

  it("applies an empty frame directly for another host's session", async () => {
    const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore');
    const host = deferredHost();
    const stop = client.startApprovalRuntime({
      invokeServerMethod: host.invoke,
      onHubConnected: () => () => undefined,
    } as never);
    const remote = '01234567-89ab-cdef-0123-456789abcdef/s1';
    try {
      client.approvalActivityChannel.apply(remote, { approvals: [card('a')] });
      expect(client.approvalActivitySource.isActive(remote)).toBe(true);
      client.approvalActivityChannel.apply(remote, { approvals: [] });
      expect(client.approvalActivitySource.isActive(remote)).toBe(false);
      expect(host.snapshots()).toBe(1);
    } finally {
      stop();
    }
  });
});

describe('native multi-computer isolation', () => {
  it("never clears another computer's cards when one computer refreshes or sends an empty frame", async () => {
    const client =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
    client.approvalActivity.reset();
    const runtime = (prefix: string, cards: (ApprovalCardWire & { sessionId: string })[]) => ({
      invokeServerMethod: vi.fn(async (call: { method: string }) =>
        call.method === 'snapshot' ? { cards, nextOffset: null } : { ok: true },
      ),
      onHubConnected: () => () => undefined,
      qualifySessionId: (id: string) => prefix + '/' + id,
      localSessionId: (id: string) => {
        if (!id.startsWith(prefix + '/')) throw new Error('The identifier belongs to another host.');
        return id.slice(prefix.length + 1);
      },
    });
    const a = runtime('a', []);
    const b = runtime('b', [{ ...card('x'), sessionId: 's' }]);
    const stops = [client.startApprovalRuntime(a as never), client.startApprovalRuntime(b as never)];
    try {
      await client.refreshApprovals();
      expect(client.approvalActivitySource.isActive('b/s')).toBe(true);
      client.approvalActivityChannel.apply('a/s', { approvals: [] });
      await client.refreshApprovals();
      expect(client.approvalActivitySource.isActive('b/s')).toBe(true);
      expect(client.polledHomeApprovals().map(({ sessionId }) => sessionId)).toEqual(['b/s']);
    } finally {
      for (const stopRuntime of stops) stopRuntime();
      client.approvalActivity.reset();
    }
  });
});
