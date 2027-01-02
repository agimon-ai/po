import { describe, expect, it } from 'vitest';

import { defineTask } from '../src/exports';
import { SCHEDULER_IDLE_STATE } from '../src/services/harness';
import { type Turn, answer, ctx, docs, openHarness, reply, until } from './harnessFixture';

/** A request that ignores its abort signal until released, then ends aborted. */
function stuck() {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const turn: Turn = (stream) => {
    started.resolve();
    void release.promise.then(() =>
      stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', content: [] }) }),
    );
  };
  return { turn, release: () => release.resolve(), started: started.promise };
}

describe('Conversation.abort wait modes (P2)', () => {
  it("wait: 'none' commits the marks and returns the reached tasks without waiting for them", async () => {
    const request = stuck();
    const { harness, lane } = await openHarness([request.turn]);
    try {
      const input = await lane.submit({ type: 'input', content: 'one' }, ctx);
      await request.started;
      const runTask = (await docs(lane)).live.run!.taskId;
      const result = await lane.abort(ctx, { wait: 'none' });
      expect(result.status).toBe('aborted');
      expect(result.reached).toContain(runTask);
      // Still live: the request has not observed its signal.
      expect((await harness.getTask(runTask, ctx))?.state.status).not.toBe('terminal');
      expect((await harness.getTask(runTask, ctx))?.abortRequested).toBe(true);
      request.release();
      expect((await harness.waitForTask(runTask, ctx)).state.outcome.status).toBe('aborted');
      expect(await input.wait(ctx)).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    } finally {
      await harness.close(ctx);
    }
  });

  it('default (no wait option) keeps resolving only once the scope is idle', async () => {
    const request = stuck();
    const { harness, lane } = await openHarness([request.turn]);
    try {
      await lane.submit({ type: 'input', content: 'one' }, ctx);
      await request.started;
      let settled = false;
      const aborting = lane.abort(ctx).then((result) => {
        settled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settled).toBe(false);
      request.release();
      const result = await aborting;
      expect(result.status).toBe('aborted');
      expect((await docs(lane)).live.run).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it("wait: 'reached' waits for the reached tasks only", async () => {
    const request = stuck();
    const { harness, lane } = await openHarness([request.turn]);
    try {
      await lane.submit({ type: 'input', content: 'one' }, ctx);
      await request.started;
      const aborting = lane.abort(ctx, { wait: 'reached' });
      setTimeout(request.release, 10);
      const { reached } = await aborting;
      for (const id of reached) expect((await harness.getTask(id, ctx))?.state.status).toBe('terminal');
    } finally {
      await harness.close(ctx);
    }
  });
});

describe('scheduler invariants', () => {
  it('I2: at most one active run while inputs queue behind it', async () => {
    const request = stuck();
    const { harness, lane } = await openHarness([request.turn, answer(reply('a')), answer(reply('b'))]);
    try {
      const inputs = [];
      inputs.push(await lane.submit({ type: 'input', content: 'one' }, ctx));
      await request.started;
      inputs.push(await lane.submit({ type: 'input', content: 'two' }, ctx));
      inputs.push(await lane.submit({ type: 'input', content: 'three' }, ctx));
      const { tasks } = await harness.inspect(ctx);
      const live = tasks.filter(
        (task) => task.record.kind === 'pi.generation' && task.record.state.status !== 'terminal',
      );
      expect(live).toHaveLength(1);
      expect((await docs(lane)).inbox.items).toHaveLength(2);
      await lane.abort(ctx, { wait: 'none' });
      request.release();
      await until(async () => (await docs(lane)).live.run === undefined);
    } finally {
      await harness.close(ctx);
    }
  });
});

// Not installed: the task stays blocked until cancellation, which orphans it.
const blocked = defineTask<null, { phase: 'wait' }, null>({
  name: 'test.blocked',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: { wait: async () => {} },
  abort: async () => {},
});

it('Stop beats preemption and Stop All widens a marked run without withdrawing kept input', async () => {
  const request = stuck();
  const { harness, lane, requests } = await openHarness([request.turn]);
  try {
    const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
    await request.started;
    const runId = (await docs(lane)).live.run!.runId!;
    const background = await lane.commit(
      (tx) => tx.createTask(blocked, null, { ownership: { kind: 'conversation' }, background: true }),
      ctx,
    );
    const steer = await lane.submit({ type: 'input', content: 'steer', whenBusy: 'steer', expectedRunId: runId }, ctx);
    const queued = await lane.submit({ type: 'input', content: 'keep', whenBusy: 'followUp', onAbort: 'keep' }, ctx);
    const marks: boolean[] = [];
    const initial = lane.abortRun(runId, ctx, async (_, marked) => {
      marks.push(marked);
    });
    expect((await steer.wait(ctx)).reason).toBe('target_ended');
    expect((await harness.getTask(background, ctx))!.abortRequested).toBe(false);
    const widened = lane.abortRun(
      runId,
      ctx,
      async (_, marked) => {
        marks.push(marked);
      },
      true,
    );
    await harness.waitForTask(background, ctx);
    expect(marks).toEqual([false, true]);
    request.release();
    expect(await Promise.all([initial, widened])).toEqual(['aborted', 'aborted']);
    expect(await prompt.wait(ctx)).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    expect((await queued.status(ctx)).status).toBe('queued');
    expect(requests).toEqual([['one']]);
  } finally {
    request.release();
    await harness.close(ctx);
  }
});

it('background-only cancellation preserves the idle inbox and skips a replacement run', async () => {
  const request = stuck();
  const { harness, lane } = await openHarness([request.turn]);
  try {
    const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
    await request.started;
    const [background, foreground] = await lane.commit(
      async (tx) =>
        [
          await tx.createTask(blocked, null, { ownership: { kind: 'conversation' }, background: true }),
          await tx.createTask(blocked, null, { ownership: { kind: 'conversation' } }),
        ] as const,
      ctx,
    );
    await lane.abortBackground(ctx);
    expect((await harness.getTask(background, ctx))!.abortRequested).toBe(false);
    const queued = await lane.submit({ type: 'input', content: 'later', whenBusy: 'followUp' }, ctx);
    const taskId = (await docs(lane)).live.run!.taskId;
    const stopping = harness.abortTask(taskId, ctx);
    request.release();
    await stopping;
    await prompt.wait(ctx);
    await lane.abortBackground(ctx);
    expect((await harness.getTask(background, ctx))!.state.status).toBe('terminal');
    expect((await harness.getTask(foreground, ctx))!.abortRequested).toBe(false);
    expect((await queued.status(ctx)).status).toBe('queued');
  } finally {
    request.release();
    await harness.close(ctx);
  }
});

it('shares the retained range budget across lanes without truncating either request', async () => {
  const { harness, lane, requests } = await openHarness([]);
  try {
    const marker = await lane.commit((tx) => tx.appendEntry(lane.id, { kind: 'note' }), ctx);
    const fork = await lane.fork(marker.id, { ownership: { kind: 'ownerless' } }, ctx);
    const content = 'a'.repeat(600000);
    for (const conversation of [lane, fork]) {
      const input = await conversation.submit({ type: 'input', content }, ctx);
      await input.wait(ctx);
      expect(requests.at(-1)?.[0] === content).toBe(true);
      expect(Reflect.get(harness, SCHEDULER_IDLE_STATE)).toMatchObject({ contexts: 1, idleMismatches: 0 });
    }
    expect(requests).toHaveLength(2);
  } finally {
    await harness.close(ctx);
  }
});
