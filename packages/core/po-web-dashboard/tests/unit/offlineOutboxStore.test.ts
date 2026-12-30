import { PoProtocolError } from '@agimon-ai/po-core/sessionProtocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  replaceOutboxItem,
  undoOutboxReplacement,
  MAX_INACTIVE_OUTBOX_ROOMS,
  setOutboxRoom,
  verifiedOutboxDestination,
  setOutboxAccount,
  bindSessionDelivery,
  cancelOutboxItem,
  configureOfflineOutboxStorage,
  drainSessionOutbox,
  enqueueOfflinePrompt,
  offlineOutboxStore,
  pauseRevokedOutbox,
  purgeAllOutbox,
  purgeOutboxForAuthority,
  setOfflineOutboxDrainEnabled,
  type OutboxItem,
  type OutboxStorageAdapter,
  type SessionDeliveryClient,
} from '../../src/web/stores/offlineOutboxStore';

function createMemoryStorage(
  initial: OutboxItem[] = [],
): OutboxStorageAdapter & { items: OutboxItem[]; failNextSave: boolean } {
  const state = {
    items: [...initial],
    failNextSave: false,
    load: async () => [...state.items],
    save: async (next: readonly OutboxItem[]) => {
      if (state.failNextSave) {
        state.failNextSave = false;
        throw new Error('QuotaExceededError');
      }
      state.items = [...next];
    },
  };
  return state;
}

