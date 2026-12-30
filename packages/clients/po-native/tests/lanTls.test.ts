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
    addListener: vi.fn((_name: string, listener: (event: unknown) => void) => {
      listeners.add(listener);
      return { remove: vi.fn(() => listeners.delete(listener)) };
    }),
  };
});
vi.mock('expo-modules-core', () => ({ requireNativeModule: () => native }));

import { createPinnedLanTransport, isLanTlsTrustError, LAN_TLS_TRUST_ERROR_CODE } from '../modules/po-lan-tls';
import { attachTransportProgress } from '../src/adapters/remoteHttp';

const origin = 'https://192.168.1.20:7634';
const pin = 'A'.repeat(43);
const cookie = '__Host-po_device=abc';
const encode = (text: string) => Buffer.from(text).toString('base64');

function emit(event: Record<string, unknown>) {
  for (const listener of native.listeners) listener(event);
}
function opened() {
  const transport = createPinnedLanTransport(origin, pin);
  const socket = new transport.Socket(`wss://192.168.1.20:7634/api/ws`, null, {
    headers: { Origin: origin, Cookie: cookie },
  });
  const [transportId, socketId] = native.openSocket.mock.lastCall as [string, string];
  return { transport, socket, transportId, socketId };
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  native.listeners.clear();
  // A reset, not a clear: an unused once-implementation must not leak into the next test.
  native.request.mockReset();
  native.sendSocket.mockReset();
  native.sendSocket.mockImplementation(async () => undefined);
});

describe('pinned LAN transport setup', () => {
  it('refuses a malformed pin or an origin that is not a bare HTTPS root', () => {
    expect(() => createPinnedLanTransport(origin, 'short')).toThrow('pin');
    expect(() => createPinnedLanTransport(origin, `${'A'.repeat(42)}=`)).toThrow('pin');
    expect(() => createPinnedLanTransport('http://192.168.1.20:7634', pin)).toThrow('HTTPS');
    expect(() => createPinnedLanTransport(`${origin}/pair`, pin)).toThrow('path');
    expect(() => createPinnedLanTransport('https://user:pass@192.168.1.20', pin)).toThrow('credentials');
    expect(native.openTransport).not.toHaveBeenCalled();
  });
});

