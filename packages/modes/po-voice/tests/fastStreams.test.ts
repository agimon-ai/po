import type { ComputerControlReview, ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { inferWindow, ModelSlots, type Sample } from '../src/services/fastComputerUse/streams';

beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => void vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const tick = () => vi.advanceTimersByTimeAsync(1);

/** Every Actor waits until the test answers it. */
function fixture(
  accept: (answer: string) => boolean = () => true,
  sure?: (answer: string) => number,
  outdated?: (answer: string) => boolean,
) {
  const controller = new AbortController();
  let emit: (screen: ComputerControlScreen) => void = () => {};
  let speak = () => {};
  const stop = vi.fn();
  const review: ComputerControlReview = {
    onSample(callback) {
      emit = callback;
      return stop;
    },
    current: async () => true,
    commit: vi.fn(),
    close: async () => {},
  };
  const actors: (ReturnType<typeof deferred<string | undefined>> & { frame?: Sample; signal: AbortSignal })[] = [];
  const observe = vi.fn(() => true);
  const result = inferWindow<Sample | undefined, string>({
    intent: controller.signal,
    slots: new ModelSlots(),
    review,
    observe,
    accept,
    ...(sure ? { sure, bar: 60 } : {}),
    ...(outdated ? { outdated } : {}),
    context: (sample) => sample,
    decide: (frame, signal) => {
      const actor = { ...deferred<string | undefined>(), frame, signal };
      actors.push(actor);
      return actor.promise;
    },
    onSpeech: (nudge) => {
      speak = nudge;
      return () => {};
    },
  });
  const settled = vi.fn();
  void result.then(settled, () => {});
  return {
    controller,
    actors,
    observe,
    stop,
    result,
    settled,
    speak: () => speak(),
    change: (snapshotId: string) => emit({ snapshotId, elements: [{ ref: '1', actions: ['press'] }] }),
  };
}

it('starts no Actor on a timer', async () => {
  const f = fixture();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.actors).toHaveLength(1);
  f.actors[0]!.resolve('home');
  await expect(f.result).resolves.toBe('home');
  expect(f.stop).toHaveBeenCalledOnce();
});

it('starts one Actor beside one that hangs, and only one', async () => {
  const f = fixture();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(f.actors).toHaveLength(2);
  f.actors[1]!.resolve('home');
  await expect(f.result).resolves.toBe('home');
  expect(f.actors[0]!.signal.aborted).toBe(true);
});

it('ends the round at once when a good answer rests on a screen that is gone', async () => {
  const f = fixture(
    () => false,
    undefined,
    (answer) => answer === 'moved',
  );
  await tick();
  f.change('a');
  await tick();
  f.actors[1]!.resolve('unusable');
  await tick();
  expect(f.actors[0]!.signal.aborted).toBe(false);
  f.actors[0]!.resolve('moved');
  await expect(f.result).resolves.toBeUndefined();
});

it('overlaps Actors as soon as the screen or the conversation changes', async () => {
  const f = fixture();
  await tick();
  f.change('a');
  await tick();
  f.speak();
  await tick();
  expect(f.actors.map(({ frame }) => frame?.screen.snapshotId)).toEqual([undefined, 'a', 'a']);
  expect(f.actors.every(({ signal }) => !signal.aborted)).toBe(true);
  expect(Object.isFrozen(f.actors[1]!.frame!.screen.elements[0]!.actions)).toBe(true);
  f.actors[2]!.resolve('newest');
  await expect(f.result).resolves.toBe('newest');
  expect(f.actors[0]!.signal.aborted).toBe(true);
});

it('ignores a poll that shows the same screen', async () => {
  const f = fixture();
  f.observe.mockReturnValue(false);
  f.change('same');
  await tick();
  expect(f.actors).toHaveLength(1);
  f.controller.abort();
  await expect(f.result).rejects.toBeDefined();
});

