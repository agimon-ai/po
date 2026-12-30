import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-web-security/browser', () => ({ connectPrivateRelay: vi.fn() }));

import { RelayTransportError } from '../src/dataTypes/relayTransportError';
import { createRelayTransport } from '../src/services/relayTransport';
import { RELAY_TRUST_ERROR_CODE } from '../src/services/relayTransport/route';

const origin = 'https://cloud.example.com';
const route = '/api/private-relay/team/host-1.a:2';
const capability = 'C'.repeat(43);
const options = { origin, route, capability, signer: 'signer-key' };

const trustFailure = () => Object.assign(new Error('host identity refused'), { code: RELAY_TRUST_ERROR_CODE });

function client() {
  return {
    fetch: vi.fn(
      async (input: string | URL | Request, _init?: RequestInit) =>
        new Response(typeof input === 'string' ? input : ''),
    ),
    close: vi.fn(),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('relay transport', () => {
  it('connects once for its host and sends every request through the relay', async () => {
    const relay = client();
    const connect = vi.fn(async () => relay);
    const direct = vi.spyOn(globalThis, 'fetch');
    const transport = createRelayTransport({ ...options, connect });
    const init = { method: 'POST', body: '{}' };
    await transport.fetch(`${origin}/api/remote/pair`, init);
    await transport.fetch(`${origin}/api/remote/request`);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ origin, route, capability, signer: 'signer-key' }));
    expect(relay.fetch).toHaveBeenCalledTimes(2);
    // Input and init arrive untouched: no Request is built, so a React Native upload body is never dropped.
    expect(relay.fetch.mock.calls[0]![0]).toBe(`${origin}/api/remote/pair`);
    expect(relay.fetch.mock.calls[0]![1]).toBe(init);
    expect(direct).not.toHaveBeenCalled();
  });

  it('hands the shared client its own exact-address socket, never the global WebSocket, and closes it', async () => {
    const connect = vi.fn(async (_options: { Socket?: unknown }) => client());
    const transport = createRelayTransport({ ...options, connect: connect as never });
    await transport.fetch(`${origin}/api/remote/pair`);
    const Socket = connect.mock.calls[0]![0].Socket as new (url: string) => unknown;
    expect(Socket).toBeTypeOf('function');
    expect(Socket).not.toBe(globalThis.WebSocket);
    expect(() => new Socket('wss://cloud.example.com/api/private-relay/team/other?role=client')).toThrow();
    expect(() => new Socket('wss://evil.example.com/api/private-relay/team/host-1.a:2?role=client')).toThrow();
    transport.close();
  });

  it('refuses any other origin without connecting', async () => {
    const connect = vi.fn(async () => client());
    const transport = createRelayTransport({ ...options, connect });
    await expect(transport.fetch('https://other.example.com/api/remote/pair')).rejects.toThrow(RelayTransportError);
    await expect(transport.fetch('http://cloud.example.com/api/remote/pair')).rejects.toThrow(RelayTransportError);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(['http://cloud.example.com', 'https://cloud.example.com/path', 'https://u:p@cloud.example.com'])(
    'refuses the origin %s',
    (bad) => {
      expect(() => createRelayTransport({ ...options, origin: bad })).toThrow();
    },
  );

  it('never retries or falls back after a refused identity', async () => {
    const connect = vi.fn(async () => {
      throw trustFailure();
    });
    const direct = vi.spyOn(globalThis, 'fetch');
    const transport = createRelayTransport({ ...options, connect });
    await expect(transport.fetch(`${origin}/api/remote/pair`)).rejects.toMatchObject({ code: RELAY_TRUST_ERROR_CODE });
    await expect(transport.fetch(`${origin}/api/remote/pair`)).rejects.toMatchObject({ code: RELAY_TRUST_ERROR_CODE });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(direct).not.toHaveBeenCalled();
  });

  it('reconnects after a plain network failure, still without a direct request', async () => {
    const relay = client();
    const connect = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(relay);
    const direct = vi.spyOn(globalThis, 'fetch');
    const transport = createRelayTransport({ ...options, connect });
    await expect(transport.fetch(`${origin}/api/remote/pair`)).rejects.toThrow('offline');
    await expect(transport.fetch(`${origin}/api/remote/pair`)).resolves.toBeInstanceOf(Response);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(direct).not.toHaveBeenCalled();
  });

  it('replaces a connection that has ended on the next call, and never replays the call that hit it', async () => {
    const dead = { ...client(), alive: vi.fn(() => true) };
    dead.fetch.mockRejectedValueOnce(
      new Error('Private relay disconnected. The outcome of an in-flight write may be unknown.'),
    );
    const fresh = { ...client(), alive: vi.fn(() => true) };
    const connect = vi.fn().mockResolvedValueOnce(dead).mockResolvedValueOnce(fresh);
    const transport = createRelayTransport({ ...options, connect });
    await expect(transport.fetch(`${origin}/api/remote/request`, { method: 'POST', body: '{}' })).rejects.toThrow(
      'may be unknown',
    );
    // The write is not retried on the connection that failed it, nor on a new one.
    expect(dead.fetch).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    dead.alive.mockReturnValue(false);
    await transport.fetch(`${origin}/api/remote/pair`);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(dead.fetch).toHaveBeenCalledTimes(1);
    expect(fresh.fetch).toHaveBeenCalledTimes(1);
    // A live connection is kept.
    await transport.fetch(`${origin}/api/remote/pair`);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('keeps a client that does not report liveness', async () => {
    const relay = client();
    const connect = vi.fn(async () => relay);
    const transport = createRelayTransport({ ...options, connect });
    await transport.fetch(`${origin}/api/remote/pair`);
    await transport.fetch(`${origin}/api/remote/pair`);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('closes the relay, aborts a pending connection and refuses later requests', async () => {
    const relay = client();
    let signal: AbortSignal | undefined;
    const connect = vi.fn(async (input: { signal?: AbortSignal }) => {
      signal = input.signal;
      return relay;
    });
    const transport = createRelayTransport({ ...options, connect: connect as never });
    await transport.fetch(`${origin}/api/remote/pair`);
    transport.close();
    transport.close();
    await vi.waitFor(() => expect(relay.close).toHaveBeenCalledTimes(1));
    expect(signal?.aborted).toBe(true);
    await expect(transport.fetch(`${origin}/api/remote/pair`)).rejects.toThrow('closed');
  });

  it('opens only the paired protocol path and carries frames on the same relay', async () => {
    let outgoing: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(input).toBe(`${origin}/api/remote/protocol`);
      expect(new Headers(init?.headers).get('x-po-relay-protocol')).toBe('/api/ws');
      signal = init?.signal;
      if (!(init?.body instanceof ReadableStream)) throw new Error('Expected relay upload stream.');
      outgoing = (init.body as ReadableStream<Uint8Array>).getReader();
      return new Response(
        new ReadableStream({
          start(sink) {
            sink.enqueue(Uint8Array.of(0, 0));
            sink.enqueue(Uint8Array.of(0, 3, 1, 0, 255));
          },
        }),
        { headers: { 'x-po-relay-protocol': '1' } },
      );
    });
    const connect = vi.fn(async () => ({ ...client(), fetch }));
    const direct = vi.spyOn(globalThis, 'fetch');
    const transport = createRelayTransport({ ...options, connect });
    const headers = { Origin: origin, Cookie: '__Host-po_device=paired' };
    expect(() => new transport.Socket('wss://cloud.example.com/api/ws', null, { headers: {} })).toThrow(
      RelayTransportError,
    );
    expect(() => new transport.Socket('wss://other.example.com/api/ws', null, { headers })).toThrow(
      RelayTransportError,
    );
    const socket = new transport.Socket('wss://cloud.example.com/api/ws', null, { headers });
    try {
      const message = await new Promise<unknown>((resolve, reject) => {
        socket.onopen = () => socket.send(Uint8Array.of(8, 9).buffer);
        socket.onmessage = (event) => resolve(event.data);
        socket.onerror = (error) => reject(new Error(error?.message));
      });
      expect(new Uint8Array(message as ArrayBuffer)).toEqual(Uint8Array.of(1, 0, 255));
      expect((await outgoing!.read()).value).toEqual(Uint8Array.of(0, 0, 0, 2, 8, 9));
      expect(direct).not.toHaveBeenCalled();
    } finally {
      transport.close();
      await outgoing?.cancel();
    }
    expect(signal?.aborted).toBe(true);
  });
});
