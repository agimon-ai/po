import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  return {
    listeners,
    openTransport: vi.fn(),
    closeTransport: vi.fn(),
    request: vi.fn(),
    cancelRequest: vi.fn(),
    openSocket: vi.fn(),
    sendSocket: vi.fn(async (): Promise<void> => undefined),
    closeSocket: vi.fn(),
    openRelayTransport: vi.fn(),
    openRelaySocket: vi.fn(),
    sendSocketText: vi.fn(async (): Promise<void> => undefined),
    addListener: vi.fn((_name: string, listener: (event: unknown) => void) => {
      listeners.add(listener);
      return { remove: vi.fn(() => listeners.delete(listener)) };
    }),
  };
});
vi.mock('expo-modules-core', () => ({ requireNativeModule: () => native }));

import { createRelaySocketTransport, isLanTlsTrustError, LAN_TLS_TRUST_ERROR_CODE } from '../modules/po-lan-tls';
import { isRelayTrustError, RELAY_TRUST_ERROR_CODE } from '../src/services/relayTransport/route';

const origin = 'https://cloud.example.com';
const route = '/api/private-relay/team-1/host.a:1';
const address = 'wss://cloud.example.com/api/private-relay/team-1/host.a:1?role=client';
const encode = (bytes: number[]) => Buffer.from(bytes).toString('base64');
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function emit(event: Record<string, unknown>) {
  for (const listener of native.listeners) listener(event);
}
function opened() {
  const transport = createRelaySocketTransport(origin, route);
  const socket = new transport.Socket(address);
  const [transportId, socketId] = native.openRelaySocket.mock.lastCall as [string, string, string];
  const base = { transportId, socketId };
  return { transport, socket, transportId, socketId, base };
}
function connected() {
  const context = opened();
  const events: unknown[] = [];
  context.socket.onopen = () => events.push('open');
  context.socket.onmessage = (event) => events.push(event.data);
  context.socket.onerror = (event) => events.push({ error: event });
  context.socket.onclose = (event) => events.push({ close: event.code });
  emit({ ...context.base, kind: 'open', url: address });
  return { ...context, events };
}

beforeEach(() => {
  vi.clearAllMocks();
  native.listeners.clear();
  native.sendSocket.mockReset().mockImplementation(async () => undefined);
  native.sendSocketText.mockReset().mockImplementation(async () => undefined);
});

describe('relay socket setup', () => {
  it.each([
    'http://cloud.example.com',
    'https://cloud.example.com/path',
    'https://u:p@cloud.example.com',
    'https://cloud.example.com?x=1',
  ])('refuses the origin %s', (bad) => {
    expect(() => createRelaySocketTransport(bad, route)).toThrow();
  });

  it.each([
    '/api/ws',
    '/api/private-relay/team',
    '/api/private-relay/a/b/c',
    '//evil/api/private-relay/a/b',
    '/api/private-relay/a b/c',
  ])('refuses the route %s', (bad) => {
    expect(() => createRelaySocketTransport(origin, bad)).toThrow();
  });

  it('opens one system-trust relay transport and never touches the pinned LAN calls', () => {
    const { transportId } = opened();
    expect(native.openRelayTransport).toHaveBeenCalledOnce();
    expect(native.openRelayTransport).toHaveBeenCalledWith(transportId, address);
    expect(native.openRelaySocket).toHaveBeenCalledWith(transportId, expect.any(String), address);
    expect(native.openTransport).not.toHaveBeenCalled();
    expect(native.openSocket).not.toHaveBeenCalled();
    expect(native.request).not.toHaveBeenCalled();
  });

  it.each([
    'wss://cloud.example.com/api/private-relay/team-1/host.a:1',
    'wss://cloud.example.com/api/private-relay/team-1/host.a:1?role=host',
    'wss://cloud.example.com/api/private-relay/team-1/other?role=client',
    'wss://other.example.com/api/private-relay/team-1/host.a:1?role=client',
    'ws://cloud.example.com/api/private-relay/team-1/host.a:1?role=client',
    'https://cloud.example.com/api/private-relay/team-1/host.a:1?role=client',
    `${address}#x`,
    `${address}&capability=secret`,
  ])('refuses to dial %s before anything reaches native code', (url) => {
    const transport = createRelaySocketTransport(origin, route);
    expect(() => new transport.Socket(url)).toThrow(RELAY_TRUST_ERROR_CODE);
    expect(native.openRelayTransport).not.toHaveBeenCalled();
    expect(native.openRelaySocket).not.toHaveBeenCalled();
  });

  it.each(['openRelayTransport', 'openRelaySocket', 'sendSocketText'] as const)(
    'fails closed with a trust refusal when the native build lacks %s',
    async (name) => {
      const original = native[name];
      (native as Record<string, unknown>)[name] = undefined;
      try {
        const transport = createRelaySocketTransport(origin, route);
        const socket = new transport.Socket(address);
        const events: unknown[] = [];
        socket.onopen = () => events.push('open');
        socket.onerror = (event) => events.push(event);
        socket.onclose = (event) => events.push(event.code);
        await flush();
        expect(events).toEqual([expect.objectContaining({ code: RELAY_TRUST_ERROR_CODE }), 1006]);
        expect(original).not.toHaveBeenCalled();
      } finally {
        (native as Record<string, unknown>)[name] = original;
      }
    },
  );
});