it('any number of failed or unusable answers never ends the work of the others', async () => {
  const f = fixture((answer) => answer !== 'stale');
  for (let n = 1; n < 12; n++) {
    await tick();
    f.change('s' + n);
  }
  await tick();
  expect(f.actors).toHaveLength(12);
  f.actors.slice(0, 11).forEach((actor, n) => {
    if (n % 3 === 0) actor.resolve(undefined);
    else if (n % 3 === 1) actor.resolve('stale');
    else actor.reject(new Error('provider'));
  });
  await tick();
  expect(f.settled).not.toHaveBeenCalled();
  f.actors[11]!.resolve('press');
  await expect(f.result).resolves.toBe('press');
});

it('cancels every Actor when the direction changes', async () => {
  const f = fixture();
  await tick();
  f.change('a');
  await tick();
  f.controller.abort();
  await expect(f.result).rejects.toBeDefined();
  expect(f.actors.map(({ signal }) => signal.aborted)).toEqual([true, true]);
  f.change('late');
  await tick();
  expect(f.actors).toHaveLength(2);
});

it('keeps all 15 draining actor calls charged until settlement', async () => {
  const slots = new ModelSlots();
  const controller = new AbortController();
  const gate = deferred<void>();
  const request = vi.fn(() => gate.promise);
  const calls = Array.from({ length: 15 }, () => slots.call(controller.signal, 'actor', request));
  expect(request).toHaveBeenCalledTimes(15);
  controller.abort();
  const retry = () => slots.call(new AbortController().signal, 'actor', async () => true);
  expect(await retry()).toBeUndefined();
  gate.resolve();
  await Promise.all(calls);
  expect(await retry()).toBe(true);
});

it('lets the Actors that already think finish when an answer is not certain, and takes the best one', async () => {
  const f = fixture(
    () => true,
    (answer) => Number(answer.split(' ')[1]),
  );
  await tick();
  f.change('two');
  await tick();
  f.change('three');
  await tick();
  expect(f.actors).toHaveLength(3);
  f.actors[0]!.resolve('guess 30');
  await tick();
  f.actors[1]!.resolve('better 50');
  await tick();
  expect(f.settled).not.toHaveBeenCalled();
  expect(f.actors.every(({ signal }) => !signal.aborted)).toBe(true);
  // Doubt never asks another Actor. It only waits for those that are there.
  expect(f.actors).toHaveLength(3);
  f.actors[2]!.resolve('wait 0');
  await expect(f.result).resolves.toBe('better 50');
});

it('takes a certain answer at once and stops the others', async () => {
  const f = fixture(
    () => true,
    (answer) => Number(answer.split(' ')[1]),
  );
  await tick();
  f.change('two');
  await tick();
  f.actors[0]!.resolve('wait 0');
  await tick();
  expect(f.settled).not.toHaveBeenCalled();
  f.actors[1]!.resolve('press 90');
  await expect(f.result).resolves.toBe('press 90');
});

it('drops an uncertain answer that no longer fits the screen', async () => {
  let fits = true;
  const f = fixture(
    () => fits,
    () => 30,
  );
  await tick();
  f.change('two');
  await tick();
  f.actors[0]!.resolve('guess');
  await tick();
  fits = false;
  f.actors[1]!.resolve(undefined);
  await expect(f.result).resolves.toBeUndefined();
});

it('does not hold an uncertain step for Actors that start later, as speech starts one every few words', async () => {
  const f = fixture(
    () => true,
    (answer) => Number(answer.split(' ')[1]),
  );
  await tick();
  f.speak();
  await tick();
  f.actors[0]!.resolve('guess 40');
  await tick();
  f.speak();
  await tick();
  expect(f.actors).toHaveLength(3);
  expect(f.settled).not.toHaveBeenCalled();
  f.actors[1]!.resolve('wait 0');
  await expect(f.result).resolves.toBe('guess 40');
  expect(f.actors[2]!.signal.aborted).toBe(true);
});
