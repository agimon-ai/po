import { expect, it } from 'vitest';

import { screenHash, watchForChange } from '../src/services/fastComputerUse/screenWatch';

const screen = (snapshotId: string, value: string, window = 0) => ({
  snapshotId,
  elements: [
    { ref: '7-' + window + '.1@a', role: 'AXTextField', label: 'Search', value, enabled: true },
    { ref: '7-' + window + '.2@b', role: 'AXTextField', label: 'Code', value: 'hidden ' + value, secure: true },
  ],
});

function watch(values: string[]) {
  let time = 0;
  let reads = 0;
  const result = watchForChange(screen('0', 'a'), {
    active: () => true,
    now: () => time,
    pause: async (milliseconds) => {
      time += milliseconds;
    },
    read: async () => screen(String(reads), values[Math.min(reads++, values.length - 1)]!),
  });
  return result.then((changed) => ({ changed, reads }));
}

it('hashes content, not the read or the window number, and never a secure value', () => {
  expect(screenHash(screen('1', 'a'))).toBe(screenHash(screen('2', 'a', 3)));
  expect(screenHash(screen('1', 'a'))).not.toBe(screenHash(screen('1', 'b')));
});

it('waits until a changing screen holds still', async () => {
  expect(await watch(['a', 'b', 'c', 'c'])).toEqual({ changed: true, reads: 4 });
});

it('stops waiting when nothing changes, and when it never holds still', async () => {
  expect((await watch(['a'])).changed).toBe(false);
  expect((await watch(Array.from({ length: 100 }, (_, index) => 'v' + index))).changed).toBe(true);
});