describe('relay socket address confirmation', () => {
  it('raises open only when the socket confirms the exact address', () => {
    const { socket, events } = connected();
    expect(events).toEqual(['open']);
    expect(socket.readyState).toBe(1);
    expect(socket.url).toBe(address);
  });

  it.each([
    undefined,
    'wss://cloud.example.com/api/private-relay/team-1/host.a:1?role=host',
    'wss://evil.example.com/api/private-relay/team-1/host.a:1?role=client',
    'wss://cloud.example.com/login?role=client',
  ])('never raises open for a socket that reports %s, so no capability can follow', (url) => {
    const { socket, base, transportId, socketId } = opened();
    const events: unknown[] = [];
    socket.onopen = () => events.push('open');
    socket.onerror = (event) => events.push(event);
    socket.onclose = (event) => events.push(event.code);
    emit({ ...base, kind: 'open', ...(url === undefined ? {} : { url }) });
    expect(events).toEqual([expect.objectContaining({ code: RELAY_TRUST_ERROR_CODE }), 1006]);
    expect(socket.readyState).toBe(3);
    expect(() => socket.send('{"type":"join"}')).toThrow('not open');
    expect(native.closeSocket).toHaveBeenCalledWith(transportId, socketId);
    expect(native.sendSocketText).not.toHaveBeenCalled();
  });

  it('ignores events for another transport or socket', () => {
    const { socket, events } = connected();
    emit({ transportId: 'other', socketId: 'x', kind: 'close', code: 1008 });
    emit({ transportId: 'other', socketId: 'x', kind: 'message', text: 'hi' });
    expect(events).toEqual(['open']);
    expect(socket.readyState).toBe(1);
  });
});

describe('relay socket frames', () => {
  it('sends text and binary frames natively, one at a time and in order', async () => {
    const { socket, transportId, socketId } = connected();
    const order: string[] = [];
    native.sendSocketText.mockImplementation(async () => {
      await flush();
      order.push('text');
    });
    native.sendSocket.mockImplementation(async () => {
      order.push('binary');
    });
    socket.send('{"type":"join"}');
    socket.send(Uint8Array.of(1, 2, 3).buffer);
    socket.send('{"type":"hello"}');
    expect(socket.bufferedAmount).toBeGreaterThan(0);
    await vi.waitFor(() => expect(order).toEqual(['text', 'binary', 'text']));
    await flush();
    expect(native.sendSocketText).toHaveBeenNthCalledWith(1, transportId, socketId, '{"type":"join"}');
    expect(native.sendSocket).toHaveBeenCalledWith(transportId, socketId, encode([1, 2, 3]));
    expect(socket.bufferedAmount).toBe(0);
  });

  it('refuses a non-text, non-ArrayBuffer frame and any send before open', () => {
    const { socket } = opened();
    expect(() => socket.send('early')).toThrow('not open');
    emit({
      transportId: native.openRelaySocket.mock.lastCall![0],
      socketId: native.openRelaySocket.mock.lastCall![1],
      kind: 'open',
      url: address,
    });
    expect(() => socket.send(Uint8Array.of(1) as unknown as ArrayBuffer)).toThrow(TypeError);
  });

  it('closes a socket whose send queue or frame is too large instead of buffering it', () => {
    const { socket, events, transportId, socketId } = connected();
    socket.send(new ArrayBuffer(256 * 1024 + 1));
    expect(events).toEqual([
      'open',
      { error: expect.objectContaining({ message: expect.stringContaining('queue') }) },
      { close: 1006 },
    ]);
    expect(native.closeSocket).toHaveBeenCalledWith(transportId, socketId);
  });

  it('reads text and binary messages and refuses an oversized one', () => {
    const { events, base, transportId, socketId } = connected();
    emit({ ...base, kind: 'message', text: '{"type":"ready"}' });
    emit({ ...base, kind: 'message', base64: encode([9, 8, 7]) });
    const [, text, binary] = events as [string, string, ArrayBuffer];
    expect(text).toBe('{"type":"ready"}');
    expect(Array.from(new Uint8Array(binary))).toEqual([9, 8, 7]);
    emit({ ...base, kind: 'message', text: 'x'.repeat(256 * 1024 + 1) });
    expect(events.at(-1)).toEqual({ close: 1006 });
    expect(native.closeSocket).toHaveBeenCalledWith(transportId, socketId);
  });

  it('rejects a send that natively fails and closes the socket', async () => {
    const { socket, events } = connected();
    native.sendSocketText.mockRejectedValueOnce(new Error('The relay socket send failed.'));
    socket.send('{"type":"join"}');
    await vi.waitFor(() => expect(events).toContainEqual({ close: 1006 }));
    expect(socket.bufferedAmount).toBe(0);
  });
});

