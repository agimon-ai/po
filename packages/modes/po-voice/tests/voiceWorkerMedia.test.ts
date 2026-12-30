import { MessageChannel } from 'node:worker_threads';

import { expect, it, vi } from 'vitest';

import { connectVoiceWorkerMedia, serveVoiceWorkerMedia } from '../src/services/voiceWorkerMedia/sync';
import type { IVoiceMediaHostConnection } from '../src/types';

it('expires lost replies and isolates old replies from subsequent requests', async () => {
  const { port1, port2 } = new MessageChannel();
  vi.useFakeTimers();
  try {
    const client = connectVoiceWorkerMedia(port1);
    const expired = expect(client.readCapture('capture')).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_000);
    await expired;
    const next = client.readCapture('capture');
    port2.postMessage({ id: 1, error: 'late failure' });
    port2.postMessage({ id: 2, value: { pcm: new Uint8Array([0, 1]), state: 'active' } });
    await expect(next).resolves.toEqual({ pcm: new Uint8Array([0, 1]), state: 'active' });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    port1.close();
    port2.close();
  }
});

it.each(['close', 'interrupt'])('releases every pending reply and detaches the receiver on %s', async (reason) => {
  const { port1, port2 } = new MessageChannel();
  const controller = new AbortController();
  const client = connectVoiceWorkerMedia(port1, controller.signal);
  const waiting = Promise.all(
    [client.readCapture('a'), client.stopCapture('b')].map((reply) => expect(reply).rejects.toThrow('closed')),
  );
  if (reason === 'close') port2.close();
  else controller.abort();
  await waiting;
  expect(port1.listenerCount('message')).toBe(0);
  await expect(client.readCapture('c')).rejects.toThrow('closed');
  port2.close();
});

it('does not rearm on a successor lease after acknowledging a stopped autonomous capture', async () => {
  const { port1, port2 } = new MessageChannel();
  const client = connectVoiceWorkerMedia(port1);
  const configuration = { mode: 'autonomous', activityControl: 'client' } as const;
  let lease = new AbortController();
  const startCapture = vi.fn(async () => 'host' as const);
  const abortCapture = vi.fn(async () => undefined);
  const close = serveVoiceWorkerMedia(port2, {
    captureLease: () => lease.signal,
    startCapture,
    readCapture: async () => ({ state: 'stopped', pcm: Buffer.alloc(0) }),
    abortCapture,
  } as unknown as IVoiceMediaHostConnection);
  try {
    await expect(client.startCapture('a', configuration)).resolves.toBe('host');
    await client.readCapture('a');
    await expect(client.abortCapture('foreign')).rejects.toThrow('does not own');
    await client.abortCapture('a');
    expect(abortCapture).not.toHaveBeenCalled();
    lease.abort();
    lease = new AbortController();
    await expect(client.startCapture('b', configuration)).rejects.toThrow();
    expect(startCapture).toHaveBeenCalledOnce();
  } finally {
    await close();
    port1.close();
  }
});

it('joins every owned abort and rejects repeated close on unconfirmed release', async () => {
  const { port1, port2 } = new MessageChannel();
  const client = connectVoiceWorkerMedia(port1);
  const abortCapture = vi.fn(async (id: string) => {
    if (id === 'a') throw new Error('release failed');
  });
  const close = serveVoiceWorkerMedia(port2, {
    startCapture: async () => undefined,
    abortCapture,
  } as unknown as IVoiceMediaHostConnection);
  for (const id of ['a', 'b']) await client.startCapture(id, { mode: 'manual', activityControl: 'host' });
  const closing = close();
  expect(close()).toBe(closing);
  await expect(closing).rejects.toThrow('release failed');
  expect(abortCapture).toHaveBeenCalledTimes(2);
  port1.close();
});

it('releases a grant which arrives after its worker transport has closed', async () => {
  const { port1, port2 } = new MessageChannel();
  const client = connectVoiceWorkerMedia(port1);
  let grant!: () => void;
  const acquired = new Promise<void>((resolve) => {
    grant = resolve;
  });
  const startCapture = vi.fn(() => acquired);
  const abortCapture = vi.fn(async () => undefined);
  const close = serveVoiceWorkerMedia(port2, { startCapture, abortCapture } as unknown as IVoiceMediaHostConnection);
  const waiting = expect(client.startCapture('a', { mode: 'manual', activityControl: 'host' })).rejects.toThrow(
    'closed',
  );
  await vi.waitFor(() => expect(startCapture).toHaveBeenCalledOnce());
  const closing = close();
  await waiting;
  expect(abortCapture).toHaveBeenCalledTimes(1);
  abortCapture.mockRejectedValueOnce(new Error('late release failed'));
  grant();
  await expect(closing).rejects.toThrow('late release failed');
  expect(abortCapture).toHaveBeenCalledTimes(2);
  expect(port2.listenerCount('message')).toBe(0);
});

it('releases an uncertain acquisition when the host misses the request deadline', async () => {
  const { port1, port2 } = new MessageChannel();
  vi.useFakeTimers();
  try {
    const client = connectVoiceWorkerMedia(port1);
    const timeout = expect(client.startCapture('a', { mode: 'manual', activityControl: 'host' })).rejects.toThrow(
      'timed out',
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await timeout;
    expect(port1.listenerCount('message')).toBe(0);
    await expect(client.readCapture('a')).rejects.toThrow('closed');
  } finally {
    vi.useRealTimers();
    port1.close();
    port2.close();
  }
});

it('settles a synchronous post failure without leaving a deadline behind', async () => {
  const { port1, port2 } = new MessageChannel();
  vi.useFakeTimers();
  try {
    const client = connectVoiceWorkerMedia(port1);
    vi.spyOn(port1, 'postMessage').mockImplementationOnce(() => {
      throw new Error('send failed');
    });
    await expect(client.readCapture('capture')).rejects.toThrow('send failed');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    port1.close();
    port2.close();
  }
});