describe('pinned LAN fetch', () => {
  it('sends the request natively and rebuilds status, headers, set-cookie and body', async () => {
    native.request.mockResolvedValue({
      status: 200,
      headers: [
        ['content-type', 'application/json'],
        ['set-cookie', `${cookie}; Secure; HttpOnly`],
      ],
      bodyBase64: encode('{"ok":true}'),
    });
    const { fetch: pinned } = createPinnedLanTransport(origin, pin);
    const response = await pinned(`${origin}/api/remote/request`, {
      method: 'post',
      headers: new Headers({ Origin: origin, 'Content-Type': 'application/json' }),
      credentials: 'omit',
      redirect: 'error',
      body: '{"a":1}',
    });
    expect(native.openTransport).toHaveBeenCalledWith(expect.any(String), origin, pin);
    const call = native.request.mock.calls[0]!;
    expect(call.slice(2, 6)).toEqual([
      'POST',
      `${origin}/api/remote/request`,
      [
        ['content-type', 'application/json'],
        ['origin', origin],
      ],
      encode('{"a":1}'),
    ]);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain(cookie);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('answers bodiless statuses without a body and sends no body for a GET', async () => {
    native.request.mockResolvedValue({ status: 204, headers: [], bodyBase64: '' });
    const { fetch: pinned } = createPinnedLanTransport(origin, pin);
    const response = await pinned(`${origin}/api/ping`);
    expect(response.status).toBe(204);
    expect(native.request.mock.calls[0]![5]).toBeNull();
  });

  it('only reaches its paired host, with plain requests it can bound', async () => {
    const { fetch: pinned } = createPinnedLanTransport(origin, pin);
    await expect(pinned('https://192.168.1.21:7634/x')).rejects.toThrow('paired host');
    await expect(pinned('https://192.168.1.20:7635/x')).rejects.toThrow('paired host');
    await expect(pinned('http://192.168.1.20:7634/x')).rejects.toThrow('paired host');
    await expect(pinned('https://u:p@192.168.1.20:7634/x')).rejects.toThrow('paired host');
    await expect(pinned(`${origin}/x`, { redirect: 'follow' })).rejects.toThrow('redirects');
    await expect(pinned(`${origin}/x`, { method: 'GET', body: 'x' })).rejects.toThrow('body');
    await expect(pinned(`${origin}/x`, { method: 'TRACE' })).rejects.toThrow('method');
    await expect(pinned(`${origin}/x`, { headers: { Host: 'evil' } })).rejects.toThrow('header');
    await expect(pinned(`${origin}/x`, { method: 'POST', body: new Uint8Array(8 * 1024 * 1024 + 1) })).rejects.toThrow(
      'too large',
    );
    expect(native.request).not.toHaveBeenCalled();
  });

  it('keeps the trust code from a rejected call, by code or by message', async () => {
    const { fetch: pinned } = createPinnedLanTransport(origin, pin);
    native.request.mockRejectedValueOnce(Object.assign(new Error('pin mismatch'), { code: LAN_TLS_TRUST_ERROR_CODE }));
    const coded = await pinned(`${origin}/x`).catch((error: unknown) => error);
    expect(coded).toMatchObject({ code: LAN_TLS_TRUST_ERROR_CODE });
    expect((coded as Error).message).toContain(LAN_TLS_TRUST_ERROR_CODE);
    expect(isLanTlsTrustError(coded)).toBe(true);

    native.request.mockRejectedValueOnce(new Error(`${LAN_TLS_TRUST_ERROR_CODE}: bad host name`));
    const worded = await pinned(`${origin}/x`).catch((error: unknown) => error);
    expect(worded).toMatchObject({ code: LAN_TLS_TRUST_ERROR_CODE });

    native.request.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'ERR_PO_LAN_TLS' }));
    const down = await pinned(`${origin}/x`).catch((error: unknown) => error);
    expect(down).toMatchObject({ code: 'ERR_PO_LAN_TLS' });
    expect(isLanTlsTrustError(down)).toBe(false);

    // Text that only mentions the code, as a server or a wrapper might, is not a trust refusal.
    native.request.mockRejectedValueOnce(new Error(`The host said ${LAN_TLS_TRUST_ERROR_CODE}: not really`));
    const mention = await pinned(`${origin}/x`).catch((error: unknown) => error);
    expect(isLanTlsTrustError(mention)).toBe(false);
    expect(isLanTlsTrustError(new Error(`x ${LAN_TLS_TRUST_ERROR_CODE}`))).toBe(false);
  });

  it('cancels natively on abort and reports the caller reason, never a trust failure', async () => {
    native.request.mockReturnValue(new Promise(() => undefined));
    const { fetch: pinned } = createPinnedLanTransport(origin, pin);
    const controller = new AbortController();
    const reason = new Error('stopped by the caller');
    const pending = pinned(`${origin}/x`, { signal: controller.signal });
    const [transportId, requestId] = native.request.mock.calls[0]!;
    controller.abort(reason);
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBe(reason);
    expect(isLanTlsTrustError(error)).toBe(false);
    expect(native.cancelRequest).toHaveBeenCalledWith(transportId, requestId);

    const early = new AbortController();
    early.abort(new Error('already aborted'));
    await expect(pinned(`${origin}/x`, { signal: early.signal })).rejects.toThrow('already aborted');
    expect(native.request).toHaveBeenCalledTimes(1);
  });

  it('is unusable once closed', async () => {
    const transport = createPinnedLanTransport(origin, pin);
    native.request.mockResolvedValue({ status: 200, headers: [], bodyBase64: '' });
    await transport.fetch(`${origin}/x`);
    transport.close();
    transport.close();
    expect(native.closeTransport).toHaveBeenCalledTimes(1);
    await expect(transport.fetch(`${origin}/x`)).rejects.toThrow('closed');
  });
});

