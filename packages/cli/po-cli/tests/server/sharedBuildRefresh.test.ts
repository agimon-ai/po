import { describe, expect, it, vi } from 'vitest';

import { createSharedBuildRefresh, type SharedBuildRefreshRun } from '../../src/builders/server/sharedBuildRefresh';

/** Each run waits for `settle`, then publishes only if it is still current, as the host's run does. */
function setup() {
  const waiting: ((error?: Error) => void)[] = [];
  const published: ('full' | 'native')[] = [];
  let stopped = false;
  const run = vi.fn(async ({ only, isCurrent }: SharedBuildRefreshRun) => {
    await new Promise<void>((resolve, reject) => {
      waiting.push((error) => (error === undefined ? resolve() : reject(error)));
    });
    if (!isCurrent()) return false;
    published.push(only ?? 'full');
    return true;
  });
  const builds = createSharedBuildRefresh({ isStopped: () => stopped, run });
  return {
    ...builds,
    run,
    published,
    stop: () => {
      stopped = true;
    },
    async settle(error?: Error) {
      await vi.waitFor(() => expect(waiting).not.toHaveLength(0));
      waiting.shift()!(error);
    },
  };
}

describe('createSharedBuildRefresh', () => {
  it.each([
    { first: undefined, second: 'native', expected: ['full', 'native'] },
    { first: 'native', second: undefined, expected: ['native', 'full'] },
  ] as const)('publishes both overlapping refreshes in order: $expected', async ({ first, second, expected }) => {
    const { refresh, settle, published, run } = setup();
    const results = Promise.all([refresh(undefined, first), refresh(undefined, second)]);
    expect(run).toHaveBeenCalledOnce();
    await settle();
    await settle();
    expect(await results).toEqual([true, true]);
    expect(published).toEqual(expected);
  });

  it('merges every request made during a run into one trailing run, full when any request is', async () => {
    const { refresh, settle, published, run } = setup();
    const results = Promise.all([
      refresh(),
      refresh(undefined, 'native'),
      refresh(),
      refresh(undefined, 'native'),
      refresh(),
    ]);
    await settle();
    await settle();
    expect(await results).toEqual([true, true, true, true, true]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(published).toEqual(['full', 'full']);
  });

  it('rejects only the requests of a failed run and still runs the trailing one', async () => {
    const { refresh, settle, published } = setup();
    const failure = new Error('signing failed');
    const first = expect(refresh()).rejects.toBe(failure);
    const second = refresh(undefined, 'native');
    await settle(failure);
    await first;
    await settle();
    expect(await second).toBe(true);
    expect(published).toEqual(['native']);
  });

  it('stops a fenced run once a newer full refresh starts and refuses its later attempts', async () => {
    const { refresh, settle, published, run, startGeneration, isCurrent } = setup();
    const generation = startGeneration();
    const fenced = refresh(generation);
    const newer = refresh();
    expect(isCurrent(generation)).toBe(false);
    await settle();
    expect(await fenced).toBe(false);
    await settle();
    expect(await newer).toBe(true);
    expect(published).toEqual(['full']);
    expect(await refresh(generation)).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps a fenced refresh current through a native-only one', async () => {
    const { refresh, settle, published, startGeneration, isCurrent } = setup();
    const generation = startGeneration();
    const results = Promise.all([refresh(generation), refresh(undefined, 'native')]);
    await settle();
    await settle();
    expect(await results).toEqual([true, true]);
    expect(isCurrent(generation)).toBe(true);
    expect(published).toEqual(['full', 'native']);
  });

  it('skips a waiting fenced run that a newer generation replaced, unless an unfenced request joined it', async () => {
    const { refresh, settle, published, run, startGeneration } = setup();
    const active = refresh();
    const replaced = refresh(startGeneration());
    startGeneration();
    await settle();
    await active;
    expect(await replaced).toBe(false);
    expect(run).toHaveBeenCalledOnce();

    const running = refresh();
    const fenced = refresh(startGeneration());
    const joined = refresh(undefined, 'native');
    startGeneration();
    await settle();
    await running;
    await settle();
    expect(await Promise.all([fenced, joined])).toEqual([true, true]);
    expect(published).toEqual(['full', 'full', 'full']);
  });

  it('publishes nothing after the host stops', async () => {
    const { refresh, settle, published, run, stop } = setup();
    const results = Promise.all([refresh(), refresh()]);
    stop();
    await settle();
    expect(await results).toEqual([false, false]);
    expect(await refresh()).toBe(false);
    expect(run).toHaveBeenCalledOnce();
    expect(published).toEqual([]);
  });
});
