import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebSocketClient } from '../../../src/extension/services/WebSocketClient.js';
import * as serverLink from '../../../src/extension/utils/serverLink.js';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  close = vi.fn(() => {
    this.readyState = FakeWebSocket.CLOSED;
  });
  send = vi.fn();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
}

describe('WebSocketClient lifecycle fencing', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
    vi.spyOn(serverLink, 'getLinkToken').mockResolvedValue('tok-1');
    (globalThis as typeof globalThis & { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as typeof globalThis & { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  });

  it('closes the socket and resets state when connect() times out', async () => {
    const client = new WebSocketClient('http://localhost:3200', 'browser-1');
    const connecting = client.connect();
    const rejection = expect(connecting).rejects.toThrow('timed out');

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const staleOpen = socket.onopen;

    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;

    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.onopen).toBeNull();
    expect(socket.onclose).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(client.getStatus()).toBe('disconnected');

    staleOpen?.();
    expect(client.getStatus()).toBe('disconnected');
  });

  it('ignores stale callbacks from a superseded socket generation', async () => {
    const onDisconnected = vi.fn();
    const onError = vi.fn();
    const client = new WebSocketClient('http://localhost:3200', 'browser-1');
    client.setEventHandlers({ onDisconnected, onError });

    const firstConnect = client.connect();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const firstSocket = FakeWebSocket.instances[0]!;
    const staleClose = firstSocket.onclose;
    const staleError = firstSocket.onerror;
    const staleMessage = firstSocket.onmessage;

    const firstRejection = expect(firstConnect).rejects.toThrow('WebSocket disconnected');
    client.disconnect();
    await firstRejection;
    onDisconnected.mockClear();

    const secondConnect = client.connect();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const secondSocket = FakeWebSocket.instances[1]!;
    secondSocket.readyState = FakeWebSocket.OPEN;
    secondSocket.onopen?.();
    await secondConnect;

    staleClose?.();
    staleError?.();
    staleMessage?.({ data: JSON.stringify({ type: 'error', payload: { message: 'stale' } }) });

    expect(client.getStatus()).toBe('connected');
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports malformed messages and close failures without exposing payloads', async () => {
    const client = new WebSocketClient('http://localhost:3200', 'browser-1');
    const onError = vi.fn();
    client.setEventHandlers({ onError });
    const connecting = client.connect();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen?.();
    await connecting;
    socket.onmessage?.({ data: 'private invalid payload' });
    expect(onError.mock.calls[0]?.[0].message).toBe('WebSocket message processing failed');
    socket.close.mockImplementationOnce(() => {
      throw new Error('transport unavailable');
    });
    client.disconnect();
    expect(onError.mock.calls[1]?.[0].message).toBe('WebSocket close failed');
    expect(client.getStatus()).toBe('disconnected');
  });
  it('cancels connect() without opening a socket when disconnected during token lookup', async () => {
    let resolveToken!: (value: string) => void;
    vi.spyOn(serverLink, 'getLinkToken').mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    );

    const client = new WebSocketClient('http://localhost:3200', 'browser-1');
    const connecting = client.connect();
    const rejection = expect(connecting).rejects.toThrow('cancelled');

    client.disconnect();
    resolveToken('late-token');

    await rejection;
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(client.getStatus()).toBe('disconnected');
  });
});
