import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { createComputerUseBinding } from '../../src/builders/server/computerUseBinding';
import { ComputerUseRecordingStore } from '../../src/builders/server/computerUseRecordings';

interface WireMessage {
  type: string;
  requestId?: string;
  version: number;
  operation?: string;
  sessionId?: string;
  permission?: string;
}

class DesktopPeer extends EventEmitter {
  connected = true;
  versions: { electron?: string } = { electron: '44.7.0' };
  token = 'a'.repeat(64);
  generation = 'desktop-a';
  respond = true;
  receipt?: string;
  policy?: unknown;
  liveDesktopProtocol: unknown = 11;
  frameFd?: number;
  details?: unknown;
  failCode: string | undefined;
  readonly sent: WireMessage[] = [];
  /** An older Desktop still limits a grant. The current one does not. */
  limited = true;

  send(message: WireMessage, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => {
      if (message.type === 'po:computer-use:hello') {
        this.emit('message', {
          ...message,
          type: 'po:computer-use:ready',
          ...(this.policy
            ? {
                version: 2,
                policy: this.policy,
                liveDesktopProtocol: this.liveDesktopProtocol,
                ...(this.frameFd !== undefined ? { frameFd: this.frameFd } : {}),
              }
            : {}),
          token: this.token,
          enabled: true,
        });
      } else if (
        this.respond &&
        ['po:computer-use:request', 'po:computer-use:control', 'po:computer-use:emergency-stop'].includes(message.type)
      ) {
        this.emit('message', {
          ...message,
          type: 'po:computer-use:response',
          hostGeneration: this.generation,
          details: this.details,
          ...(this.failCode === undefined ? { ok: true } : { ok: false, code: this.failCode, error: 'busy elsewhere' }),
          result: {
            ...(this.policy ? { grantId: message.sessionId + '-grant', epoch: 1 } : {}),
            ...(message.operation === 'lease_status' ? { ownedBySession: true, recording: 'ended' } : {}),
            operation: message.operation,
            status: this.receipt,
            ...(message.operation === 'stop' ? { stopped: true } : {}),
            sessionId: message.sessionId,
            ...(message.operation === 'activate' && this.limited ? { expiresAt: Date.now() + 60000 } : {}),
          },
        });
      } else if (message.type === 'po:desktop:permissions') {
        this.emit('message', {
          type: 'po:computer-use:response',
          version: 1,
          requestId: message.requestId,
          ok: true,
          result: {
            microphone: message.permission === 'microphone' ? 'granted' : 'not-determined',
          },
        });
      }
      callback?.(null);
    });
    return true;
  }
}

const scope = { sessionId: 'session-a', cwd: '/fixture' };

const remoteHeaders = (deviceId = 'device-a', stepUp = 'not-required') =>
  new Headers({
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': deviceId,
    'x-po-api-caller-step-up': stepUp,
  });

