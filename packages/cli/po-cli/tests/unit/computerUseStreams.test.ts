import { expect, it, vi } from 'vitest';

import { ComputerUseStreams } from '../../src/builders/server/computerUseStreams';

function packet(epoch: number, sessionId = 's', grantId = 'g') {
  const meta = Buffer.from(JSON.stringify({ sessionId, grantId, epoch }));
  const header = Buffer.alloc(12);
  header.writeUInt32BE(1);
  header.writeUInt32BE(meta.length, 4);
  header.writeUInt32BE(2, 8);
  return Buffer.concat([header, meta, Buffer.from([1, 2])]);
}
it('frames partial and coalesced packets, rejecting stale epochs across both streams and other grants', () => {
  const streams = new ComputerUseStreams();
  streams.open('s', 'g', 1, Date.now() + 60000);
  const frames = vi.fn();
  const events = vi.fn();
  const off = streams.subscribeFrames('s', 'g', 2, frames);
  const stop = streams.subscribeControlEvents('s', 'g', 2, events);
  const data = Buffer.concat([packet(1), packet(9, 'other'), packet(8, 's', 'other'), packet(3), packet(2)]);
  streams.push(data.subarray(0, 18));
  streams.push(data.subarray(18));
  expect(frames).toHaveBeenCalledOnce();
  expect(frames).toHaveBeenCalledWith({ grantId: 'g', epoch: 3, bytes: new Uint8Array([1, 2]) });
  for (const epoch of [2, 5]) streams.control({ sessionId: 's', grantId: 'g', epoch, event: 'paused' });
  expect(events).toHaveBeenCalledOnce();
  streams.push(packet(4));
  expect(frames).toHaveBeenCalledOnce();
  expect(() => streams.subscribeFrames('s', 'g', 3, frames)).toThrow();
  off();
  stop();
  streams.clear();
  expect(() => streams.subscribeControlEvents('s', 'g', 7, events)).toThrow();
  const invalid = packet(7);
  invalid.writeUInt32BE(153601, 8);
  expect(() => streams.push(invalid)).toThrow('Invalid Desktop frame');
});

it('rejects streams below the activation floor or after lease expiry', () => {
  const streams = new ComputerUseStreams();
  streams.open('s', 'g', 3, Date.now() + 60000);
  expect(() => streams.subscribeFrames('s', 'g', 2, vi.fn())).toThrow();
  streams.open('s', 'g', 3, Date.now() - 1);
  expect(() => streams.subscribeFrames('s', 'g', 4, vi.fn())).toThrow();
});
