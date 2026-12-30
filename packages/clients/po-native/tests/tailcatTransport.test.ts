import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { createTailcatTransport, type TailcatStream } from '../modules/po-tailcat';
import { attachTransportProgress } from '../src/adapters/remoteHttp';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A host side that answers each request with `respond`, in the chunks it returns. */
function fakeHost(respond: (request: string) => (string | Uint8Array)[] | 'hang') {
  const written: string[] = [];
  const raw: Uint8Array[] = [];
  const closed = vi.fn();
  const streams: { stream: TailcatStream; push(chunk: Uint8Array | null): void }[] = [];
  const dialer = {
    close: vi.fn(),
    async dial(): Promise<TailcatStream> {
      const pending: (Uint8Array | null)[] = [];
      let wake: (() => void) | undefined;
      const push = (chunk: Uint8Array | null) => {
        pending.push(chunk);
        wake?.();
      };
      const stream: TailcatStream = {
        async read() {
          while (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          return pending.shift() ?? null;
        },
        async write(bytes) {
          const request = decode(bytes);
          written.push(request);
          raw.push(bytes.slice());
          if (written.length > 1 && !request.startsWith('GET ')) return;
          const reply = respond(request);
          if (reply === 'hang') return;
          for (const chunk of reply) push(typeof chunk === 'string' ? encode(chunk) : chunk);
        },
        close() {
          closed();
          push(null);
        },
      };
      streams.push({ stream, push });
      return stream;
    },
  };
  return { dialer, written, raw, closed, streams };
}

describe('Tailcat HTTP', () => {
  it('sends a plain HTTP/1.1 request to the signed origin and reads a split body', async () => {
    const host = fakeHost(() => ['HTTP/1.1 200 OK\r\nContent-Le', 'ngth: 5\r\nX-Po: yes\r\n\r\nhe', 'llo']);
    const transport = createTailcatTransport(host.dialer);
    const response = await transport.fetch('https://tailcat.invalid/api/remote/status?x=1', {
      method: 'POST',
      headers: { Origin: 'https://tailcat.invalid' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-po')).toBe('yes');
    expect(await response.text()).toBe('hello');
    expect(host.written[0]).toBe(
      'POST /api/remote/status?x=1 HTTP/1.1\r\nHost: tailcat.invalid\r\nConnection: close\r\n' +
        'origin: https://tailcat.invalid\r\nContent-Length: 2\r\n\r\n{}',
    );
    expect(host.closed).toHaveBeenCalledTimes(1);
  });

  it('decodes a chunked body and drops trailers', async () => {
    const host = fakeHost(() => [
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x\r\nde\r\n0\r\nT: 1\r\n\r\n',
    ]);
    const response = await createTailcatTransport(host.dialer).fetch('https://tailcat.invalid/api/x');
    expect(await response.text()).toBe('abcde');
    expect(response.headers.has('transfer-encoding')).toBe(false);
  });

  it('refuses other hosts, redirects, reserved headers and oversized bodies', async () => {
    const host = fakeHost(() => ['HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\n\r\n']);
    const { fetch } = createTailcatTransport(host.dialer);
    await expect(fetch('https://example.com/api/x')).rejects.toThrow('paired host');
    await expect(fetch('https://tailcat.invalid/api/x', { redirect: 'follow' })).rejects.toThrow('redirects');
    await expect(fetch('https://tailcat.invalid/api/x', { headers: { Host: 'evil' } })).rejects.toThrow(
      'cannot be set',
    );
    await expect(fetch('https://tailcat.invalid/api/x', { headers: { 'X-A': 'a\r\nb' } })).rejects.toThrow();
    await expect(fetch('https://tailcat.invalid/api/x')).rejects.toThrow('too large');
    expect(host.closed).toHaveBeenCalledTimes(1);
  });

  it('rejects with the caller abort reason and closes the stream', async () => {
    const host = fakeHost(() => 'hang');
    const controller = new AbortController();
    const pending = createTailcatTransport(host.dialer).fetch('https://tailcat.invalid/api/x', {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(host.written).toHaveLength(1));
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(host.closed).toHaveBeenCalled();
  });

  it('refuses new requests after close', async () => {
    const host = fakeHost(() => 'hang');
    const transport = createTailcatTransport(host.dialer);
    transport.close();
    await expect(transport.fetch('https://tailcat.invalid/api/x')).rejects.toThrow('closed');
    expect(host.dialer.close).toHaveBeenCalled();
  });
});

describe('Tailcat WebSocket', () => {
  const accept = (request: string) => {
    const key = /Sec-WebSocket-Key: (\S+)/u.exec(request)![1]!;
    return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  };

  it('upgrades, delivers fragmented messages, answers close and masks its frames', async () => {
    const host = fakeHost((request) => [
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(request)}\r\n\r\n`,
      new Uint8Array([0x01, 2, ...encode('he'), 0x80, 3, ...encode('llo'), 0x82, 1, 7, 0x88, 2, 0x03, 0xe8]),
    ]);
    const { Socket } = createTailcatTransport(host.dialer);
    const socket = new Socket('wss://tailcat.invalid/api/ws', null, { headers: { Origin: 'https://tailcat.invalid' } });
    const messages: unknown[] = [];
    socket.onmessage = ({ data }) => messages.push(data);
    const closed = new Promise<void>((resolve) => (socket.onclose = resolve));
    const opened = vi.fn();
    socket.onopen = opened;
    await closed;
    expect(opened).toHaveBeenCalledTimes(1);
    expect(messages[0]).toBe('hello');
    expect(new Uint8Array(messages[1] as ArrayBuffer)).toEqual(new Uint8Array([7]));
    expect(host.written[0]).toContain('GET /api/ws HTTP/1.1\r\n');
    // Node fires its upgrade event only when Connection names it; `close` reaches the router as a plain GET.
    expect(host.written[0]).toContain('\r\nConnection: Upgrade\r\n');
    expect(host.written[0]).not.toContain('Connection: close');
    const echo = host.raw[1]!;
    expect(echo[0]).toBe(0x88);
    expect(echo[1]! & 0x80).toBe(0x80);
    expect(host.closed).toHaveBeenCalled();
  });

  it('fails a handshake with the wrong accept key', async () => {
    const host = fakeHost(() => [
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n',
    ]);
    const { Socket } = createTailcatTransport(host.dialer);
    const socket = new Socket('wss://tailcat.invalid/api/ws', null, { headers: {} });
    const error = await new Promise<{ message?: string } | undefined>((resolve) => (socket.onerror = resolve));
    expect(error?.message).toContain('refused the socket (101)');
  });

  it('does not open a socket closed during the handshake', async () => {
    const host = fakeHost(() => 'hang');
    const { Socket } = createTailcatTransport(host.dialer);
    const socket = new Socket('wss://tailcat.invalid/api/ws', null, { headers: {} });
    socket.onopen = vi.fn();
    await vi.waitFor(() => expect(host.written).toHaveLength(1));
    socket.close();
    expect(socket.onopen).not.toHaveBeenCalled();
    expect(() => new Socket('wss://example.com/api/ws', null, { headers: {} })).toThrow('paired host');
  });

  it('fires onHeaders and onBodyProgress for chunked bodies and closes the stream on abort', async () => {
    const host = fakeHost(() => [
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n',
      '5\r\nhello\r\n',
      '6\r\n world\r\n0\r\n\r\n',
    ]);
    const { fetch } = createTailcatTransport(host.dialer);
    const onHeaders = vi.fn();
    const onBodyProgress = vi.fn();
    const res = await fetch(
      'https://tailcat.invalid/api/remote/request',
      attachTransportProgress({ method: 'POST', body: '{}' }, { onHeaders, onBodyProgress }),
    );
    expect(await res.text()).toBe('hello world');
    expect(onHeaders).toHaveBeenCalledOnce();
    expect(onBodyProgress).toHaveBeenCalled();

    const stalledHost = fakeHost(() => 'hang');
    const stalledTransport = createTailcatTransport(stalledHost.dialer);
    const controller = new AbortController();
    const req = stalledTransport.fetch(
      'https://tailcat.invalid/api/remote/request',
      attachTransportProgress({ method: 'POST', body: '{}', signal: controller.signal }, { onHeaders, onBodyProgress }),
    );
    await vi.waitFor(() => expect(stalledHost.written).toHaveLength(1));
    controller.abort(new Error('stalled'));
    await expect(req).rejects.toThrow('stalled');
    expect(stalledHost.closed).toHaveBeenCalled();
  });
});