describe('Desktop computer-use IPC binding', () => {
  it('skips Desktop discovery on an ordinary Node IPC channel', async () => {
    const peer = new DesktopPeer();
    peer.versions = {};
    const binding = await createComputerUseBinding(peer as never);
    binding?.close?.();
    expect(binding).toBeUndefined();
    expect(peer.sent).toEqual([]);
  });
  it('requires native approval and isolates paired sessions with revocation', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => true,
    }))!;
    const headers = remoteHeaders();
    try {
      expect(binding.authorizeActivation?.(headers)).toBe(true);
      expect(binding.authorize?.(headers)).toBe(false);
      binding.claimSession?.(scope.sessionId, headers);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      await binding.request(scope, { operation: 'activate' });
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(true);
      expect(binding.authorizeSession?.(scope.sessionId, remoteHeaders('device-b'))).toBe(false);
      expect(() => binding.claimSession?.(scope.sessionId, remoteHeaders('device-b'))).toThrow(/another paired/u);
      binding.revokeDevice?.('device-a');
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      await expect(binding.request(scope, { operation: 'observe' })).rejects.toThrow(/revoked/u);
    } finally {
      binding.close?.();
    }
  });

  it('requires fresh verified step-up for named tunnels and cancels pending approval on revocation', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => true,
      stepUpRequired: () => true,
    }))!;
    try {
      expect(binding.authorizeActivation?.(remoteHeaders())).toBe(false);
      const headers = remoteHeaders('device-a', 'verified');
      expect(binding.authorizeActivation?.(headers)).toBe(true);
      binding.claimSession?.(scope.sessionId, headers);
      peer.respond = false;
      const pending = binding.request(scope, { operation: 'activate' });
      binding.revokeDevice?.('device-a');
      await expect(pending).rejects.toThrow(/cancelled/u);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      expect(peer.sent.some((message) => message.type === 'po:computer-use:cancel')).toBe(true);
    } finally {
      binding.close?.();
    }
  });
  it('allows only the matching pending requester without granting session or recording access', async () => {
    const peer = new DesktopPeer();
    let deviceLive = true;
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => deviceLive,
    }))!;
    try {
      const headers = remoteHeaders();
      binding.claimSession?.(scope.sessionId, headers);
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(true);
      expect(binding.authorizePending?.(scope.sessionId, remoteHeaders('device-b'))).toBe(false);
      expect(binding.authorizePending?.('other', headers)).toBe(false);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
      deviceLive = false;
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(false);
    } finally {
      binding.close?.();
    }
  });

  it('keeps paired access without an expiry until it is stopped', async () => {
    const peer = new DesktopPeer();
    peer.limited = false;
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => true,
    }))!;
    const headers = remoteHeaders();
    try {
      binding.claimSession?.(scope.sessionId, headers);
      await binding.request(scope, { operation: 'activate' });
      const later = Date.now() + 45 * 60_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(true);
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(false);
      await binding.request(scope, { operation: 'stop', payload: { grantId: 'grant' } });
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      binding.close?.();
    }
  });

  it('expires action access separately from completed-recording access', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => true,
    }))!;
    const headers = remoteHeaders();
    try {
      binding.claimSession?.(scope.sessionId, headers);
      await binding.request(scope, { operation: 'activate' });
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(false);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 120000);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(true);
      clock.mockRestore();
      peer.emit('message', {
        type: 'po:computer-use:availability',
        version: 1,
        enabled: true,
      });
      expect(binding.enabled).toBe(true);
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(true);
      peer.emit('message', {
        type: 'po:computer-use:availability',
        version: 1,
        enabled: false,
      });
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(true);
      binding.forgetSession?.(scope.sessionId);
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      binding.close?.();
    }
  });

  it('ends control immediately when finalization starts without losing recording reads', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => true,
    }))!;
    const headers = remoteHeaders();
    try {
      binding.claimSession?.(scope.sessionId, headers);
      await binding.request(scope, { operation: 'activate' });
      peer.respond = false;
      const controller = new AbortController();
      const stopped = binding.request(scope, {
        operation: 'stop',
        payload: { grantId: 'grant' },
        signal: controller.signal,
      });
      expect(binding.authorizeSession?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(false);
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(true);
      controller.abort();
      await expect(stopped).rejects.toThrow(/cancelled/u);
    } finally {
      binding.close?.();
    }
  });

  it('revokes recording reads on device loss and Desktop disconnect', async () => {
    const peer = new DesktopPeer();
    let live = true;
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => live,
    }))!;
    const headers = remoteHeaders();
    try {
      binding.claimSession?.(scope.sessionId, headers);
      await binding.request(scope, { operation: 'activate' });
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(true);
      live = false;
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
      live = true;
      binding.revokeDevice?.('device-a');
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
      binding.claimSession?.(scope.sessionId, headers);
      await binding.request(scope, { operation: 'activate' });
      peer.connected = false;
      peer.emit('disconnect');
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
    } finally {
      binding.close?.();
    }
  });

  it('does not discover a capability from an ordinary process or malformed handshake', async () => {
    expect(await createComputerUseBinding({ connected: false } as never)).toBeUndefined();
    const peer = new DesktopPeer();
    peer.token = 'not-a-desktop-proof';
    expect(await createComputerUseBinding(peer as never)).toBeUndefined();
    expect(peer.listenerCount('message')).toBe(0);
  });

  it('requires the native proof and a pinned session before forwarding control', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      expect(binding.available).toBe(true);
      expect(binding.authorize?.(new Headers())).toBe(false);
      expect(binding.authorize?.(new Headers({ 'x-po-desktop': 'é'.repeat(64) }))).toBe(false);
      expect(binding.authorize?.(new Headers({ 'x-po-desktop': peer.token }))).toBe(true);
      await expect(binding.request(scope, { operation: 'observe' })).rejects.toThrow(/not been authorized/u);
      binding.claimSession?.(scope.sessionId);
      expect(
        await binding.request(scope, {
          operation: 'observe',
          payload: { grantId: 'grant' },
        }),
      ).toEqual({
        operation: 'observe',
        sessionId: scope.sessionId,
      });
      await expect(binding.request({ ...scope, sessionId: 'other' }, { operation: 'act' })).rejects.toThrow(
        /not been authorized/u,
      );
    } finally {
      binding.close?.();
    }
  });

  it('forwards cancellation and rejects in-flight work without leaving transport listeners', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    binding.claimSession?.(scope.sessionId);
    peer.respond = false;
    const controller = new AbortController();
    const pending = binding
      .request(scope, { operation: 'observe', signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();
    expect(await pending).toMatchObject({
      message: 'Desktop computer-use request was cancelled.',
    });
    expect(peer.sent.some((message) => message.type === 'po:computer-use:cancel')).toBe(true);
    binding.close?.();
    binding.close?.();
    expect(peer.listenerCount('message')).toBe(0);
  });

  it('revokes availability on disconnect while keeping the old session closed to browser callers', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    const changed = vi.fn();
    binding.subscribe?.(changed);
    binding.claimSession?.(scope.sessionId);
    peer.respond = false;
    const pending = binding.request(scope, { operation: 'observe' }).catch((error: unknown) => error);
    peer.connected = false;
    peer.emit('disconnect');
    expect(await pending).toMatchObject({
      message: 'Desktop computer use is disconnected.',
    });
    expect(binding.available).toBe(false);
    expect(binding.ownsSession?.(scope.sessionId)).toBe(true);
    expect(binding.authorize?.(new Headers({ 'x-po-desktop': peer.token }))).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
    binding.close?.();
  });

  it('does not accept responses from a replacement Desktop generation', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    await binding.request(scope, { operation: 'status' });
    peer.generation = 'desktop-b';
    await expect(binding.request(scope, { operation: 'status' })).rejects.toThrow(/generation changed/u);
    expect(binding.available).toBe(false);
    binding.close?.();
  });

  it('reads permissions for Desktop and paired devices, and gates a change behind step-up', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: (id) => id === 'device-a',
      stepUpRequired: () => true,
    }))!;
    try {
      const native = new Headers({ 'x-po-desktop': peer.token });
      expect(binding.authorizePermissions?.(native, true)).toBe(true);
      expect(binding.authorizePermissions?.(remoteHeaders(), false)).toBe(true);
      expect(binding.authorizePermissions?.(remoteHeaders(), true)).toBe(false);
      expect(binding.authorizePermissions?.(remoteHeaders('device-a', 'verified'), true)).toBe(true);
      expect(binding.authorizePermissions?.(remoteHeaders('device-b'), false)).toBe(false);
      expect(binding.authorizePermissions?.(new Headers(), false)).toBe(false);
      await expect(binding.permissions?.()).resolves.toEqual({
        microphone: 'not-determined',
      });
      await expect(binding.permissions?.('microphone')).resolves.toEqual({
        microphone: 'granted',
      });
    } finally {
      binding.close?.();
    }
  });
  it('ignores unrelated IPC messages and closes on an oversized response', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      for (const message of [
        null,
        [],
        'noise',
        { version: 2 },
        { version: 1 },
        { version: 1, requestId: 'unknown', type: 'other' },
      ]) {
        peer.emit('message', message);
      }
      await expect(binding.request(scope, { operation: 'status' })).resolves.toMatchObject({ operation: 'status' });
      peer.respond = false;
      const pending = binding.request(scope, { operation: 'status' });
      const rejected = expect(pending).rejects.toThrow('disconnected');
      peer.emit('message', {
        type: 'po:computer-use:response',
        version: 1,
        requestId: peer.sent.at(-1)!.requestId,
        result: 'x'.repeat(8 * 1024 * 1024),
      });
      await rejected;
      expect(binding.available).toBe(false);
      expect(peer.listenerCount('message')).toBe(0);
    } finally {
      binding.close?.();
    }
  });

  it('bounds pending requests by their deadline and rejects oversized outbound payloads', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    peer.respond = false;
    vi.useFakeTimers();
    try {
      const pending = binding.request(scope, { operation: 'status' });
      const rejected = expect(pending).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(peer.sent.at(-1)?.type).toBe('po:computer-use:cancel');
      await expect(
        binding.request(scope, {
          operation: 'status',
          payload: 'x'.repeat(8 * 1024 * 1024),
        }),
      ).rejects.toThrow('too large');
      expect(binding.available).toBe(true);
    } finally {
      vi.useRealTimers();
      binding.close?.();
    }
  });

  it.each(['denied', undefined])('surfaces Desktop request and permission failures (%s)', async (error) => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    peer.respond = false;
    try {
      const pending = binding.request(scope, { operation: 'status' });
      const rejected = expect(pending).rejects.toThrow(error ?? 'Desktop request failed.');
      peer.emit('message', {
        type: 'po:computer-use:response',
        version: 1,
        requestId: peer.sent.at(-1)!.requestId,
        hostGeneration: peer.generation,
        ok: false,
        error,
      });
      await rejected;
      vi.spyOn(peer, 'send').mockImplementationOnce((message) => {
        queueMicrotask(() =>
          peer.emit('message', {
            ...message,
            type: 'po:computer-use:response',
            ok: false,
            error,
          }),
        );
        return true;
      });
      await expect(binding.permissions?.('microphone')).rejects.toThrow(error ?? 'Desktop permission request failed.');
    } finally {
      vi.restoreAllMocks();
      binding.close?.();
    }
  });

  it('requires a generation on every Desktop response', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    peer.respond = false;
    try {
      const pending = binding.request(scope, { operation: 'status' });
      const rejected = expect(pending).rejects.toThrow('generation changed');
      peer.emit('message', {
        type: 'po:computer-use:response',
        version: 1,
        requestId: peer.sent.at(-1)!.requestId,
        ok: true,
      });
      await rejected;
      expect(binding.available).toBe(false);
    } finally {
      binding.close?.();
    }
  });

  it('keeps native authorization separate from browser claims and fails closed after disconnect', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    const native = new Headers({ 'x-po-desktop': peer.token });
    try {
      expect(binding.authorizeActivation?.(native)).toBe(true);
      expect(binding.authorizePending?.(scope.sessionId, native)).toBe(true);
      expect(binding.authorizeRecording?.(scope.sessionId, native)).toBe(true);
      expect(binding.authorizeSession?.(scope.sessionId, native)).toBe(true);
      expect(() => binding.claimSession?.(scope.sessionId, new Headers())).toThrow('Native or paired authorization');
      binding.claimSession?.(scope.sessionId, native);
      expect(binding.ownsSession?.(scope.sessionId)).toBe(true);
      peer.emit('message', {
        type: 'po:computer-use:availability',
        version: 1,
        enabled: false,
      });
      expect(binding.authorizeActivation?.(native)).toBe(false);
      expect(() => binding.claimSession?.('disabled', native)).toThrow('unavailable');
      peer.emit('disconnect');
      expect(binding.authorizePermissions?.(native, false)).toBe(false);
      await expect(binding.permissions?.()).rejects.toThrow('unavailable');
      await expect(binding.request(scope, { operation: 'status' })).rejects.toThrow('unavailable');
    } finally {
      binding.close?.();
    }
  });

  it('notifies only affected session subscribers, supports unsubscribe and fresh approval after revocation', async () => {
    const peer = new DesktopPeer();
    let authorized = true;
    const binding = (await createComputerUseBinding(peer as never, {
      isDeviceAuthorized: () => authorized,
    }))!;
    const headers = remoteHeaders();
    const global = vi.fn(),
      matching = vi.fn(),
      other = vi.fn();
    const unsubscribe = binding.subscribe!(global);
    binding.subscribe!(matching, scope.sessionId);
    binding.subscribe!(other, 'other');
    try {
      expect(binding.authorizeSession?.('unclaimed', headers)).toBe(true);
      expect(binding.authorizePermissions?.(headers, true)).toBe(true);
      binding.claimSession?.(scope.sessionId, headers);
      binding.claimSession?.(scope.sessionId, headers);
      peer.emit('message', {
        type: 'po:computer-use:availability',
        version: 1,
        enabled: true,
      });
      expect(global).toHaveBeenCalledTimes(2);
      expect(matching).toHaveBeenCalledTimes(2);
      expect(other).toHaveBeenCalledOnce();
      unsubscribe();
      binding.claimSession?.(scope.sessionId, headers);
      expect(binding.authorizePending?.(scope.sessionId, headers)).toBe(true);
      await binding.request(scope, {
        operation: 'activate',
        signal: new AbortController().signal,
      });
      authorized = false;
      await expect(binding.request(scope, { operation: 'observe' })).rejects.toThrow('paired device was revoked');
      expect(global).toHaveBeenCalledTimes(2);
      expect(other).toHaveBeenCalledOnce();
      expect(binding.authorizeRecording?.(scope.sessionId, headers)).toBe(false);
    } finally {
      binding.close?.();
    }
  });

  it('rejects finalization without its recording grant', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      binding.claimSession?.(scope.sessionId);
      await expect(binding.request(scope, { operation: 'stop' })).rejects.toThrow('requires its grant');
    } finally {
      binding.close?.();
    }
  });
  it('bounds outstanding IPC work and rejects every pending request on close', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    peer.respond = false;
    try {
      const pending = Array.from({ length: 128 }, () => binding.request(scope, { operation: 'status' }));
      const settled = Promise.allSettled(pending);
      await expect(binding.request(scope, { operation: 'status' })).rejects.toThrow('unavailable or busy');
      binding.close?.();
      expect((await settled).every((result) => result.status === 'rejected' && result.reason instanceof Error)).toBe(
        true,
      );
      expect(peer.listenerCount('message')).toBe(0);
    } finally {
      binding.close?.();
    }
  });

  it.each(['callback', 'disconnected'] as const)('rejects a failed IPC send (%s)', async (mode) => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      if (mode === 'disconnected') peer.connected = false;
      else
        vi.spyOn(peer, 'send').mockImplementationOnce((_message, callback) => {
          callback?.(new Error('IPC failed'));
          return false;
        });
      await expect(binding.request(scope, { operation: 'status' })).rejects.toThrow('disconnected');
    } finally {
      vi.restoreAllMocks();
      // A disconnected transport cannot accept the optional close notification.
      peer.connected = true;
      binding.close?.();
    }
  });

  it('cancels locally even when Desktop disconnects before cancellation can be sent', async () => {
    const peer = new DesktopPeer();
    const binding = (await createComputerUseBinding(peer as never))!;
    peer.respond = false;
    const controller = new AbortController();
    try {
      const pending = binding.request(scope, {
        operation: 'status',
        signal: controller.signal,
      });
      const rejected = expect(pending).rejects.toThrow('cancelled');
      peer.connected = false;
      controller.abort();
      await rejected;
    } finally {
      peer.connected = true;
      binding.close?.();
    }
  });
  it.each([
    { type: 'po:computer-use:response', token: 'a'.repeat(64) },
    { type: 'po:computer-use:ready', token: undefined },
  ])('refuses a mismatched or incomplete capability handshake (%s)', async (reply) => {
    const peer = new DesktopPeer();
    vi.spyOn(peer, 'send').mockImplementationOnce((message) => {
      queueMicrotask(() => peer.emit('message', { ...message, ...reply }));
      return true;
    });
    try {
      expect(await createComputerUseBinding(peer as never)).toBeUndefined();
      expect(peer.listenerCount('message')).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe('approval origin', () => {
    const approvedActivation = (approvalId: string) => ({
      caller: { locality: 'approval', approvalId },
    });
    const setup = async () => {
      const peer = new DesktopPeer();
      const binding = (await createComputerUseBinding(peer as never, {
        isDeviceAuthorized: () => true,
      }))!;
      return { peer, binding };
    };

    it('binds Fast to the exact channel and request without granting approval authority', async () => {
      const { binding } = await setup();
      const id = scope.sessionId;
      const caller = { locality: 'fast', requestId: 'switch', channel: 'phone' };
      const activate = (patch: object = {}) =>
        binding.request(scope, {
          operation: 'activate',
          payload: {
            caller,
            requestId: 'switch',
            target: { scope: 'desktop' },
            access: ['see', 'control', 'hear'],
            traceConsent: false,
            ...patch,
          },
        });
      binding.claimFast!(id, 'switch', 'phone');
      expect(binding.approvalOf!(id)).toBeUndefined();
      binding.releaseApproved!(id, 'switch');
      expect(() => binding.claimApproved!(id, 'switch')).toThrow(/already claimed/u);
      for (const patch of [
        { caller: { ...caller, channel: 'web' } },
        { requestId: 'other' },
        approvedActivation('switch'),
        { access: ['see', 'control', 'hear', 'record'] },
        { traceConsent: true },
        { grantMode: 'live_desktop' },
      ])
        await expect(activate(patch)).rejects.toThrow();
      await expect(activate()).resolves.toBeDefined();
      await expect(activate()).rejects.toThrow(/already used/u);
      binding.releaseFast!(id, 'switch');
      binding.claimApproved!(id, 'switch');
      await expect(activate()).rejects.toThrow(/Fast/u);
      binding.close?.();
    });

    it('claims by transport and activates only with the matching approval', async () => {
      const { binding } = await setup();
      binding.claimApproved?.(scope.sessionId, 'approval-1');
      binding.claimApproved?.(scope.sessionId, 'approval-1');
      expect(binding.approvalOf?.(scope.sessionId)).toBe('approval-1');
      expect(binding.ownsSession?.(scope.sessionId)).toBe(false);
      await expect(
        binding.request(scope, {
          operation: 'activate',
          payload: approvedActivation('other'),
        }),
      ).rejects.toThrow(/approved claim/u);
      await expect(binding.request(scope, { operation: 'activate' })).rejects.toThrow(/approved claim/u);
      await expect(
        binding.request(scope, { operation: 'activate', payload: { caller: { locality: 'local' } } }),
      ).rejects.toThrow(/approved claim/u);
      await expect(
        binding.request(scope, {
          operation: 'activate',
          payload: approvedActivation('approval-1'),
        }),
      ).resolves.toBeDefined();
      binding.close?.();
    });

    it('refuses an unclaimed approval caller, a second approval, and a pinned or delegated session', async () => {
      const { binding } = await setup();
      await expect(
        binding.request(scope, {
          operation: 'activate',
          payload: approvedActivation('a'),
        }),
      ).rejects.toThrow(/not been authorized/u);
      await expect(
        binding.request(scope, { operation: 'activate', payload: { caller: { locality: 'approval' } } }),
      ).rejects.toThrow(/not been authorized/u);
      binding.claimApproved?.('s-approved', 'a');
      binding.releaseApproved?.('s-approved', 'wrong');
      expect(binding.approvalOf?.('s-approved')).toBe('a');
      expect(() => binding.claimApproved?.('s-approved', 'b')).toThrow(/already claimed/u);
      expect(() => binding.claimSession?.('s-approved', new Headers())).toThrow(/approved activation/u);
      binding.releaseApproved?.('s-approved', 'a');
      binding.claimApproved?.('s-approved', 'b');
      binding.claimSession?.('s-native');
      expect(() => binding.claimApproved?.('s-native', 'a')).toThrow(/already claimed/u);
      binding.claimSession?.('s-paired', remoteHeaders('device-a'));
      expect(() => binding.claimApproved?.('s-paired', 'a')).toThrow(/already claimed/u);
      binding.close?.();
    });

    it('keeps the Desktop result code on a refusal', async () => {
      const { peer, binding } = await setup();
      binding.claimApproved?.(scope.sessionId, 'a');
      peer.failCode = 'busy_in_another_session';
      await expect(
        binding.request(scope, {
          operation: 'activate',
          payload: approvedActivation('a'),
        }),
      ).rejects.toMatchObject({
        code: 'busy_in_another_session',
        message: 'busy elsewhere',
      });
      binding.close?.();
    });
  });
});

const policy = {
  enabled: true,
  liveDesktop: {
    enabled: true,
    vision: true,
    control: false,
    hybridInput: false,
    defaultRetention: 'ephemeral',
    cursorSpeed: 'normal',
  },
};
const liveActivation = {
  grantMode: 'live_desktop',
  retention: 'ephemeral',
  activationAttemptId: 'attempt',
  caller: { locality: 'approval', approvalId: 'approval' },
};
it('queries an approved non-Live recorder over the v2 control channel without another observation', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    const payload = { grantId: scope.sessionId + '-grant' };
    await expect(binding.request(scope, { operation: 'lease_status', payload })).rejects.toThrow('authorized');
    binding.claimApproved!(scope.sessionId, 'approval');
    await binding.request(scope, {
      operation: 'activate',
      payload: { caller: liveActivation.caller, access: ['see', 'record'] },
    });
    await expect(binding.request(scope, { operation: 'lease_status', payload })).resolves.toMatchObject({
      ...payload,
      ownedBySession: true,
      recording: 'ended',
    });
    expect(peer.sent.at(-1)).toMatchObject({
      type: 'po:computer-use:control',
      version: 2,
      operation: 'lease_status',
      payload,
    });
    expect(peer.sent.some((message) => message.operation === 'observe')).toBe(false);
    await binding.request(scope, { operation: 'stop', payload });
  } finally {
    binding.close?.();
  }
});

