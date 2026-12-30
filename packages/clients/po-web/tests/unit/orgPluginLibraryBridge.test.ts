import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { attachOrgPluginLibraryBridge } from '../../src/adapters/orgPluginLibraryBridge';
import type { BrowserAccount } from '../../src/types/browserAccount';

function fakeChild(connected = true) {
  const emitter = new EventEmitter();
  const sent: unknown[] = [];
  const child = Object.assign(emitter, {
    connected,
    send: vi.fn((message: unknown) => {
      sent.push(message);
      return true;
    }),
  });
  return { child: child as unknown as ChildProcess & { connected: boolean }, sent };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function fakeAccount(overrides: Partial<BrowserAccount> = {}): BrowserAccount {
  return {
    begin: vi.fn(),
    state: vi.fn(async () => ({
      account: {
        signedIn: true,
        verified: true,
        subject: 'user',
        offline: false,
        issuer: 'https://cloud.example',
        email: 'a@example.com',
      } as Awaited<ReturnType<BrowserAccount['state']>>['account'],
    })),
    restore: vi.fn(),
    cancel: vi.fn(),
    signOut: vi.fn(),
    listOrgPlugins: vi.fn(async () => ({
      origin: 'https://cloud.example',
      releases: [
        {
          org: 'acme',
          name: 'demo',
          personalOwner: 'user',
          version: '1.0.0',
          sha256: 'abc123',
          integrity: 'sha256-abc123',
          removed: false,
        },
        {
          org: 'acme',
          name: 'old',
          version: '0.1.0',
          sha256: 'old123',
          integrity: 'sha256-old123',
          removed: true,
        },
      ],
    })) as unknown as BrowserAccount['listOrgPlugins'],
    uploadPersonalPlugin: vi.fn(),
    downloadOrgPlugin: vi.fn(async () => new Uint8Array([112, 111])),
    pairingProof: vi.fn(),
    team: vi.fn(),
    close: vi.fn(),
    ...overrides,
  };
}

describe('attachOrgPluginLibraryBridge', () => {
  it('ignores malformed or non-matching IPC messages', async () => {
    const { child, sent } = fakeChild();
    attachOrgPluginLibraryBridge(child, () => fakeAccount());

    child.emit('message', null);
    child.emit('message', []);
    child.emit('message', { type: 'other', version: 1, requestId: '1' });
    child.emit('message', { type: 'po:org-library:request', version: 2, requestId: '1' });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 42 });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'x'.repeat(129) });
    await flush();

    expect(sent).toEqual([]);
  });

  it('serves status (with and without brokerLock), list, and download actions', async () => {
    const { child, sent } = fakeChild();
    const account = fakeAccount();
    const lock = { ownerId: 'owner-1', generation: 3, pid: 1234 };
    const handle = attachOrgPluginLibraryBridge(child, () => account, lock);

    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-status', action: 'status' });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-list', action: 'list' });
    child.emit('message', {
      type: 'po:org-library:request',
      version: 1,
      requestId: 'r-dl',
      action: 'download',
      pin: {
        issuer: 'https://cloud.example',
        org: 'acme',
        name: 'demo',
        personalOwner: 'user',
        version: '1.0.0',
        sha256: 'abc123',
        integrity: 'sha256-abc123',
      },
    });
    await flush();

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'po:org-library:response',
        version: 1,
        requestId: 'r-status',
        ok: true,
        value: expect.objectContaining({ signedIn: true, subject: 'user', brokerLock: lock }),
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        requestId: 'r-list',
        ok: true,
        value: expect.objectContaining({ origin: 'https://cloud.example' }),
      }),
    );
    expect(sent).toContainEqual({
      type: 'po:org-library:response',
      version: 1,
      requestId: 'r-dl',
      ok: true,
      value: Buffer.from([112, 111]).toString('base64'),
    });

    handle.notifyChanged();
    expect(sent.at(-1)).toEqual({ type: 'po:org-library:changed', version: 1 });

    child.connected = false;
    handle.notifyChanged();
    expect(sent).toHaveLength(4);
  });

  it('omits brokerLock in status when none is provided and rejects unmatched downloads or unknown actions', async () => {
    const { child, sent } = fakeChild();
    attachOrgPluginLibraryBridge(child, () => fakeAccount());

    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-1', action: 'status' });
    child.emit('message', {
      type: 'po:org-library:request',
      version: 1,
      requestId: 'r-2',
      action: 'download',
      pin: {
        issuer: 'https://cloud.example',
        org: 'acme',
        name: 'old',
        version: '0.1.0',
        sha256: 'old123',
        integrity: 'sha256-old123',
      },
    });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-3', action: 'bogus' });
    await flush();

    const statusResp = sent.find((m) => (m as { requestId?: string }).requestId === 'r-1') as {
      value: Record<string, unknown>;
    };
    expect(statusResp.value).not.toHaveProperty('brokerLock');
    expect(sent).toContainEqual(
      expect.objectContaining({
        requestId: 'r-2',
        ok: false,
        error: 'This exact release is not in the signed-in library.',
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        requestId: 'r-3',
        ok: false,
        error: 'Invalid plugin library action.',
      }),
    );
  });

  it('handles missing account, offline/timeout/status/non-Error failures, and busy concurrency cap', async () => {
    const { child, sent } = fakeChild();
    let active: BrowserAccount | undefined;
    attachOrgPluginLibraryBridge(child, () => active);

    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-none', action: 'status' });
    await flush();
    expect(sent.at(-1)).toMatchObject({ requestId: 'r-none', ok: false, error: 'Local cloud account is not ready.' });

    const timeoutErr = new Error('Timed out');
    timeoutErr.name = 'TimeoutError';
    const statusErr = Object.assign(new Error('Forbidden'), { status: 403 });
    active = fakeAccount({
      state: vi
        .fn()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockRejectedValueOnce(timeoutErr)
        .mockRejectedValueOnce(statusErr)
        .mockRejectedValueOnce('raw string'),
    });

    for (const id of ['r-net', 'r-to', 'r-403', 'r-str']) {
      child.emit('message', { type: 'po:org-library:request', version: 1, requestId: id, action: 'status' });
    }
    await flush();

    expect(sent).toContainEqual(expect.objectContaining({ requestId: 'r-net', ok: false, offline: true }));
    expect(sent).toContainEqual(expect.objectContaining({ requestId: 'r-to', ok: false, offline: true }));
    expect(sent).toContainEqual(
      expect.objectContaining({ requestId: 'r-403', ok: false, status: 403, offline: false }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        requestId: 'r-str',
        ok: false,
        error: 'Plugin library request failed.',
        offline: false,
      }),
    );

    const gates: Array<() => void> = [];
    active = fakeAccount({
      state: vi.fn<BrowserAccount['state']>(
        () =>
          new Promise((resolve) => {
            gates.push(() =>
              resolve({
                account: { signedIn: false, issuer: 'https://cloud.example' } as Awaited<
                  ReturnType<BrowserAccount['state']>
                >['account'],
              }),
            );
          }),
      ),
    });

    for (let i = 0; i < 9; i += 1) {
      child.emit('message', { type: 'po:org-library:request', version: 1, requestId: `r-busy-${i}`, action: 'status' });
    }
    expect(sent).toContainEqual(
      expect.objectContaining({ requestId: 'r-busy-8', ok: false, error: 'Plugin library is busy.' }),
    );
    for (const release of gates) release();
    await flush();
  });

  it.each(['throw', 'callback'])('reports a redacted send failure once and stops the bridge: %s', (mode) => {
    const onNotice = vi.fn();
    const send = vi.fn((_message: unknown, callback: (error: Error) => void) => {
      const failure = new Error('private payload');
      if (mode === 'throw') throw failure;
      callback(failure);
      return false;
    });
    const child = Object.assign(new EventEmitter(), { connected: true, send });
    const handle = attachOrgPluginLibraryBridge(child as unknown as ChildProcess, () => undefined, undefined, {
      onNotice,
    });
    handle.notifyChanged();
    handle.notifyChanged();
    expect(send).toHaveBeenCalledTimes(1);
    expect(onNotice.mock.calls).toEqual([['Org plugin library IPC send failed; bridge closed.']]);
    expect(child.listenerCount('message')).toBe(0);
  });

  it('paces responses on child.send backpressure, ignores stale callbacks, and coalesces changed notices', async () => {
    const emitter = new EventEmitter();
    const sent: Array<{ payload: unknown; cb?: (err: Error | null) => void }> = [];
    let backpressure = false;
    const child = Object.assign(emitter, {
      connected: true,
      send: vi.fn((payload: unknown, cb?: (err: Error | null) => void) => {
        sent.push({ payload, cb });
        return !backpressure;
      }),
    }) as unknown as ChildProcess & { connected: boolean };

    const handle = attachOrgPluginLibraryBridge(child, () => fakeAccount(), undefined, {
      maxQueuedResponses: 16,
    });

    // First send succeeds immediately without invoking callback (simulates a stale callback later).
    handle.notifyChanged();
    expect(sent).toHaveLength(1);
    const staleCallback = sent[0]!.cb;

    // Enable backpressure: the next send returns false and pauses draining.
    backpressure = true;
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'bp-1', action: 'status' });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'bp-2', action: 'status' });
    await flush();
    expect(sent[1]?.payload).toMatchObject({ requestId: 'bp-1' });
    handle.notifyChanged();
    handle.notifyChanged();

    // Only the first backpressured response has been passed to child.send so far.
    expect(sent).toHaveLength(2);

    // Firing the stale callback from the earlier non-backpressured send must not release the queue.
    staleCallback?.(null);
    expect(sent).toHaveLength(2);

    // Release backpressure sequentially and verify FIFO order + coalesced changed event.
    backpressure = false;
    sent[1]!.cb?.(null);
    expect(sent.map((entry) => entry.payload)).toEqual([
      { type: 'po:org-library:changed', version: 1 },
      expect.objectContaining({ requestId: 'bp-1', ok: true }),
      expect.objectContaining({ requestId: 'bp-2', ok: true }),
      { type: 'po:org-library:changed', version: 1 },
    ]);
  });

  it('aborts in-flight account calls and clears queued responses on disconnect', async () => {
    const emitter = new EventEmitter();
    const sent: Array<{ payload: unknown; cb?: (err: Error | null) => void }> = [];
    const child = Object.assign(emitter, {
      connected: true,
      send: vi.fn((payload: unknown, cb?: (err: Error | null) => void) => {
        sent.push({ payload, cb });
        return false;
      }),
    }) as unknown as ChildProcess & { connected: boolean };

    let capturedSignal: AbortSignal | undefined;
    const listOrgPlugins = vi.fn<BrowserAccount['listOrgPlugins']>(
      (signal) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const handle = attachOrgPluginLibraryBridge(child, () => fakeAccount({ listOrgPlugins }));

    // Queue a changed notice behind backpressure and start an in-flight list request.
    handle.notifyChanged();
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'r-inflight', action: 'list' });
    handle.notifyChanged();
    await flush();

    expect(capturedSignal?.aborted).toBe(false);
    expect(sent).toHaveLength(1);

    // Disconnect cancels the in-flight AbortSignal and drops queued messages.
    child.connected = false;
    child.emit('disconnect');
    expect(capturedSignal?.aborted).toBe(true);

    // Releasing the previous send callback after disconnect must not flush anything.
    sent[0]!.cb?.(null);
    await flush();
    expect(sent).toHaveLength(1);
  });

  it('enforces configurable maxPendingRequests, maxQueuedResponses, and validates options', async () => {
    const emitter = new EventEmitter();
    const sent: unknown[] = [];
    const child = Object.assign(emitter, {
      connected: true,
      send: vi.fn((payload: unknown) => {
        sent.push(payload);
        return false;
      }),
    }) as unknown as ChildProcess & { connected: boolean };

    expect(() =>
      attachOrgPluginLibraryBridge(child, () => fakeAccount(), undefined, { maxPendingRequests: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      attachOrgPluginLibraryBridge(child, () => fakeAccount(), undefined, { maxQueuedResponses: 0 }),
    ).toThrow(RangeError);

    const gates: Array<() => void> = [];
    const account = fakeAccount({
      state: vi.fn<BrowserAccount['state']>(
        () =>
          new Promise((resolve) => {
            gates.push(() =>
              resolve({
                account: { signedIn: false, issuer: 'https://cloud.example' } as Awaited<
                  ReturnType<BrowserAccount['state']>
                >['account'],
              }),
            );
          }),
      ),
    });
    attachOrgPluginLibraryBridge(child, () => account, undefined, {
      maxPendingRequests: 1,
      maxQueuedResponses: 2,
    });

    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'm-0', action: 'status' });
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'm-1', action: 'status' });
    expect(sent).toContainEqual(
      expect.objectContaining({ requestId: 'm-1', ok: false, error: 'Plugin library is busy.' }),
    );
    for (const release of gates) release();
    await flush();
  });
});
