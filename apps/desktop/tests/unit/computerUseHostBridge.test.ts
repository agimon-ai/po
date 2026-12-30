import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { attachComputerUseHostBridge } from '../../src/adapters/computerUseHostBridge';
import { ComputerUseHost } from '../../src/services/computerUseHost';
import type { ComputerUseBackend } from '../../src/types/computerUse';
import type { DesktopPermissionStates } from '../../src/types/permissions';

class FakeChild extends EventEmitter {
  readonly sent: unknown[] = [];

  send(message: unknown): boolean {
    this.sent.push(message);
    return true;
  }
}

const STATES: DesktopPermissionStates = {
  accessibility: 'granted',
  'input-monitoring': 'denied',
  'screen-recording': 'denied',
  microphone: 'not-determined',
  automation: 'per-app',
  'full-disk-access': 'denied',
};

function backendFixture() {
  let activationSignal: AbortSignal | undefined;
  const backend: ComputerUseBackend = {
    status: vi.fn(async () => ({})),
    targets: vi.fn(async () => []),
    activate: vi.fn(async (input) => {
      activationSignal = input.signal;
      await new Promise<void>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    }),
    observe: vi.fn(async () => ({})),
    act: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({ stopped: true })),
  };
  const host = new ComputerUseHost({
    backend,
    hostGeneration: 'host-1',
    now: Date.now,
    newId: () => crypto.randomUUID(),
    enabled: () => true,
    permissions: {
      read: () => STATES,
      request: vi.fn(async () => ({ ...STATES, microphone: 'granted' as const })),
    },
  });
  return { host, backend, activationSignal: () => activationSignal };
}

describe('computer-use host bridge', () => {
  it('reports recorder health to the approved owner through negotiated IPC without observing the desktop', async () => {
    const child = new FakeChild();
    const { host, backend } = backendFixture();
    backend.activate = vi.fn(async () => ({}));
    backend.recordingStatus = vi.fn(() => 'error' as const);
    const bridge = attachComputerUseHostBridge(child as never, host, undefined, 'a'.repeat(64));
    try {
      child.emit('message', { type: 'po:computer-use:hello', version: 1, versions: [1, 2], requestId: 'hello' });
      expect(child.sent.at(-1)).toMatchObject({ type: 'po:computer-use:ready', version: 2 });
      const target = {
        bundleId: 'com.example.fixture',
        applicationName: 'Fixture',
        processId: 123,
        windowId: 'w',
        windowTitle: 'Test',
      };
      const now = Date.now();
      const base = { version: 2, sessionId: 'session-1' };
      child.emit('message', {
        ...base,
        type: 'po:computer-use:request',
        operation: 'activate',
        requestId: 'start',
        payload: {
          requestId: 'approved',
          caller: { locality: 'approval', approvalId: 'approval-1' },
          target,
          access: ['see', 'record'],
          createdAt: now,
          confirmedAt: now,
          confirmationExpiresAt: now + 120_000,
        },
      });
      await vi.waitFor(() =>
        expect(child.sent.at(-1)).toMatchObject({ ok: true, result: { grantId: expect.any(String) } }),
      );
      const {
        result: { grantId },
      } = child.sent.at(-1) as { result: { grantId: string } };
      child.emit('message', {
        ...base,
        type: 'po:computer-use:control',
        operation: 'lease_status',
        requestId: 'query',
        payload: { grantId },
      });
      await vi.waitFor(() =>
        expect(child.sent.at(-1)).toMatchObject({
          requestId: 'query',
          ok: true,
          result: { grantId, ownedBySession: true, recording: 'error' },
        }),
      );
      expect(backend.observe).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('forwards cancellation to an in-flight Desktop operation', async () => {
    const child = new FakeChild();
    const { host, activationSignal } = backendFixture();
    const bridge = attachComputerUseHostBridge(child as never, host);
    const now = Date.now();
    child.emit('message', {
      type: 'po:computer-use:request',
      version: 1,
      requestId: 'request-1',
      sessionId: 'session-1',
      operation: 'activate',
      payload: {
        requestId: 'confirmation-1',
        target: {
          bundleId: 'com.example.fixture',
          applicationName: 'Fixture',
          processId: 123,
          windowId: 'window-1',
          windowTitle: 'Fixture Window',
        },
        durationSeconds: 60,
        createdAt: now,
        confirmationExpiresAt: now + 120_000,
        confirmedAt: now,
        caller: { locality: 'approval', approvalId: 'approval-1' },
      },
    });
    await vi.waitFor(() => expect(activationSignal()).toBeDefined());

    child.emit('message', { type: 'po:computer-use:cancel', version: 1, requestId: 'request-1' });

    await vi.waitFor(() => expect(activationSignal()?.aborted).toBe(true));
    await bridge.close();
  });

  it('fails explicitly when the headless child has no IPC channel', () => {
    const { host } = backendFixture();
    expect(() => attachComputerUseHostBridge(new EventEmitter() as never, host)).toThrow(
      'Desktop computer-use requires the headless server IPC boundary.',
    );
  });

  it('answers permission reads and requests, and ignores an unknown permission', async () => {
    const child = new FakeChild();
    const { host } = backendFixture();
    const bridge = attachComputerUseHostBridge(child as never, host);

    child.emit('message', { type: 'po:desktop:permissions', version: 1, requestId: 'read-1' });
    child.emit('message', { type: 'po:desktop:permissions', version: 1, requestId: 'ask-1', permission: 'microphone' });
    child.emit('message', { type: 'po:desktop:permissions', version: 1, requestId: 'bad-1', permission: 'camera' });

    await vi.waitFor(() => expect(child.sent).toHaveLength(2));
    expect(child.sent).toContainEqual({
      type: 'po:computer-use:response',
      version: 1,
      requestId: 'read-1',
      ok: true,
      result: STATES,
    });
    expect(child.sent).toContainEqual(
      expect.objectContaining({ requestId: 'ask-1', ok: true, result: { ...STATES, microphone: 'granted' } }),
    );
    expect(host.permissions?.request).toHaveBeenCalledWith('microphone');
    await bridge.close();
  });
});