describe('pinned LAN socket', () => {
  it('opens only the Po socket path of its host, with Origin and Cookie and nothing else', () => {
    const transport = createPinnedLanTransport(origin, pin);
    const headers = { Origin: origin, Cookie: cookie };
    const open =
      (url: string, protocols: string[] | null = null, extra: Record<string, string> = headers) =>
      () =>
        new transport.Socket(url, protocols, { headers: extra });
    expect(open('ws://192.168.1.20:7634/api/ws')).toThrow('paired host');
    expect(open('wss://192.168.1.21:7634/api/ws')).toThrow('paired host');
    expect(open('wss://192.168.1.20:7634/other')).toThrow('socket path');
    expect(open('wss://192.168.1.20:7634/api/ws?x=1')).toThrow('socket path');
    expect(open('wss://192.168.1.20:7634/api/ws', ['po'])).toThrow('sub-protocols');
    expect(open('wss://192.168.1.20:7634/api/ws', null, { Authorization: 'x' })).toThrow('cannot be set');
    expect(open('wss://192.168.1.20:7634/api/ws', null, { Origin: 'https://evil.example' })).toThrow('origin');
    expect(native.openSocket).not.toHaveBeenCalled();

    new transport.Socket('wss://192.168.1.20:7634/api/ws', null, { headers });
    expect(native.openSocket).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      'wss://192.168.1.20:7634/api/ws',
      [
        ['origin', origin],
        ['cookie', cookie],
      ],
    );
  });

  it('delivers open and messages, as text or as an ArrayBuffer', () => {
    const { socket, transportId, socketId } = opened();
    const messages: unknown[] = [];
    const onopen = vi.fn();
    socket.onopen = onopen;
    socket.onmessage = ({ data }) => messages.push(data);
    emit({ transportId, socketId, kind: 'open' });
    emit({ transportId, socketId, kind: 'message', text: 'hello' });
    emit({ transportId, socketId, kind: 'message', base64: Buffer.from([1, 2, 3]).toString('base64') });
    expect(onopen).toHaveBeenCalledOnce();
    expect(messages[0]).toBe('hello');
    expect(Array.from(new Uint8Array(messages[1] as ArrayBuffer))).toEqual([1, 2, 3]);
  });

  it('ignores events for another host or another socket', () => {
    const { socket, transportId, socketId } = opened();
    const onopen = vi.fn();
    socket.onopen = onopen;
    emit({ transportId: 'other-host', socketId, kind: 'open' });
    emit({ transportId, socketId: 'other-socket', kind: 'open' });
    expect(onopen).not.toHaveBeenCalled();
  });

  it('sends frames one native call at a time, in order, tracking bufferedAmount', async () => {
    const { socket, transportId, socketId } = opened();
    expect(() => socket.send(new Uint8Array([1]).buffer)).toThrow('not open');
    emit({ transportId, socketId, kind: 'open' });
    let release: () => void = () => undefined;
    native.sendSocket.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    socket.send(new Uint8Array([1, 2]).buffer);
    socket.send(new Uint8Array([3]).buffer);
    expect(socket.bufferedAmount).toBe(3);
    await flush();
    expect(native.sendSocket).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(native.sendSocket).toHaveBeenCalledTimes(2);
    expect(native.sendSocket.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      Buffer.from([1, 2]).toString('base64'),
      Buffer.from([3]).toString('base64'),
    ]);
    expect(socket.bufferedAmount).toBe(0);
  });

  it('drops frames still queued once the socket has failed, and still releases their size', async () => {
    const { socket, transportId, socketId } = opened();
    emit({ transportId, socketId, kind: 'open' });
    let release: () => void = () => undefined;
    native.sendSocket.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    socket.send(new Uint8Array([1, 2]).buffer);
    socket.send(new Uint8Array([3]).buffer);
    expect(socket.bufferedAmount).toBe(3);
    await flush();
    expect(native.sendSocket).toHaveBeenCalledTimes(1);
    emit({
      transportId,
      socketId,
      kind: 'error',
      code: LAN_TLS_TRUST_ERROR_CODE,
      message: `${LAN_TLS_TRUST_ERROR_CODE}: redirected`,
    });
    release();
    await flush();
    expect(native.sendSocket).toHaveBeenCalledTimes(1);
    expect(socket.bufferedAmount).toBe(0);
  });

  it('releases a frame size when its native send fails, and sends nothing after', async () => {
    const { socket, transportId, socketId } = opened();
    emit({ transportId, socketId, kind: 'open' });
    native.sendSocket.mockRejectedValueOnce(new Error('The LAN socket send failed.'));
    const onerror = vi.fn();
    socket.onerror = onerror;
    socket.send(new Uint8Array([1]).buffer);
    socket.send(new Uint8Array([2]).buffer);
    await flush();
    expect(onerror).toHaveBeenCalledOnce();
    expect(native.sendSocket).toHaveBeenCalledTimes(1);
    expect(socket.bufferedAmount).toBe(0);
  });

  it('fails a socket whose send queue would pass its bound', () => {
    const { socket, transportId, socketId } = opened();
    emit({ transportId, socketId, kind: 'open' });
    const onerror = vi.fn();
    const onclose = vi.fn();
    socket.onerror = onerror;
    socket.onclose = onclose;
    socket.send(new Uint8Array(8 * 1024 * 1024).buffer);
    socket.send(new Uint8Array(8 * 1024 * 1024).buffer);
    socket.send(new Uint8Array(1).buffer);
    expect(onerror).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledOnce();
    expect(native.closeSocket).toHaveBeenCalledWith(transportId, socketId);
  });

  it('carries the trust code through the socket error message, then closes once', () => {
    const { socket, transportId, socketId } = opened();
    const order: string[] = [];
    let seen: { message?: string; code?: string } | undefined;
    socket.onerror = (event) => {
      order.push('error');
      seen = event;
    };
    socket.onclose = () => order.push('close');
    emit({
      transportId,
      socketId,
      kind: 'error',
      code: LAN_TLS_TRUST_ERROR_CODE,
      message: `${LAN_TLS_TRUST_ERROR_CODE}: redirected`,
    });
    emit({ transportId, socketId, kind: 'close' });
    expect(order).toEqual(['error', 'close']);
    expect(seen?.code).toBe(LAN_TLS_TRUST_ERROR_CODE);
    expect(isLanTlsTrustError(new Error(seen?.message))).toBe(true);
  });

  it('does not report a trust failure for a plain socket error', () => {
    const { socket, transportId, socketId } = opened();
    let seen: { message?: string; code?: string } | undefined;
    socket.onerror = (event) => (seen = event);
    emit({
      transportId,
      socketId,
      kind: 'error',
      code: 'ERR_PO_LAN_TLS',
      message: 'The LAN computer could not be reached.',
    });
    expect(isLanTlsTrustError(seen)).toBe(false);
    expect(isLanTlsTrustError(new Error(seen?.message))).toBe(false);
  });

  it('closes natively once, and closing the transport closes its sockets and listener', () => {
    const { transport, socket, transportId, socketId } = opened();
    const onclose = vi.fn();
    socket.onclose = onclose;
    emit({ transportId, socketId, kind: 'open' });
    socket.close();
    socket.close();
    expect(native.closeSocket).toHaveBeenCalledTimes(1);
    expect(onclose).toHaveBeenCalledOnce();

    const second = new transport.Socket('wss://192.168.1.20:7634/api/ws', null, { headers: { Origin: origin } });
    const secondClose = vi.fn();
    second.onclose = secondClose;
    transport.close();
    expect(secondClose).toHaveBeenCalledOnce();
    expect(native.listeners.size).toBe(0);
    expect(native.closeTransport).toHaveBeenCalledWith(transportId);
  });

  it('forwards onRequestProgress headers and body events and cancels on abort', async () => {
    const transport = createPinnedLanTransport(origin, pin);
    let resolveReq!: (value: { status: number; headers: string[][]; bodyBase64: string }) => void;
    native.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReq = resolve;
        }),
    );
    const onHeaders = vi.fn();
    const onBodyProgress = vi.fn();
    const pending = transport.fetch(
      `${origin}/api/remote/request`,
      attachTransportProgress({ method: 'POST', body: '{}' }, { onHeaders, onBodyProgress }),
    );
    await flush();
    const [transportId, requestId] = native.request.mock.lastCall as [string, string];
    emit({ transportId, requestId, phase: 'headers' });
    emit({ transportId, requestId, phase: 'body' });
    expect(onHeaders).toHaveBeenCalledOnce();
    expect(onBodyProgress).toHaveBeenCalledOnce();
    resolveReq({ status: 200, headers: [['content-type', 'application/json']], bodyBase64: encode('{"ok":true}') });
    expect((await pending).status).toBe(200);

    // Abort cancels native request immediately.
    native.request.mockImplementationOnce(() => new Promise(() => undefined));
    const controller = new AbortController();
    const stalled = transport.fetch(
      `${origin}/api/remote/request`,
      attachTransportProgress({ method: 'POST', body: '{}', signal: controller.signal }, { onHeaders, onBodyProgress }),
    );
    await flush();
    const [stallTransportId, stallRequestId] = native.request.mock.lastCall as [string, string];
    controller.abort(new Error('stalled'));
    await expect(stalled).rejects.toThrow('stalled');
    expect(native.cancelRequest).toHaveBeenCalledWith(stallTransportId, stallRequestId);
    transport.close();
  });
});
