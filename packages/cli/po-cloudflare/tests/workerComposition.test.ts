import { expect, it, vi } from 'vitest';

import { matchingComposition } from '../scripts/copyShell.mjs';

const current = { contentRevisions: { runner: 'new' } };
const stale = JSON.stringify({ contentRevisions: { runner: 'old' } });

it('does not rebuild a matching Worker', async () => {
  const rebuild = vi.fn();
  expect(
    await matchingComposition(
      () => JSON.stringify(current),
      async () => current,
      rebuild,
    ),
  ).toBe(current);
  expect(rebuild).not.toHaveBeenCalled();
});

it('reads both snapshots again after rebuilding a stale Worker', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce({ contentRevisions: { runner: 'final' } });
  let stamp = stale;
  const rebuild = vi.fn(async () => {
    stamp = JSON.stringify({ contentRevisions: { runner: 'final' } });
  });
  expect(await matchingComposition(() => stamp, read, rebuild)).toEqual(JSON.parse(stamp));
  expect(rebuild).toHaveBeenCalledTimes(1);
});

it('refuses persistent drift and names the package after one retry', async () => {
  const rebuild = vi.fn();
  await expect(
    matchingComposition(
      () => stale,
      async () => current,
      rebuild,
    ),
  ).rejects.toThrow(/runner.*still differ/);
  expect(rebuild).toHaveBeenCalledTimes(1);
});