describe('offlineOutboxStore', () => {
  beforeEach(async () => {
    setOfflineOutboxDrainEnabled(true);
    await configureOfflineOutboxStorage(undefined);
    await purgeAllOutbox();
    for (const host of ['host-a', 'host-b', 'host-c']) setOutboxAccount(host, { userId: 'person', orgId: null });
  });

  it('restores the exact FIFO envelope and empty draft, rejecting later edits', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    setOutboxRoom('host-a', 's1', null, 1, 1);
    for (const message of ['first', 'second']) {
      await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message });
    }
    const original = [...storage.items];
    const id = original[0].clientRequestId;
    let draft = '';
    let revision = 0;
    const composer = {
      read: () => ({ draft, revision }),
      commit(value: string) {
        draft = value;
        revision++;
      },
    };
    storage.failNextSave = true;
    await expect(replaceOutboxItem(id, composer)).rejects.toThrow('Quota');
    expect(draft).toBe('');
    const record = await replaceOutboxItem(id, composer);
    if (!record) throw new Error('Expected replacement');
    expect(draft).toBe('first');
    expect(await undoOutboxReplacement(record, composer)).toBe(true);
    expect(draft).toBe('');
    expect(storage.items).toEqual(original);
    const again = await replaceOutboxItem(id, composer);
    if (!again) throw new Error('Expected another replacement');
    composer.commit('intervening edit');
    expect(await undoOutboxReplacement(again, composer)).toBe(false);
    expect(draft).toBe('intervening edit');
    expect(storage.items).toEqual(original.slice(1));
  });

  it('rechecks the actor epoch after lazy sidecar preparation before submitting', async () => {
    let epoch = 1;
    setOutboxAccount('host-a', { userId: 'person', orgId: null }, () => epoch);
    setOutboxRoom('host-a', 's1', 'w', 1, 1);
    await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message: 'do not send' });
    const client: SessionDeliveryClient = {
      prepare: async () => {
        epoch++;
        return client;
      },
      submit: vi.fn(),
      lookupReceipt: vi.fn(),
    };
    const release = bindSessionDelivery('s1', 'host-a', client, () => true);
    await drainSessionOutbox('host-a', 's1');
    expect(epoch).toBe(2);
    expect(client.submit).not.toHaveBeenCalled();
    release();
  });

  it.each(['focus', 'pause/resume', 'rebind', 'room'])('blocks stale preparation after %s changes', async (change) => {
    let focused = true;
    setOutboxRoom('host-a', 's1', 'w', 1, 1);
    await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message: 'hold' });
    const client: SessionDeliveryClient = {
      prepare: vi.fn(async () => {
        if (change === 'focus') focused = false;
        if (change === 'pause/resume') {
          setOfflineOutboxDrainEnabled(false);
          setOfflineOutboxDrainEnabled(true);
        }
        if (change === 'rebind') bindSessionDelivery('s1', 'host-a', client, () => true);
        if (change === 'room') setOutboxRoom('host-a', 's1', 'w', 2, 1);
        return client;
      }),
      submit: vi.fn(),
      lookupReceipt: vi.fn(),
    };
    bindSessionDelivery('s1', 'host-a', client, () => focused);
    await drainSessionOutbox('host-a', 's1');
    expect(client.prepare).toHaveBeenCalledOnce();
    expect(client.submit).not.toHaveBeenCalled();
    expect(client.lookupReceipt).not.toHaveBeenCalled();
    expect(offlineOutboxStore.state[0]?.status).toBe('uncertain');
  });

  it('reconciles a stale submit failure instead of applying it after focus loss', async () => {
    let focused = true;
    await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message: 'hold' });
    const client: SessionDeliveryClient = {
      submit: async () => {
        focused = false;
        throw new PoProtocolError({ code: 'not_found', message: 'stale sidecar' });
      },
      lookupReceipt: vi.fn().mockResolvedValue({ status: 'admitted' }),
    };
    bindSessionDelivery('s1', 'host-a', client, () => focused);
    await drainSessionOutbox('host-a', 's1');
    expect(offlineOutboxStore.state[0]?.status).toBe('uncertain');
    focused = true;
    await drainSessionOutbox('host-a', 's1');
    expect(client.lookupReceipt).toHaveBeenCalledOnce();
    expect(offlineOutboxStore.state).toHaveLength(0);
  });

  it('preserves draft on storage quota failure and rejects slash commands', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    storage.failNextSave = true;

    const failed = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'Keep this draft',
    });
    expect(failed.ok).toBe(false);
    expect(offlineOutboxStore.state).toHaveLength(0);

    const slash = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: '/compact',
    });
    expect(slash.ok).toBe(false);
    expect(offlineOutboxStore.state).toHaveLength(0);
  });

  it('quarantines an in-flight receipt across wake, rebinding and reload without affecting other sessions', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    for (const sessionId of ['s1', 's2'])
      await enqueueOfflinePrompt({ authority: 'host-a', sessionId, message: sessionId });
    const client: SessionDeliveryClient = {
      submit: vi.fn().mockRejectedValue(new Error('dropped')),
      lookupReceipt: vi.fn(async () => {
        await pauseRevokedOutbox('host-a', 's1');
        return { status: 'not_seen' as const };
      }),
    };
    const release = bindSessionDelivery('s1', 'host-a', client, () => true);
    await drainSessionOutbox('host-a', 's1');
    await drainSessionOutbox('host-a', 's1');
    release();
    expect(client.lookupReceipt).toHaveBeenCalledOnce();
    await configureOfflineOutboxStorage(storage);
    const stop = bindSessionDelivery('s1', 'host-a', client, () => true);
    setOfflineOutboxDrainEnabled(true);
    await drainSessionOutbox('host-a', 's1');
    stop();
    expect(client.submit).toHaveBeenCalledOnce();
    expect(client.lookupReceipt).toHaveBeenCalledOnce();
    expect(offlineOutboxStore.state).toMatchObject([
      { status: 'paused', pauseReason: 'revoked' },
      { status: 'queued' },
    ]);
  });

  it('recovers from dropped reply after commit using lookupReceipt before any retry', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    const queued = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'Run migration',
      clientRequestId: '01966acf-0000-7000-8000-000000000000',
    });
    expect(queued.ok).toBe(true);

    // First attempt commits on server, then reply drops.
    const client: SessionDeliveryClient = {
      submit: vi.fn().mockRejectedValueOnce(new Error('socket dropped')),
      lookupReceipt: vi.fn().mockResolvedValueOnce({
        status: 'admitted',
        receiptId: 'rcpt-1',
        admittedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    };

    const unbind = bindSessionDelivery('s1', 'host-a', client, () => true);
    await vi.waitFor(() => expect(offlineOutboxStore.state[0]?.status).toBe('uncertain'));
    expect(client.submit).toHaveBeenCalledTimes(1);
    expect(client.lookupReceipt).not.toHaveBeenCalled();

    // Reconnect drain checks lookupReceipt first and removes without re-submitting.
    await drainSessionOutbox('host-a', 's1');
    expect(client.lookupReceipt).toHaveBeenCalledTimes(1);
    expect(client.submit).toHaveBeenCalledTimes(1);
    expect(offlineOutboxStore.state).toHaveLength(0);
    unbind();
  });

  it.each([
    [new Error('lost reply'), { status: 'uncertain' }],
    [new PoProtocolError({ code: 'unauthorized', message: 'expired' }), { status: 'paused', pauseReason: 'reauth' }],
  ] as const)('never replays after a failed receipt lookup: %s', async (error, expected) => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message: 'Check logs' });
    const client = {
      submit: vi.fn().mockRejectedValue(new Error('lost')),
      lookupReceipt: vi.fn().mockRejectedValue(error),
    };
    const release = bindSessionDelivery('s1', 'host-a', client, () => true);
    try {
      await drainSessionOutbox('host-a', 's1');
      await drainSessionOutbox('host-a', 's1');
      expect(client.lookupReceipt).toHaveBeenCalledOnce();
      expect(client.submit).toHaveBeenCalledOnce();
      expect(storage.items[0]).toMatchObject({ ...expected, dispatchedOnce: true });
    } finally {
      release();
    }
  });

  it('normalizes draining items to uncertain after restart and retries only when lookupReceipt says not_seen', async () => {
    const now = Date.now();
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'Check logs',
      clientRequestId: '01966acf-0000-7000-8000-000000000001',
    });
    storage.items[0] = { ...storage.items[0]!, status: 'draining', dispatchedOnce: true, deliveryState: 'reconciling' };
    await configureOfflineOutboxStorage(storage);
    expect(offlineOutboxStore.state[0]?.status).toBe('uncertain');

    const client: SessionDeliveryClient = {
      lookupReceipt: vi.fn().mockResolvedValueOnce({ status: 'not_seen' }),
      submit: vi.fn().mockResolvedValueOnce({
        status: 'admitted',
        receiptId: 'rcpt-2',
        admittedAt: now,
        expiresAt: now + 60_000,
      }),
    };
    const unbind = bindSessionDelivery('s1', 'host-a', client, () => true);
    await vi.waitFor(() => expect(offlineOutboxStore.state).toHaveLength(0));
    expect(client.lookupReceipt).toHaveBeenCalledTimes(1);
    expect(client.submit).toHaveBeenCalledTimes(1);
    expect(client.submit).toHaveBeenCalledWith(
      expect.objectContaining({ clientRequestId: '01966acf-0000-7000-8000-000000000001' }),
    );
    unbind();
  });

  it('enforces single FIFO drain, wrong-host isolation, pause on unsupported/revoked/conflict, and rollback switch', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'same text',
      clientRequestId: '01966acf-0000-7000-8000-000000000002',
    });
    await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'same text',
      clientRequestId: '01966acf-0000-7000-8000-000000000003',
    });
    await enqueueOfflinePrompt({
      authority: 'host-b',
      sessionId: 's1',
      message: 'other host',
      clientRequestId: '01966acf-0000-7000-8000-000000000004',
    });

    // Rollback switch disables draining without deleting pending items.
    setOfflineOutboxDrainEnabled(false);
    const clientA: SessionDeliveryClient = {
      submit: vi.fn(async (req) => ({
        status: 'admitted' as const,
        receiptId: `r-${req.clientRequestId}`,
        admittedAt: Date.now(),
        expiresAt: req.expiresAt,
      })),
      lookupReceipt: vi.fn(),
    };
    const unbindA = bindSessionDelivery('s1', 'host-a', clientA, () => true);
    await drainSessionOutbox('host-a', 's1');
    expect(clientA.submit).not.toHaveBeenCalled();
    expect(offlineOutboxStore.state).toHaveLength(3);

    // Re-enable drain: concurrent drains submit each host-a item once; host-b item is untouched.
    setOfflineOutboxDrainEnabled(true);
    await Promise.all([drainSessionOutbox('host-a', 's1'), drainSessionOutbox('host-a', 's1')]);
    expect(clientA.submit).toHaveBeenCalledTimes(2);
    expect(offlineOutboxStore.state.map((i) => i.clientRequestId)).toEqual(['01966acf-0000-7000-8000-000000000004']);
    unbindA();

    // Unsupported (not_found) pauses host-b item without falling back.
    const legacyClientB: SessionDeliveryClient = {
      submit: vi.fn().mockRejectedValueOnce(new PoProtocolError({ code: 'not_found', message: 'unknown contract' })),
      lookupReceipt: vi.fn(),
    };
    const unbindB = bindSessionDelivery('s1', 'host-b', legacyClientB, () => true);
    await vi.waitFor(() => expect(offlineOutboxStore.state[0]?.status).toBe('paused'));
    expect(offlineOutboxStore.state[0]?.pauseReason).toBe('unsupported');
    unbindB();

    // Local cancel works for paused items; purge fences by authority.
    expect(await cancelOutboxItem('01966acf-0000-7000-8000-000000000004')).toBe(true);
    expect(offlineOutboxStore.state).toHaveLength(0);

    await enqueueOfflinePrompt({
      authority: 'host-c',
      sessionId: 's2',
      message: 'purge me',
      clientRequestId: '01966acf-0000-7000-8000-000000000005',
    });
    await purgeOutboxForAuthority('host-c');
    expect(offlineOutboxStore.state).toHaveLength(0);
  });

  it('quarantines legacy bodies and fences actor changes during receipt lookup', async () => {
    const storage = createMemoryStorage([{ message: 'legacy', authority: 'host-a', sessionId: 's1' } as OutboxItem]);
    await configureOfflineOutboxStorage(storage);
    expect(offlineOutboxStore.state).toEqual([]);
    expect(storage.items).toEqual([]);
    await enqueueOfflinePrompt({ authority: 'host-a', sessionId: 's1', message: 'private' });
    expect(storage.items[0]).toMatchObject({
      schemaVersion: 2,
      accountKey: { userId: 'person', orgId: null },
      deliveryState: 'pending',
      destination: 'assistant',
    });
    const client: SessionDeliveryClient = {
      submit: vi.fn().mockRejectedValue(new Error('dropped')),
      lookupReceipt: vi.fn(async () => {
        setOutboxAccount('host-a', { userId: 'person', orgId: 'another' });
        return { status: 'not_seen' as const };
      }),
    };
    const stop = bindSessionDelivery('s1', 'host-a', client, () => true);
    await drainSessionOutbox('host-a', 's1');
    await drainSessionOutbox('host-a', 's1');
    stop();
    expect(client.lookupReceipt).toHaveBeenCalledOnce();
    expect(client.submit).toHaveBeenCalledOnce();
    expect(offlineOutboxStore.state).toEqual([]);
    await configureOfflineOutboxStorage(storage);
    expect(storage.items).toEqual([]);
  });

  it('requires verified ownership before persistence and holds expired receipts for confirmation', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    const input = { authority: 'unverified', sessionId: 's1', message: 'private' };
    expect(await enqueueOfflinePrompt(input)).toMatchObject({ ok: false });
    expect(storage.items).toEqual([]);
    setOutboxAccount(input.authority, { userId: 'person', orgId: 'org' });
    await enqueueOfflinePrompt({ ...input, now: 1, ttlMs: 1000 });
    const client: SessionDeliveryClient = { submit: vi.fn(), lookupReceipt: vi.fn() };
    const stop = bindSessionDelivery(input.sessionId, input.authority, client, () => true);
    await drainSessionOutbox(input.authority, input.sessionId);
    stop();
    expect(client.submit).not.toHaveBeenCalled();
    expect(storage.items[0]).toMatchObject({ deliveryState: 'paused_conflict', pauseReason: 'expired' });
    setOutboxAccount(input.authority, null);
    expect(offlineOutboxStore.state).toEqual([]);
    await configureOfflineOutboxStorage(storage);
    expect(storage.items).toEqual([]);
  });

  it('waits for verified room revisions after reload and holds mismatches', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's1',
      message: 'hold me',
      workspaceId: 'workspace',
      audienceRevision: 1,
      participationRevision: 2,
    });
    await configureOfflineOutboxStorage(storage);
    const client: SessionDeliveryClient = { submit: vi.fn(), lookupReceipt: vi.fn() };
    const stop = bindSessionDelivery('s1', 'host-a', client, () => true);
    await drainSessionOutbox('host-a', 's1');
    expect(client.submit).not.toHaveBeenCalled();
    setOutboxRoom('host-a', 's1', 'workspace', 2, 2);
    await drainSessionOutbox('host-a', 's1');
    stop();
    expect(client.submit).not.toHaveBeenCalled();
    expect(storage.items[0]).toMatchObject({ deliveryState: 'paused_conflict', pauseReason: 'conflict' });
  });

  it('evicts inactive unbound rooms past the cap without dropping durable pending items or bound rooms', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    setOutboxAccount('host-a', { userId: 'person', orgId: 'org' });

    setOutboxRoom('host-a', 'bound-session', 'ws-bound', 1, 1);
    const stopBound = bindSessionDelivery(
      'bound-session',
      'host-a',
      { submit: vi.fn(), lookupReceipt: vi.fn() },
      () => false,
    );

    setOutboxRoom('host-a', 'pending-session', 'ws-pending', 2, 3);
    const enqueued = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 'pending-session',
      message: 'durable message',
    });
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) return;

    for (let i = 0; i < MAX_INACTIVE_OUTBOX_ROOMS + 10; i += 1) {
      setOutboxRoom('host-a', `idle-${i}`, `ws-${i}`, 1, 1);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    const retainedPending = offlineOutboxStore.state.find((item) => item.sessionId === 'pending-session');
    expect(retainedPending).toBeDefined();
    expect(verifiedOutboxDestination(retainedPending!)).toBe(true);
    expect(
      verifiedOutboxDestination({
        ...retainedPending!,
        sessionId: 'bound-session',
        workspaceId: 'ws-bound',
        audienceRevision: 1,
        participationRevision: 1,
      }),
    ).toBe(true);

    const evictedEnqueue = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 'idle-0',
      message: 'after eviction',
    });
    expect(evictedEnqueue.ok).toBe(true);
    if (evictedEnqueue.ok) expect(evictedEnqueue.item.workspaceId).toBeNull();

    const recentEnqueue = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: `idle-${MAX_INACTIVE_OUTBOX_ROOMS + 9}`,
      message: 'still cached',
    });
    expect(recentEnqueue.ok).toBe(true);
    if (recentEnqueue.ok) expect(recentEnqueue.item.workspaceId).toBe(`ws-${MAX_INACTIVE_OUTBOX_ROOMS + 9}`);

    stopBound();
  });

  it('preserves caller rejection on persist failure while recovering the write queue', async () => {
    const storage = createMemoryStorage();
    const originalSave = storage.save.bind(storage);
    storage.save = vi.fn(async (items: readonly OutboxItem[]) => {
      if (items.some((item) => item.message === 'should reject')) {
        throw new Error('disk full');
      }
      await originalSave(items);
    });
    await configureOfflineOutboxStorage(storage);
    setOutboxAccount('host-a', { userId: 'person', orgId: 'org' });
    setOutboxRoom('host-a', 's-fail', 'ws-1', 1, 1);

    const failed = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's-fail',
      message: 'should reject',
    });
    expect(failed).toEqual({ ok: false, error: 'disk full' });

    const recovered = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 's-fail',
      message: 'should succeed after recovery',
    });
    expect(recovered.ok).toBe(true);
    expect(storage.items.map((item) => item.message)).toEqual(['should succeed after recovery']);
  });

  it('keeps room metadata bounded across 10,000 inactive room transitions without dropping pending messages', async () => {
    const storage = createMemoryStorage();
    await configureOfflineOutboxStorage(storage);
    setOutboxAccount('host-a', { userId: 'person', orgId: 'org' });

    setOutboxRoom('host-a', 'bound-session', 'ws-bound', 1, 1);
    const stopBound = bindSessionDelivery(
      'bound-session',
      'host-a',
      { submit: vi.fn(), lookupReceipt: vi.fn() },
      () => false,
    );

    setOutboxRoom('host-a', 'pending-session', 'ws-pending', 2, 3);
    const enqueued = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 'pending-session',
      message: 'must survive 10k transitions',
    });
    expect(enqueued.ok).toBe(true);

    const TOTAL_TRANSITIONS = 10_000;
    for (let i = 0; i < TOTAL_TRANSITIONS; i += 1) {
      setOutboxRoom('host-a', `transition-${i}`, `ws-${i}`, 1, 1);
    }

    const retainedPending = offlineOutboxStore.state.find((item) => item.sessionId === 'pending-session');
    expect(retainedPending).toBeDefined();
    expect(retainedPending?.message).toBe('must survive 10k transitions');
    expect(verifiedOutboxDestination(retainedPending!)).toBe(true);
    expect(
      verifiedOutboxDestination({
        ...retainedPending!,
        sessionId: 'bound-session',
        workspaceId: 'ws-bound',
        audienceRevision: 1,
        participationRevision: 1,
      }),
    ).toBe(true);

    const evicted = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: 'transition-0',
      message: 'evicted room',
    });
    expect(evicted.ok).toBe(true);
    if (evicted.ok) expect(evicted.item.workspaceId).toBeNull();

    const newest = await enqueueOfflinePrompt({
      authority: 'host-a',
      sessionId: `transition-${TOTAL_TRANSITIONS - 1}`,
      message: 'newest room',
    });
    expect(newest.ok).toBe(true);
    if (newest.ok) expect(newest.item.workspaceId).toBe(`ws-${TOTAL_TRANSITIONS - 1}`);

    stopBound();
  });
});
