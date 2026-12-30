import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { idleRetrySchedule } from '../../../src/services/codemodeTools';

const retryTwice = (session: unknown) => {
  let attempts = 0;
  return Effect.runPromise(
    Effect.suspend(() => (++attempts < 3 ? Effect.fail('busy') : Effect.succeed(attempts))).pipe(
      Effect.retry(idleRetrySchedule(session)),
    ),
  );
};

describe('idleRetrySchedule', () => {
  it('waits on lifecycle.scheduleIdle when the session exposes it', async () => {
    let idleCalls = 0;
    // The host scheduler fires the task on its own timer wheel; this fake fires it on the next microtask.
    const session = {
      lifecycle: {
        scheduleIdle: (_delayMs: number, task: () => void) => {
          idleCalls++;
          queueMicrotask(task);
          return () => undefined;
        },
      },
    };
    const started = Date.now();
    await expect(retryTwice(session)).resolves.toBe(3);
    expect(idleCalls).toBe(2);
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('falls back to a fixed poll without the lifecycle contract', async () => {
    const started = Date.now();
    await expect(retryTwice({})).resolves.toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
  });
});