it('negotiates Live and isolates policy revocations from legacy delegations and availability', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never, { isDeviceAuthorized: () => true }))!;
  const legacy = { ...scope, sessionId: 'legacy' };
  const headers = remoteHeaders();
  const changed = vi.fn();
  const update = vi.fn();
  const other = vi.fn();
  try {
    expect(binding.policy).toEqual(policy);
    binding.claimApproved!(scope.sessionId, 'approval');
    binding.claimSession!(legacy.sessionId, headers);
    await binding.request(scope, {
      operation: 'activate',
      payload: liveActivation,
    });
    await binding.request(legacy, { operation: 'activate' });
    const off = binding.subscribe!(changed);
    const unsubscribe = binding.subscribePolicy!(scope.sessionId, update);
    binding.subscribePolicy!(legacy.sessionId, other);
    const grantId = 'session-a-grant';
    const payload = { grantId, bounds: { pid: 2, left: 0, top: 0, width: 800, height: 600 } };
    await expect(
      binding.request(scope, { operation: 'verify_window', payload: { ...payload, grantId: 'other' } }),
    ).rejects.toThrow('unavailable');
    await binding.request(scope, { operation: 'verify_window', payload });
    expect(peer.sent.at(-1)).toMatchObject({
      type: 'po:computer-use:request',
      version: 2,
      operation: 'verify_window',
      payload,
    });
    const event = { sessionId: scope.sessionId, grantId, epoch: 2, event: 'paused' };
    const control = vi.fn();
    binding.subscribeControlEvents!(scope.sessionId, grantId, 1, control);
    peer.emit('message', { type: 'po:computer-use:control-event', version: 2, ...event });
    expect(control).toHaveBeenCalledOnce();
    const next = { ...policy, liveDesktop: { ...policy.liveDesktop, vision: false } };
    const revokedGrants = [{ sessionId: scope.sessionId, grantId, reason: 'vision_disabled' }];
    peer.emit('message', { type: 'po:computer-use:policy', version: 2, policy: next, revokedGrants });
    await expect(binding.request(scope, { operation: 'verify_window', payload })).rejects.toThrow('unavailable');
    expect(changed).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ policy: next, revokedGrants });
    expect(other).toHaveBeenCalledWith({ policy: next, revokedGrants: [] });
    expect(binding.authorizeSession!(scope.sessionId, headers)).toBe(false);
    expect(binding.authorizeSession!(legacy.sessionId, headers)).toBe(true);
    peer.emit('message', { type: 'po:computer-use:control-event', version: 2, ...event });
    expect(control).toHaveBeenCalledOnce();
    unsubscribe();
    off();
  } finally {
    binding.close!();
  }
});

