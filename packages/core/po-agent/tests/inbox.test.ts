import { describe, expect, it } from 'vitest';

import { applyBoundary, prepareBoundary } from '../src/exports';
import { type Turn, ctx, docs, openHarness, reply } from './harnessFixture';

/** A request that streams until its signal aborts. */
const hang: Turn = (stream, options) =>
  options?.signal?.addEventListener(
    'abort',
    () => stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', content: [] }) }),
    { once: true },
  );

describe('applyBoundary invariants (I1)', () => {
  it('postTools places one steer and the run-bound steer of this run; follow-ups and other runs wait or expire', async () => {
    const { harness, lane } = await openHarness([hang]);
    try {
      await lane.submit({ type: 'input', content: 'one' }, ctx);
      const runId = (await docs(lane)).live.run!.runId!;
      const steerA = await lane.submit({ type: 'input', content: 'a', whenBusy: 'steer' }, ctx);
      const steerB = await lane.submit({ type: 'input', content: 'b', whenBusy: 'steer' }, ctx);
      const followUp = await lane.submit({ type: 'input', content: 'later', whenBusy: 'followUp' }, ctx);
      const placed = await lane.commit(async (tx) => {
        const boundary = await prepareBoundary(tx, lane.id, { steeringMode: 'one-at-a-time', followUpMode: 'all' });
        return (await applyBoundary(tx, boundary, 'postTools', 1, runId)).users.slice();
      }, ctx);
      expect(placed).toEqual([steerA.id]);
      expect((await steerA.status(ctx)).status).toBe('placed');
      expect((await steerB.status(ctx)).status).toBe('queued');
      expect((await followUp.status(ctx)).status).toBe('queued');
      // A second boundary never places the same steer again.
      const again = await lane.commit(async (tx) => {
        const boundary = await prepareBoundary(tx, lane.id, { steeringMode: 'all', followUpMode: 'all' });
        return (await applyBoundary(tx, boundary, 'postTools', 2, runId)).users.slice();
      }, ctx);
      expect(again).toEqual([steerB.id]);
      expect((await docs(lane)).inbox.items.map((item) => item.id)).toEqual([followUp.id]);
      await lane.abort(ctx, { wait: 'none' });
    } finally {
      await harness.close(ctx);
    }
  });

  it('settles withdrawn, revoked and expired inputs once without placing their context', async () => {
    const { harness, lane, lifecycle } = await openHarness([hang], { canPlaceInput: () => false });
    try {
      const hiddenContext = { role: 'user', content: 'secret', timestamp: 1 } as const;
      const prompt = await lane.submit(
        { type: 'input', content: 'one', requestId: 'start', hiddenContext: { ...hiddenContext, content: 'initial' } },
        ctx,
      );
      const runId = (await docs(lane)).live.run!.runId!;
      const draft = { type: 'input', content: 'queued', hiddenContext, whenBusy: 'steer' } as const;
      const removed = await lane.submit({ ...draft, requestId: 'removed' }, ctx);
      expect(await removed.abort(ctx)).toBe('aborted');
      expect(await removed.abort(ctx)).toBe('settled');
      await lane.submit({ ...draft, requestId: 'revoked', placementGuard: 'expired' }, ctx);
      await lane.submit({ ...draft, requestId: 'ended', expectedRunId: runId }, ctx);
      await lane.commit(async (tx) => {
        const boundary = await prepareBoundary(tx, lane.id, {
          steeringMode: 'all',
          followUpMode: 'all',
          canPlaceInput: () => false,
        });
        await applyBoundary(tx, boundary, 'final', 1, runId);
      }, ctx);
      await lane.abort(ctx);
      expect((await prompt.wait(ctx)).status).toBe('unanswered');
      expect(lifecycle).toMatchObject([
        { requestId: 'start', status: 'placed', effectivePlacement: 'newRun', consumingRunId: runId },
        { requestId: 'removed', status: 'unanswered', reason: 'aborted' },
        { requestId: 'revoked', status: 'unanswered', reason: 'revoked' },
        { requestId: 'ended', status: 'unanswered', reason: 'target_ended' },
        { requestId: 'start', status: 'unanswered' },
      ]);
      const messages = (await lane.context(ctx)).messages.filter((m) => m.role === 'user');
      expect(messages.map((m) => m.content)).toEqual(['one', 'initial']);
    } finally {
      await harness.close(ctx);
    }
  });

  it('final expires steers bound to the ending run instead of handing them to a successor', async () => {
    const { harness, lane } = await openHarness([hang]);
    try {
      await lane.submit({ type: 'input', content: 'one' }, ctx);
      const runId = (await docs(lane)).live.run!.runId!;
      const bound = await lane.submit({ type: 'input', content: 'x', whenBusy: 'steer', expectedRunId: runId }, ctx);
      const placed = await lane.commit(async (tx) => {
        const boundary = await prepareBoundary(tx, lane.id, { steeringMode: 'all', followUpMode: 'all' });
        return (await applyBoundary(tx, boundary, 'final', 1, runId)).users.slice();
      }, ctx);
      expect(placed).toEqual([]);
      expect(await bound.status(ctx)).toMatchObject({ status: 'unanswered', reason: 'target_ended' });
      await lane.abort(ctx, { wait: 'none' });
    } finally {
      await harness.close(ctx);
    }
  });
});
