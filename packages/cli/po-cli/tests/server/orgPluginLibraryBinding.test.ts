import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { createOrgPluginLibraryBinding } from '../../src/builders/server/orgPluginLibraryBinding';

function fixture() {
  let value: unknown = { signedIn: true, issuer: 'https://cloud.example', org: 'org-a' };
  let failure: Record<string, unknown> | undefined;
  const transport = Object.assign(new EventEmitter(), {
    connected: true,
    versions: { electron: '44' },
    send: vi.fn((message: { requestId: string }, callback: (error: Error | null) => void) => {
      callback(null);
      queueMicrotask(() =>
        transport.emit('message', {
          type: 'po:org-library:response',
          version: 1,
          requestId: message.requestId,
          ...(failure ?? { ok: true, value }),
        }),
      );
    }),
  });
  const binding = createOrgPluginLibraryBinding(
    transport as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
  )!;
  return {
    transport,
    binding,
    value: (next: unknown) => {
      value = next;
    },
    failure: (next: Record<string, unknown>) => {
      failure = next;
    },
  };
}
describe('child inherited library binding', () => {
  it('propagates the account subject', async () => {
    const h = fixture();
    h.value({ signedIn: true, verified: true, issuer: 'https://cloud.example', org: 'org-a', subject: 'alice' });
    expect(await h.binding.status()).toMatchObject({ subject: 'alice' });
  });
  it('is absent without an inherited Electron or Mode 1 broker IPC parent', () => {
    expect(
      createOrgPluginLibraryBinding({ connected: true, versions: {} } as Parameters<
        typeof createOrgPluginLibraryBinding
      >[0]),
    ).toBeUndefined();
    expect(
      createOrgPluginLibraryBinding({
        connected: true,
        versions: {},
        send: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        env: {},
      } as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0]),
    ).toBeUndefined();
    expect(
      createOrgPluginLibraryBinding({
        connected: false,
        versions: {},
        env: { PO_ORG_LIBRARY_IPC: '1' },
      } as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0]),
    ).toBeUndefined();
    // The admitted environment decides; an ambient marker inherited from the parent shell does not leak in.
    expect(
      createOrgPluginLibraryBinding(
        {
          connected: true,
          versions: {},
          send: vi.fn(),
          on: vi.fn(),
          off: vi.fn(),
          env: { PO_ORG_LIBRARY_IPC: '1' },
        } as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
        { HOME: '/home/ada' },
      ),
    ).toBeUndefined();
  });
  it('binds when a Mode 1 Node parent provides an inherited IPC channel and marker', async () => {
    const transport = Object.assign(new EventEmitter(), {
      connected: true,
      versions: {},
      env: { PO_ORG_LIBRARY_IPC: '1' },
      send: vi.fn((message: { requestId: string }, callback: (error: Error | null) => void) => {
        callback(null);
        queueMicrotask(() =>
          transport.emit('message', {
            type: 'po:org-library:response',
            version: 1,
            requestId: message.requestId,
            ok: true,
            value: { signedIn: true, issuer: 'https://cloud.example', org: 'org-a', verified: true, offline: false },
          }),
        );
      }),
    });
    const binding = createOrgPluginLibraryBinding(
      transport as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
    );
    expect(binding).toBeDefined();
    expect(await binding!.status()).toEqual({
      signedIn: true,
      issuer: 'https://cloud.example',
      org: 'org-a',
      verified: true,
      offline: false,
    });
  });
  it('reads account authority and treats account-only issuers as unavailable for private org plugins', async () => {
    const host = fixture();
    expect(await host.binding.status()).toEqual({ signedIn: true, issuer: 'https://cloud.example', org: 'org-a' });
    host.value({ signedIn: true, issuer: 'https://node.example', org: 'org-a', cloud: false });
    expect((await host.binding.status()).signedIn).toBe(false);
    host.value({ signedIn: true });
    await expect(host.binding.status()).rejects.toThrow('Invalid Desktop account status');
  });
  it('retains revocation and network failure classifications across credential-free IPC', async () => {
    const host = fixture();
    host.failure({ ok: false, error: 'revoked', status: 403, offline: false });
    await expect(host.binding.list()).rejects.toMatchObject({ status: 403, offline: false });
    host.failure({ ok: false, error: 'offline', offline: true });
    await expect(host.binding.list()).rejects.toMatchObject({ offline: true });
  });
  it('subscribes only to inherited lifecycle messages and removes its listener', () => {
    const host = fixture();
    const changed = vi.fn();
    const stop = host.binding.onChanged!(changed);
    host.transport.emit('message', { type: 'po:org-library:changed', version: 2 });
    expect(changed).not.toHaveBeenCalled();
    host.transport.emit('message', { type: 'po:org-library:changed', version: 1 });
    expect(changed).toHaveBeenCalledOnce();
    stop();
    host.transport.emit('message', { type: 'po:org-library:changed', version: 1 });
    expect(changed).toHaveBeenCalledOnce();
  });
  it('parses brokerLock ownership, unavailable status, download archives, and transport errors', async () => {
    const host = fixture();
    host.value({
      signedIn: true,
      issuer: 'https://cloud.example',
      org: 'org-a',
      unavailable: true,
      brokerLock: { ownerId: 'owner-1', generation: 3 },
    });
    expect(await host.binding.status()).toEqual({
      signedIn: true,
      issuer: 'https://cloud.example',
      org: 'org-a',
      unavailable: true,
      brokerLock: { ownerId: 'owner-1', generation: 3 },
    });
    host.value({
      signedIn: true,
      issuer: 'https://cloud.example',
      org: 'org-a',
      brokerLock: { ownerId: '', generation: 0 },
    });
    expect((await host.binding.status()).brokerLock).toBeUndefined();
    host.value({
      signedIn: true,
      issuer: 'https://cloud.example',
      org: 'org-a',
      brokerLock: ['invalid'],
    });
    expect((await host.binding.status()).brokerLock).toBeUndefined();
    host.value(Buffer.from('archive-bytes').toString('base64'));
    const release = {
      issuer: 'https://cloud.example',
      org: 'org-a',
      name: 'p1',
      version: '1.0.0',
      sha256: 'abc',
      integrity: 'sha512-abc',
      size: 13,
      kind: 'agent' as const,
      removed: false,
    };
    const downloaded = await host.binding.download(release);
    expect(Buffer.from(downloaded).toString('utf8')).toBe('archive-bytes');
    host.value(123);
    await expect(host.binding.download({ ...release, size: 1 })).rejects.toThrow('Invalid Desktop plugin archive.');
    host.failure({ ok: false });
    await expect(host.binding.list()).rejects.toThrow('Plugin library failed.');
    host.failure(undefined as unknown as Record<string, unknown>);
  });
  it('handles brokerLock validation edge cases, signed-out status, environment override, ignored frames, disconnect, and send errors', async () => {
    const host = fixture();
    for (const brokerLock of [
      null,
      { ownerId: 123, generation: 1 },
      { ownerId: 'owner-1', generation: '1' },
      { ownerId: 'owner-1', generation: 1.5 },
      { ownerId: 'owner-1', generation: 0 },
    ]) {
      host.value({ signedIn: true, issuer: 'https://cloud.example', org: 'org-a', brokerLock });
      expect((await host.binding.status()).brokerLock).toBeUndefined();
    }
    host.value({ signedIn: false });
    expect(await host.binding.status()).toEqual({ signedIn: false });

    const envTransport = Object.assign(new EventEmitter(), {
      connected: true,
      versions: {},
      env: {},
      send: vi.fn((message: { requestId: string }, callback: (error: Error | null) => void) => {
        callback(null);
        queueMicrotask(() => {
          envTransport.emit('message', null);
          envTransport.emit('message', 'ignored');
          envTransport.emit('message', { type: 'other', version: 1, requestId: message.requestId });
          envTransport.emit('message', { type: 'po:org-library:response', version: 2, requestId: message.requestId });
          envTransport.emit('message', { type: 'po:org-library:response', version: 1, requestId: 'wrong-id' });
          envTransport.emit('message', {
            type: 'po:org-library:response',
            version: 1,
            requestId: message.requestId,
            ok: true,
            value: { signedIn: false },
          });
        });
      }),
    });
    const envBinding = createOrgPluginLibraryBinding(
      envTransport as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
      { PO_ORG_LIBRARY_IPC: '1' },
    )!;
    expect(await envBinding.status()).toEqual({ signedIn: false });

    const disconnectTransport = Object.assign(new EventEmitter(), {
      connected: true,
      versions: { electron: '44' },
      send: vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
        callback(null);
        queueMicrotask(() => disconnectTransport.emit('disconnect'));
      }),
    });
    const disconnectBinding = createOrgPluginLibraryBinding(
      disconnectTransport as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
    )!;
    await expect(disconnectBinding.list()).rejects.toThrow('Desktop account disconnected.');

    const sendErrorTransport = Object.assign(new EventEmitter(), {
      connected: true,
      versions: { electron: '44' },
      send: vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
        callback(new Error('ipc send failed'));
      }),
    });
    const sendErrorBinding = createOrgPluginLibraryBinding(
      sendErrorTransport as unknown as Parameters<typeof createOrgPluginLibraryBinding>[0],
    )!;
    await expect(sendErrorBinding.list()).rejects.toThrow('ipc send failed');
  });
});
