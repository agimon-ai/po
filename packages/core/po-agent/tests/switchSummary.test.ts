import { expect, it } from 'vitest';

import { MemoryStorage } from '../src/exports';
import { answer, ctx, openHarness, reopenable, reply } from './harnessFixture';

it.each([false, true])('rechecks queued switch summaries at placement (restart: %s)', async (restart) => {
  const storage = reopenable(new MemoryStorage());
  const started = Promise.withResolvers<void>();
  let finish!: () => void;
  let current = 'attempt-1';
  let { harness, lane } = await openHarness(
    [
      (stream, options) => {
        finish = () => answer(reply('done'))(stream, undefined);
        options?.signal?.addEventListener('abort', finish, { once: true });
        started.resolve();
      },
    ],
    { canPlaceSummary: (attempt) => attempt === current },
    storage,
  );
  try {
    await lane.submit({ type: 'input', content: 'old' }, ctx);
    await started.promise;
    const head = (await lane.context(ctx)).entries[0]!.id;
    const write = await lane.submit(
      {
        type: 'write',
        entry: {
          kind: 'pi.compaction',
          head,
          data: { reason: 'manual', summaryAttempt: current },
          model: [{ role: 'user', content: 'late checkpoint', timestamp: 2 }],
        },
      },
      ctx,
    );
    expect((await write.status(ctx)).status).toBe('queued');
    current = 'attempt-2';
    if (restart) {
      await harness.close(ctx);
      ({ harness, lane } = await openHarness([], {}, storage));
    } else finish();
    const result = await (await harness.submission(write.id, ctx))!.wait(ctx);
    expect(result).toMatchObject({ status: 'unanswered', reason: 'stale' });
    expect(JSON.stringify(await lane.context(ctx))).not.toContain('late checkpoint');
  } finally {
    await harness.close(ctx);
  }
});