describe('relay socket endings', () => {
  it('reports the server close code, so a refused join is told apart from a dropped connection', () => {
    const { events, base, socket } = connected();
    emit({ ...base, kind: 'close', code: 1008 });
    expect(events).toEqual(['open', { close: 1008 }]);
    expect(socket.readyState).toBe(3);
  });

  it('reports an abnormal end when native names no close code', () => {
    const { events, base } = connected();
    emit({ ...base, kind: 'close' });
    expect(events.at(-1)).toEqual({ close: 1006 });
  });

  it('maps a native certificate refusal to a relay trust error that is never retried', () => {
    const { events, base } = connected();
    emit({
      ...base,
      kind: 'error',
      code: LAN_TLS_TRUST_ERROR_CODE,
      message: `${LAN_TLS_TRUST_ERROR_CODE}: The relay redirected the request.`,
    });
    const { error } = events.at(-2) as { error: { code: string; message: string } };
    expect(error.code).toBe(RELAY_TRUST_ERROR_CODE);
    expect(isRelayTrustError(error)).toBe(true);
    expect(isRelayTrustError(new Error(error.message))).toBe(true);
    expect(isLanTlsTrustError(error)).toBe(false);
    expect(error.message).toContain('redirected');
    expect(events.at(-1)).toEqual({ close: 1006 });
  });

  it('keeps an ordinary network failure retryable', () => {
    const { events, base } = connected();
    emit({ ...base, kind: 'error', code: 'ERR_PO_LAN_TLS', message: 'The LAN computer could not be reached.' });
    const { error } = events.at(-2) as { error: { code?: string; message: string } };
    expect(error.code).not.toBe(RELAY_TRUST_ERROR_CODE);
    expect(isRelayTrustError(error)).toBe(false);
  });

  it('close() asks native to close once and reports a clean close', () => {
    const { socket, events, transportId, socketId } = connected();
    socket.close();
    socket.close();
    expect(native.closeSocket).toHaveBeenCalledTimes(1);
    expect(native.closeSocket).toHaveBeenCalledWith(transportId, socketId);
    expect(events.at(-1)).toEqual({ close: 1000 });
  });

  it('closing the transport closes its sockets and native session, and later sockets fail closed', async () => {
    const { transport, events, transportId } = connected();
    transport.close();
    transport.close();
    expect(events.at(-1)).toEqual({ close: 1000 });
    expect(native.closeTransport).toHaveBeenCalledOnce();
    expect(native.closeTransport).toHaveBeenCalledWith(transportId);
    native.openRelaySocket.mockClear();
    const late = new transport.Socket(address);
    const lateEvents: unknown[] = [];
    late.onerror = (event) => lateEvents.push(event);
    late.onclose = (event) => lateEvents.push(event.code);
    await flush();
    expect(lateEvents.at(-1)).toBe(1006);
    expect(native.openRelaySocket).not.toHaveBeenCalled();
  });
});