it('retains only validated sequence errors and keeps emergency stop independent of full control and request pools', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    binding.claimSession!(scope.sessionId);
    peer.failCode = 'fence';
    peer.details = { preExecution: true, authoritativeNextSequence: 5 };
    await expect(binding.request(scope, { operation: 'act' })).rejects.toMatchObject({
      code: 'fence',
      details: peer.details,
    });
    for (const details of [
      { preExecution: false },
      { preExecution: true, authoritativeNextSequence: -1 },
      { preExecution: true, extra: 1 },
    ]) {
      peer.details = details;
      await expect(binding.request(scope, { operation: 'act' })).rejects.toMatchObject({
        code: 'fence',
        details: undefined,
      });
    }
    peer.respond = false;
    const waiting = Promise.allSettled([
      ...Array.from({ length: 128 }, () => binding.request(scope, { operation: 'status' })),
      ...Array.from({ length: 16 }, () => binding.request(scope, { operation: 'pause' })),
    ]);
    await expect(binding.request(scope, { operation: 'resume' })).rejects.toThrow('busy');
    peer.respond = true;
    peer.failCode = undefined;
    const payload = { activationAttemptId: 'attempt', revocationGeneration: 1 };
    await binding.request(scope, { operation: 'emergency_stop', payload, signal: AbortSignal.abort() });
    expect(peer.sent.at(-1)).toMatchObject({ type: 'po:computer-use:emergency-stop', version: 2, payload });
    binding.close!();
    await waiting;
  } finally {
    binding.close!();
  }
});

