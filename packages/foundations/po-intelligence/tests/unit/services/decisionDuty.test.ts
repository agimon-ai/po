import type { PoPosition, PoPositionInboxSource } from '@agimon-ai/po-core/hubChannel';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createDecisionDuty } from '../../../src/services/objectiveBook/decisionDuty';
import type { ObjectiveDecision } from '../../../src/services/objectiveBook/type';

const HOUR = 3_600_000;
const position = { id: 'manager', tenure: 2 } as PoPosition;
const waiting = (tenure: number) =>
  ({
    decisionId: 'd' + String(tenure),
    itemRevision: 3,
    asked: { positionId: 'manager', tenure },
    change: { kind: 'change', key: { objectiveId: 'calls' } },
  }) as unknown as ObjectiveDecision;

function setup() {
  let next: number | undefined;
  const listeners = new Set<() => void>();
  const refresh = vi.fn(async () => 0);
  const onError = vi.fn();
  const duty = createDecisionDuty({
    book: {
      decisions: {
        refresh,
        nextMoveUp: async () => next,
        waitingFor: async () => [waiting(1), waiting(2)],
      } as never,
      onChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    onError,
  });
  return {
    duty,
    refresh,
    onError,
    listeners,
    setNext: (value: number | undefined) => (next = value),
    change: () => listeners.forEach((listener) => listener()),
  };
}

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

it('checks at start, after a change and when an item is due, and otherwise stays idle', async () => {
  const { duty, refresh, setNext, change } = setup();
  await duty.idle();
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(48 * HOUR);
  expect(refresh).toHaveBeenCalledTimes(1);

  setNext(Date.now() + HOUR / 2);
  change();
  await duty.idle();
  expect(refresh).toHaveBeenCalledTimes(2);
  setNext(undefined);
  await vi.advanceTimersByTimeAsync(HOUR / 2);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(48 * HOUR);
  expect(refresh).toHaveBeenCalledTimes(3);
  duty.dispose();
});

it('looks again within an hour while waiting long, so a computer that slept catches up', async () => {
  const { duty, refresh, setNext } = setup();
  setNext(24 * HOUR);
  await duty.idle();
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(refresh).toHaveBeenCalledTimes(3);
  duty.dispose();
});

it('reports a failure and tries again, and stops for good when disposed', async () => {
  const { duty, refresh, onError, listeners, change } = setup();
  await duty.idle();
  refresh.mockRejectedValueOnce(new Error('busy'));
  change();
  await duty.idle();
  expect(onError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(3);
  duty.dispose();
  duty.request();
  expect(listeners.size).toBe(0);
  await vi.advanceTimersByTimeAsync(48 * HOUR);
  expect(refresh).toHaveBeenCalledTimes(3);
});

it('stays silent when a check fails after it was disposed', async () => {
  const { duty, refresh, onError } = setup();
  await duty.idle();
  let fail = (_error: Error) => {};
  refresh.mockImplementationOnce(() => new Promise<number>((_resolve, reject) => (fail = reject)));
  onError.mockImplementation(() => {
    throw new Error('Host activation ended.');
  });
  duty.request();
  duty.dispose();
  fail(new Error('closed'));
  await expect(duty.idle()).resolves.toBeUndefined();
  expect(onError).not.toHaveBeenCalled();
});

it('keeps checking when the failure itself cannot be reported', async () => {
  const { duty, refresh, onError } = setup();
  await duty.idle();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    refresh.mockRejectedValueOnce(new TypeError('private detail'));
    onError.mockImplementationOnce(() => {
      throw new Error('Host activation ended.');
    });
    duty.request();
    await expect(duty.idle()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    const output = log.mock.calls.flat().map(String).join(' ');
    expect(output).toMatch(/\bWARN\b/);
    expect(output).toContain('(TypeError) and could not be reported (Error)');
    expect(output).not.toContain('private');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  } finally {
    duty.dispose();
    log.mockRestore();
  }
});

it('gives the inbox only what waits for the current holder, without the reason or evidence', async () => {
  const { duty, refresh, change } = setup();
  const changed = vi.fn();
  const dispose = vi.fn();
  let source: PoPositionInboxSource | undefined;
  let chartChanged = () => {};
  const stopChart = vi.fn();
  const stop = duty.follow({
    registerInboxSource: (added) => {
      source = added;
      return { changed, dispose };
    },
    onChanged: (listener) => {
      chartChanged = listener;
      return stopChart;
    },
  });
  expect(await source!.openFor(position)).toEqual([
    { id: 'd2', revision: 3, kind: 'decision', title: 'Objective change: calls' },
  ]);
  change();
  expect(changed).toHaveBeenCalledOnce();
  await duty.idle();
  const before = refresh.mock.calls.length;
  chartChanged();
  await duty.idle();
  expect(refresh).toHaveBeenCalledTimes(before + 1);
  stop();
  expect(dispose).toHaveBeenCalledOnce();
  expect(stopChart).toHaveBeenCalledOnce();
  duty.dispose();
});
