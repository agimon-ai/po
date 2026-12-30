import { expect, it, vi } from 'vitest';

import { WakeQueue, wakeText } from '../src/services/fastComputerUse/wakeQueue';

function fixture() {
  const queue = new WakeQueue();
  const sent: string[] = [];
  const lost = vi.fn();
  const runs = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const ids = new Map<string, string[]>();
  const push = (marker: number, reason: string, current: () => boolean = () => true) =>
    queue.push({
      marker,
      reason,
      current,
      send: (id) => {
        const name = marker + ' ' + reason;
        sent.push(name);
        ids.set(name, [...(ids.get(name) ?? []), id]);
        return new Promise<void>((resolve, reject) => {
          runs.set(name, { resolve, reject });
        });
      },
      lost,
    });
  /** The run of the main agent that took this one ends. */
  const end = async (name: string, error?: Error) => {
    if (error) runs.get(name)!.reject(error);
    else runs.get(name)!.resolve();
    await new Promise((resolve) => setTimeout(resolve));
  };
  const read = (marker: number, reason: string) =>
    queue.read((text) => ['earlier', wakeText(marker, reason)].includes(text));
  return { queue, sent, lost, ids, push, end, read };
}

it('gives the main agent the newest reason first, and every older one after it', async () => {
  const f = fixture();
  f.push(1, 'handoff');
  f.push(2, 'check');
  f.push(3, 'unsure');
  f.push(4, 'blocked');
  // One is on its way. More would arrive in the order they were sent.
  expect(f.sent).toEqual(['1 handoff']);
  await f.end('1 handoff');
  expect(f.sent).toEqual(['1 handoff', '4 blocked']);
  await f.end('4 blocked');
  await f.end('3 unsure');
  await f.end('2 check');
  expect(f.sent).toEqual(['1 handoff', '4 blocked', '3 unsure', '2 check']);
  expect(f.queue.has(2)).toBe(false);
  expect(f.lost).not.toHaveBeenCalled();
});

it('sends a newer reason once the main agent has read the last one, and an older one only when the newer is done', async () => {
  const f = fixture();
  f.push(1, 'handoff');
  f.push(2, 'unsure');
  f.push(3, 'blocked');
  f.read(9, 'handoff');
  expect(f.sent).toEqual(['1 handoff']);
  f.read(1, 'handoff');
  expect(f.sent).toEqual(['1 handoff', '3 blocked']);
  f.read(3, 'blocked');
  // The main agent works on the blocker now.
  expect(f.sent).toEqual(['1 handoff', '3 blocked']);
  await f.end('3 blocked');
  expect(f.sent).toEqual(['1 handoff', '3 blocked', '2 unsure']);
});

it('keeps only the newest question of a kind while it waits, and drops one that no longer matters', async () => {
  const f = fixture();
  let open = true;
  f.push(1, 'handoff');
  f.push(2, 'check');
  f.push(3, 'unsure', () => open);
  f.push(4, 'unsure', () => open);
  expect(f.queue.has(3)).toBe(false);
  expect(f.queue.has(4)).toBe(true);
  open = false;
  await f.end('1 handoff');
  expect(f.sent).toEqual(['1 handoff', '2 check']);
});

it('starts again at once after an answer or new words, whatever was on its way', async () => {
  const f = fixture();
  f.push(1, 'handoff');
  f.push(2, 'unsure');
  f.queue.clear();
  f.push(3, 'handoff');
  expect(f.sent).toEqual(['1 handoff', '3 handoff']);
  await f.end('1 handoff');
  expect(f.queue.has(3)).toBe(true);
  expect(f.sent).toEqual(['1 handoff', '3 handoff']);
});

it('tries an uncertain delivery once more with the same id, then goes on with the next', async () => {
  const f = fixture();
  f.push(1, 'handoff');
  f.push(2, 'blocked');
  await f.end('1 handoff', new Error('receipt lost'));
  expect(f.sent).toEqual(['1 handoff', '1 handoff']);
  expect(new Set(f.ids.get('1 handoff')).size).toBe(1);
  expect(f.lost).not.toHaveBeenCalled();
  await f.end('1 handoff', new Error('receipt lost'));
  expect(f.lost).toHaveBeenCalledOnce();
  expect(f.sent.at(-1)).toBe('2 blocked');
});