it.each([undefined, 10, '11', 12])(
  'requires an update for Live protocol %s without blocking Stop',
  async (protocol) => {
    const peer = new DesktopPeer();
    peer.policy = policy;
    peer.liveDesktopProtocol = protocol;
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      binding.claimApproved!(scope.sessionId, 'approval');
      await expect(binding.request(scope, { operation: 'activate', payload: liveActivation })).rejects.toThrow(
        'Update Po Desktop',
      );
      expect(peer.sent).toHaveLength(1);
      await binding.request(scope, {
        operation: 'emergency_stop',
        payload: { activationAttemptId: 'attempt', revocationGeneration: 1 },
      });
      expect(peer.sent.at(-1)?.type).toBe('po:computer-use:emergency-stop');
      await binding.request(scope, { operation: 'activate', payload: { caller: liveActivation.caller } });
      await binding.request(scope, { operation: 'stop', payload: { grantId: 'session-a-grant' } });
      expect(peer.sent.at(-1)?.operation).toBe('stop');
    } finally {
      binding.close!();
    }
  },
);

it.each(['action_refused', 'app_reply_timeout'])(
  'preserves only validated %s action receipts over IPC',
  async (code) => {
    const peer = new DesktopPeer();
    peer.policy = policy;
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      binding.claimApproved!(scope.sessionId, 'approval');
      await binding.request(scope, { operation: 'activate', payload: liveActivation });
      const executionFence = { epoch: 1, fingerprint: 'a'.repeat(64), authorizedAt: Date.now() };
      const payload = {
        grantId: 'session-a-grant',
        epoch: 1,
        sequence: 1,
        executionFence,
        action: { kind: 'press', elementRef: 'item', snapshotId: 'snap' },
      };
      peer.failCode = code;
      peer.details = { sequence: 1, authoritativeNextSequence: 2 };
      await expect(binding.request(scope, { operation: 'act', payload })).rejects.toMatchObject({
        _tag: 'PoComputerUseHostError',
        code,
        details: peer.details,
      });
      expect(peer.sent.at(-1)).toMatchObject({ operation: 'act', payload });
      for (const details of [
        { sequence: 0, authoritativeNextSequence: 1 },
        { sequence: 1, authoritativeNextSequence: 3 },
        { sequence: 1, authoritativeNextSequence: 2, extra: true },
        { sequence: 1, authoritativeNextSequence: 2, preExecution: true },
        { sequence: Number.MAX_SAFE_INTEGER, authoritativeNextSequence: Number.MAX_SAFE_INTEGER + 1 },
      ]) {
        peer.details = details;
        await expect(binding.request(scope, { operation: 'act', payload })).rejects.toMatchObject({
          code,
          details: undefined,
        });
      }
    } finally {
      binding.close!();
    }
  },
);

