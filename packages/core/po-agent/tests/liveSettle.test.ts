import { describe, expect, it } from 'vitest';

import { ReadAfterWrite } from '../src/dataTypes/sessionErrors';
import { LiveDoc, prepareBoundary } from '../src/exports';
import { reconcilePendingBoundary } from '../src/services/harness/generation';
import { answer, ctx, docs, faulting, openHarness } from './harnessFixture';

describe('settleSchedulerOutcome: a faulted run and the inputs queued behind it (P1)', () => {
  it('continue: starts the next run with the follow-up instead of stranding it, keeping the failure', async () => {
    const { harness, lane } = await openHarness([answer(faulting())], { afterFailedRun: 'continue' });
    try {
      const first = await lane.submit({ type: 'input', content: 'one' }, ctx);
      const second = await lane.submit({ type: 'input', content: 'two' }, ctx);
      expect(await first.wait(ctx)).toMatchObject({ status: 'unanswered', reason: 'faulted' });
      expect(await second.wait(ctx)).toMatchObject({ status: 'done' });
      const { live, inbox } = await docs(lane);
      expect(inbox.items).toEqual([]);
      expect(live.pendingBoundary).toBeUndefined();
      expect(live.run).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it('withdraw: settles the queued follow-up run_failed in the terminating commit', async () => {
    const { harness, lane } = await openHarness([answer(faulting())], { afterFailedRun: 'withdraw' });
    try {
      const first = await lane.submit({ type: 'input', content: 'one' }, ctx);
      const second = await lane.submit({ type: 'input', content: 'two' }, ctx);
      await first.wait(ctx);
      expect(await second.wait(ctx)).toMatchObject({ status: 'unanswered', reason: 'run_failed' });
      expect((await docs(lane)).inbox.items).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it('keep: leaves the follow-up queued (I5) until the next input places it', async () => {
    const { harness, lane } = await openHarness([answer(faulting())], { afterFailedRun: 'keep' });
    try {
      const first = await lane.submit({ type: 'input', content: 'one' }, ctx);
      const second = await lane.submit({ type: 'input', content: 'two' }, ctx);
      await first.wait(ctx);
      await lane.waitForIdle(ctx);
      expect((await second.status(ctx)).status).toBe('queued');
      const { live, inbox } = await docs(lane);
      expect(inbox.items.map((item) => item.id)).toEqual([second.id]);
      expect(live.runFailure?.reason).toBe('faulted');
      expect(live.pendingBoundary).toBeUndefined();
      const third = await lane.submit({ type: 'input', content: 'three' }, ctx);
      expect((await second.wait(ctx)).status).toBe('done');
      expect((await third.wait(ctx)).status).toBe('done');
    } finally {
      await harness.close(ctx);
    }
  });

  it('a boundary prepared after a table write throws ReadAfterWrite, which is why Phase B is its own commit', async () => {
    const { harness, lane } = await openHarness([]);
    try {
      await expect(
        lane.commit(async (tx) => {
          await tx.appendEntry(lane.id, { kind: 'test', model: [{ role: 'user', content: 'x', timestamp: 1 }] });
          await prepareBoundary(tx, lane.id, { steeringMode: 'all', followUpMode: 'all' });
        }, ctx),
      ).rejects.toBeInstanceOf(ReadAfterWrite);
    } finally {
      await harness.close(ctx);
    }
  });

  it('Phase B fence: a pending boundary with a live run is cleared without starting a second run (I2)', async () => {
    const { harness, lane } = await openHarness([]);
    try {
      await lane.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, lane.id);
        live.pendingBoundary = { failedRunId: 'gone', reason: 'faulted' };
        live.run = { runId: 'other', taskId: 999 as never, inputs: [], turns: 0 };
      }, ctx);
      const result = await lane.commit(
        (tx) => reconcilePendingBoundary(tx, lane.id, { steeringMode: 'all', followUpMode: 'all' }, 1),
        ctx,
      );
      expect(result).toBe(false);
      const { live } = await docs(lane);
      expect(live.pendingBoundary).toBeUndefined();
      expect(live.run?.runId).toBe('other');
    } finally {
      await harness.close(ctx);
    }
  });
});
