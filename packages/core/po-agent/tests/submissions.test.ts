import { describe, expect, it } from 'vitest';

import { MemoryStorage } from '../src/exports';
import { type Turn, answer, ctx, docs, openHarness, reopenable, reply } from './harnessFixture';

const hang: Turn = () => {};

describe('submission invariants', () => {
  it('I3: one requestId produces at most one durable submission', async () => {
    const { harness, lane } = await openHarness([answer(reply('a'))]);
    try {
      const first = await lane.submit({ type: 'input', content: 'one', requestId: 'req-1' }, ctx);
      const again = await lane.submit({ type: 'input', content: 'one', requestId: 'req-1' }, ctx);
      expect(again.id).toBe(first.id);
      expect((await first.wait(ctx)).status).toBe('done');
      const replay = await lane.submit({ type: 'input', content: 'one', requestId: 'req-1' }, ctx);
      expect(replay.id).toBe(first.id);
    } finally {
      await harness.close(ctx);
    }
  });

  it('I5: a queued input survives a host restart and is answered once', async () => {
    const storage = reopenable(new MemoryStorage());
    const first = await openHarness([hang], undefined, storage);
    await first.lane.submit({ type: 'input', content: 'one' }, ctx);
    const queued = await first.lane.submit({ type: 'input', content: 'two', whenBusy: 'followUp' }, ctx);
    expect((await docs(first.lane)).inbox.items.map((item) => item.id)).toEqual([queued.id]);
    await first.harness.close(ctx);

    const second = await openHarness([answer(reply('a')), answer(reply('b'))], undefined, storage);
    try {
      const reopened = (await second.harness.submission(queued.id, ctx))!;
      expect((await reopened.wait(ctx)).status).toBe('done');
      expect(second.requests.flat().filter((content) => content === 'two')).toHaveLength(1);
      expect((await docs(second.lane)).inbox.items).toEqual([]);
    } finally {
      await second.harness.close(ctx);
    }
  });
});