it('rejects Live activation on v1 without blocking ordinary Stop', async () => {
  const peer = new DesktopPeer();
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    binding.claimSession!(scope.sessionId);
    await expect(
      binding.request(scope, { operation: 'activate', payload: { grantMode: 'live_desktop' } }),
    ).rejects.toThrow('Update Po Desktop');
    await expect(binding.request(scope, { operation: 'verify_window' })).rejects.toThrow('v2');
    expect(peer.sent).toHaveLength(1);
    await binding.request(scope, { operation: 'stop', payload: { grantId: 'legacy' } });
    expect(peer.sent.at(-1)).toMatchObject({ version: 1, operation: 'stop' });
  } finally {
    binding.close!();
  }
});
it('requires an exact Live approval even for owned sessions and stops a pending attempt after claim release', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    const owned = { ...scope, sessionId: 'owned' };
    binding.claimSession!(owned.sessionId);
    const activate = (session: typeof scope, payload: unknown) =>
      binding.request(session, { operation: 'activate', payload });
    await expect(activate(owned, { ...liveActivation, caller: undefined })).rejects.toThrow('approved claim');
    await expect(activate(owned, liveActivation)).rejects.toThrow('approved claim');
    binding.claimApproved!(scope.sessionId, 'approval');
    await expect(
      activate(scope, { ...liveActivation, caller: { locality: 'approval', approvalId: 'wrong' } }),
    ).rejects.toThrow('approved claim');
    peer.respond = false;
    const pending = activate(scope, liveActivation);
    expect(peer.sent.at(-1)).toMatchObject({ operation: 'activate', payload: { activationAttemptId: 'attempt' } });
    expect(peer.sent.at(-1)).not.toHaveProperty('payload.caller');
    await Promise.resolve();
    binding.releaseApproved!(scope.sessionId, 'approval');
    peer.respond = true;
    await expect(
      binding.request(scope, { operation: 'emergency_stop', payload: { activationAttemptId: 'unrelated' } }),
    ).rejects.toThrow('not been authorized');
    await binding.request(scope, {
      operation: 'emergency_stop',
      payload: { activationAttemptId: 'attempt', revocationGeneration: 1 },
    });
    expect(peer.sent.at(-1)?.type).toBe('po:computer-use:emergency-stop');
    binding.close!();
    await expect(pending).rejects.toThrow('disconnected');
  } finally {
    binding.close!();
  }
});

