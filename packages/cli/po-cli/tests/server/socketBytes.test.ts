import { expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { apiSocket } from '../../src/builders/server/headlessServerHttp';

it('admits only frames that fit the remaining socket budget, including UTF-8 and binary data', () => {
  const client = { OPEN: 1, readyState: 1, bufferedAmount: 8 * 1024 * 1024 - 3, send: vi.fn(), close: vi.fn() };
  const socket = apiSocket(client as unknown as WebSocket);
  socket.send('界');
  socket.send('🙂');
  socket.send(new Uint8Array(4));
  expect(client.send.mock.calls).toEqual([['界']]);
  expect(client.close).toHaveBeenCalledTimes(2);
  expect(client.close).toHaveBeenCalledWith(1008, 'slow consumer');
});

it('decodes text and close reason frames via Uint8Array and preserves binary frames', () => {
  let messageHandler: ((data: unknown, isBinary: boolean) => void) | undefined;
  let closeHandler: ((code: number, reason: Uint8Array) => void) | undefined;
  const client = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'message') messageHandler = listener;
      if (event === 'close') closeHandler = listener;
    },
  };
  const socket = apiSocket(client as unknown as WebSocket);
  const messages: Array<string | Uint8Array> = [];
  const closes: Array<[number, string]> = [];
  socket.onMessage((data) => messages.push(data));
  socket.onClose((code, reason) => closes.push([code, reason]));

  const enc = new TextEncoder();
  messageHandler?.(enc.encode('hello 界'), false);
  messageHandler?.([enc.encode('frag-'), enc.encode('ment')], false);
  const raw = new Uint8Array([1, 2, 3]);
  messageHandler?.(raw.buffer, true);
  closeHandler?.(1000, enc.encode('bye 界'));

  expect(messages[0]).toBe('hello 界');
  expect(messages[1]).toBe('frag-ment');
  expect(messages[2]).toEqual(raw);
  expect(closes).toEqual([[1000, 'bye 界']]);
});