it('retains uncertain attempts across removal and deduplicates only an outstanding emergency stop', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  const key = { activationAttemptId: 'attempt', grantId: 'session-a-grant' };
  const target = { sessionId: scope.sessionId, ...key };
  try {
    binding.claimApproved!(scope.sessionId, 'approval');
    await binding.request(scope, { operation: 'activate', payload: liveActivation });
    binding.forgetSession!(scope.sessionId);
    expect(binding.pendingRevocation!(scope.sessionId)).toEqual(key);
    expect(await binding.stopGrant!({ ...target, grantId: 'wrong' })).toBe(false);
    expect(await binding.stopGrant!({ ...target, activationAttemptId: 'wrong' })).toBe(false);
    peer.receipt = 'no_grant_created';
    expect(await Promise.all([binding.stopGrant!(target), binding.stopGrant!(target)])).toEqual([false, false]);
    expect(peer.sent.filter((m) => m.operation === 'emergency_stop')).toHaveLength(1);
    expect(await binding.verifyRevoked!(target)).toBe(false);
    await expect(binding.request(scope, { operation: 'resume', payload: { grantId: key.grantId } })).rejects.toThrow(
      'revoked',
    );
    peer.receipt = 'confirmed_revoked';
    expect(await binding.stopGrant!(target)).toBe(true);
    expect(await binding.verifyRevoked!(target)).toBe(true);
    expect(binding.pendingRevocation!(scope.sessionId)).toBeUndefined();
    expect(peer.sent.filter((m) => m.operation === 'emergency_stop')).toHaveLength(2);
    peer.emit('disconnect');
    expect(binding.revocationFailure).toBe('desktop_ipc_closed');
    expect(await binding.stopGrant!(target)).toBe(false);
  } finally {
    binding.close!();
  }
});

const grantId = 'session-a-grant';
const ordinaryActivation = { caller: liveActivation.caller, traceConsent: true };
const stops = (peer: DesktopPeer) =>
  peer.sent.filter((message) => ['stop', 'emergency_stop'].includes(message.operation ?? ''));

it.each([
  ['ordinary', ordinaryActivation, 'stop'],
  ['Live', liveActivation, 'emergency_stop'],
] as const)('stops %s exactly once on plugin restart', async (_, payload, operation) => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  peer.receipt = 'confirmed_revoked';
  const binding = (await createComputerUseBinding(peer as never))!;
  const imported = vi.spyOn(ComputerUseRecordingStore.prototype, 'importStop');
  try {
    binding.claimApproved!(scope.sessionId, 'approval');
    await binding.request(scope, { operation: 'activate', payload });
    binding.releaseApproved!(scope.sessionId, 'wrong');
    expect(stops(peer)).toEqual([]);
    binding.releaseApproved!(scope.sessionId, 'approval');
    binding.releaseApproved!(scope.sessionId, 'approval');
    expect(stops(peer)).toMatchObject([
      {
        operation,
        sessionId: scope.sessionId,
        payload: { grantId, ...(operation === 'stop' ? {} : { activationAttemptId: 'attempt' }) },
      },
    ]);
    if (operation === 'stop') {
      await vi.waitFor(() =>
        expect(imported).toHaveBeenCalledExactlyOnceWith(
          scope.sessionId,
          grantId,
          expect.objectContaining({ stopped: true }),
          { trace: true },
        ),
      );
    } else {
      await vi.waitFor(() => expect(binding.pendingRevocation!(scope.sessionId)).toBeUndefined());
      expect(imported).not.toHaveBeenCalled();
    }
  } finally {
    imported.mockRestore();
    binding.close!();
  }
});

it.each(['ordinary', 'Live'] as const)('does not duplicate a pending or confirmed %s Stop on release', async (kind) => {
  for (const pending of [false, true]) {
    const peer = new DesktopPeer();
    peer.policy = policy;
    peer.receipt = 'confirmed_revoked';
    const binding = (await createComputerUseBinding(peer as never))!;
    try {
      binding.claimApproved!(scope.sessionId, 'approval');
      await binding.request(scope, {
        operation: 'activate',
        payload: kind === 'Live' ? liveActivation : ordinaryActivation,
      });
      const stop =
        kind === 'Live'
          ? binding.stopGrant!({ sessionId: scope.sessionId, activationAttemptId: 'attempt', grantId })
          : binding.request(scope, { operation: 'stop', payload: { grantId } });
      if (!pending) await stop;
      binding.releaseApproved!(scope.sessionId, 'approval');
      await expect(stop).resolves.toEqual(kind === 'Live' ? true : { stopped: true });
      expect(stops(peer)).toHaveLength(1);
    } finally {
      binding.close!();
    }
  }
});

it('stops a late ordinary grant without disturbing the replacement claim', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    binding.claimApproved!(scope.sessionId, 'approval');
    const activation = binding.request(scope, { operation: 'activate', payload: ordinaryActivation });
    binding.releaseApproved!(scope.sessionId, 'approval');
    binding.claimApproved!(scope.sessionId, 'next');
    await expect(activation).rejects.toThrow('revoked');
    expect(binding.approvalOf!(scope.sessionId)).toBe('next');
    binding.releaseApproved!(scope.sessionId, 'next');
    expect(stops(peer)).toMatchObject([{ operation: 'stop', payload: { grantId } }]);
  } finally {
    binding.close!();
  }
});

it('quarantines an unconfirmed Live stop without retrying on release', async () => {
  const peer = new DesktopPeer();
  peer.policy = policy;
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    binding.claimApproved!(scope.sessionId, 'approval');
    await binding.request(scope, { operation: 'activate', payload: liveActivation });
    expect(await binding.stopGrant!({ sessionId: scope.sessionId, activationAttemptId: 'attempt', grantId })).toBe(
      false,
    );
    binding.releaseApproved!(scope.sessionId, 'approval');
    expect(stops(peer)).toHaveLength(1);
    expect(binding.pendingRevocation!(scope.sessionId)).toEqual({ activationAttemptId: 'attempt', grantId });
    binding.claimApproved!(scope.sessionId, 'next');
    await expect(
      binding.request(scope, {
        operation: 'activate',
        payload: { caller: { locality: 'approval', approvalId: 'next' } },
      }),
    ).rejects.toThrow('already in progress');
  } finally {
    binding.close!();
  }
});

describe('Desktop frame pipe capability', () => {
  it('opens the frame pipe only after v2 handshake advertises fd 4 and closes it on teardown', async () => {
    const closePipe = vi.fn();
    let handlers: { onData: (chunk: Uint8Array) => void; onClose: () => void } | undefined;
    const original = cliHost.openDesktopFramePipe;
    const openSpy = vi.fn((next: { readonly onData: (chunk: Uint8Array) => void; readonly onClose: () => void }) => {
      handlers = next;
      return { close: closePipe };
    });
    Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: openSpy, configurable: true });
    try {
      const peer = new DesktopPeer();
      peer.policy = policy;
      peer.frameFd = 4;
      const binding = (await createComputerUseBinding(peer as never))!;
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(binding.subscribeFrames).toBeDefined();
      expect(binding.available).toBe(true);
      handlers!.onClose();
      expect(binding.available).toBe(false);
      expect(closePipe).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: original, configurable: true });
    }
  });

  it('does not open the frame pipe when frameFd is not 4', async () => {
    const original = cliHost.openDesktopFramePipe;
    const openSpy = vi.fn();
    Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: openSpy, configurable: true });
    try {
      const peer = new DesktopPeer();
      peer.policy = policy;
      peer.frameFd = 5;
      const binding = (await createComputerUseBinding(peer as never))!;
      try {
        expect(openSpy).not.toHaveBeenCalled();
        expect(binding.subscribeFrames).toBeUndefined();
      } finally {
        binding.close!();
      }
    } finally {
      Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: original, configurable: true });
    }
  });

  it('returns undefined when frameFd is 4 but openDesktopFramePipe is unavailable', async () => {
    const original = cliHost.openDesktopFramePipe;
    Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: undefined, configurable: true });
    try {
      const peer = new DesktopPeer();
      peer.policy = policy;
      peer.frameFd = 4;
      expect(await createComputerUseBinding(peer as never)).toBeUndefined();
    } finally {
      Object.defineProperty(cliHost, 'openDesktopFramePipe', { value: original, configurable: true });
    }
  });
});
