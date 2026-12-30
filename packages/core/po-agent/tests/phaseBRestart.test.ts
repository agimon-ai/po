import { describe, expect, it } from 'vitest';

import {
  CompactionEntry,
  type CompactionResult,
  CompactionTask,
  type Conversation,
  type Extension,
  Harness,
  type HarnessSettings,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  type TaskId,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
} from '../src/exports';
import { type Turn, agent, answer, ctx, docs, openHarness, reopenable, reply, scriptedModels } from './harnessFixture';

const hang: Turn = () => {};

describe('Phase B restart scan (P1)', () => {
  it('a pending continue boundary left by a crash starts the queued run when the Harness reopens', async () => {
    const storage = reopenable(new MemoryStorage());
    const first = await openHarness([hang], { afterFailedRun: 'continue' }, storage);
    await first.lane.submit({ type: 'input', content: 'one' }, ctx);
    const queued = await first.lane.submit(
      { type: 'input', content: 'two', whenBusy: 'followUp', onAbort: 'keep' },
      ctx,
    );
    // Simulate a crash between the terminating commit (Phase A) and the reconcile commit (Phase B).
    await first.lane.abort(ctx, { wait: 'reached' });
    await first.lane.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, first.lane.id);
      live.pendingBoundary = { failedRunId: 'crashed', reason: 'faulted' };
      await tx.doc(InboxDoc, first.lane.id);
    }, ctx);
    await first.harness.close(ctx);

    const second = await openHarness([answer(reply('after restart'))], { afterFailedRun: 'continue' }, storage);
    try {
      const reopened = (await second.harness.submission(queued.id, ctx))!;
      expect((await reopened.wait(ctx)).status).toBe('done');
      const { live } = await docs(second.lane);
      expect(live.pendingBoundary).toBeUndefined();
    } finally {
      await second.harness.close(ctx);
    }
  });
});

function toolCallsReply(calls: readonly { id: string; name: string; args?: Record<string, never> }[]) {
  return reply('', {
    stopReason: 'toolUse',
    content: calls.map((call) => ({
      type: 'toolCall' as const,
      id: call.id,
      name: call.name,
      arguments: call.args ?? {},
    })),
  });
}

async function openWithExtension(
  extension: Extension,
  turns: Turn[],
  storage: MemoryStorage,
  settings?: HarnessSettings,
) {
  const registry = createRegistry();
  registry.install(extension);
  const { models, requests } = scriptedModels(turns);
  const harness = await Harness.open(
    storage,
    { models, registry, ...(settings === undefined ? {} : { settings }) },
    ctx,
  );
  const lane = await harness.root(ctx, { agent });
  return { harness, lane, requests };
}

describe('active-tool compaction restart recovery', () => {
  it('reopening before active-tool compaction commits leaves zero unauthorized head entries', async () => {
    const storage = reopenable(new MemoryStorage());
    const hookEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let firstLane!: Conversation;
    let compactionTaskId: TaskId | undefined;
    let reopenedHookCalls = 0;

    const firstExtension = defineExtension({
      name: 'active-tool-restart-before-commit',
      tools: [
        defineTool({
          name: 'compactor',
          description: 'starts active-tool compaction and waits for close',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            compactionTaskId = await firstLane.compactActiveTool(
              { callId: api.callId, summaryAttempt: 'att-before-commit' },
              callCtx,
            );
            await releaseFirst.promise;
            return { output: [{ type: 'text', text: 'first-should-not-commit' }], details: {} };
          },
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            hookEntered.resolve();
            await releaseFirst.promise;
            return { kind: 'summary', summary: 'Unauthorized summary after close' };
          },
        }),
      ],
    });

    const first = await openWithExtension(
      firstExtension,
      [answer(reply('earlier answer')), answer(toolCallsReply([{ id: 'call-before', name: 'compactor' }]))],
      storage,
      { canPlaceSummary: (attempt) => attempt === 'att-before-commit' },
    );
    firstLane = first.lane;

    const old = await first.lane.submit({ type: 'input', content: 'old prompt' }, ctx);
    expect((await old.wait(ctx)).status).toBe('done');
    const active = await first.lane.submit({ type: 'input', content: 'run tool' }, ctx);

    await hookEntered.promise;
    const preCloseView = await first.lane.context(ctx);
    expect(preCloseView.head).toBeUndefined();
    expect(compactionTaskId).toBeDefined();

    const closing = first.harness.close(ctx);
    releaseFirst.resolve();
    await closing;

    const reopenedExtension = defineExtension({
      name: 'active-tool-restart-before-commit',
      tools: [
        defineTool({
          name: 'compactor',
          description: 'recovered compactor',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ output: [{ type: 'text', text: 'recovered-result' }], details: {} }),
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            reopenedHookCalls += 1;
            return { kind: 'summary', summary: 'Unauthorized reopened summary' };
          },
        }),
      ],
    });

    const second = await openWithExtension(reopenedExtension, [answer(reply('after restart'))], storage, {
      canPlaceSummary: () => false,
    });
    try {
      const reopened = (await second.harness.submission(active.id, ctx))!;
      expect((await reopened.wait(ctx)).status).toBe('done');
      expect(reopenedHookCalls).toBe(0);

      const view = await second.lane.context(ctx);
      expect(view.head).toBeUndefined();
      const compactionEntries = view.entries.filter((e) => e.kind === CompactionEntry.kind);
      expect(compactionEntries).toHaveLength(0);

      const task = await second.lane.commit((tx) => tx.task(compactionTaskId!), ctx);
      expect(task?.state.status).toBe('terminal');
      expect(task?.state.status === 'terminal' ? task.state.outcome.status : undefined).toBe('failed');
    } finally {
      await second.harness.close(ctx);
    }
  });

  it('reopening after active-tool compaction commits before tool result keeps one checkpoint with no duplicate compaction', async () => {
    const storage = reopenable(new MemoryStorage());
    const committed = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let firstLane!: Conversation;
    let committedEntryId: CompactionResult['entryId'] | undefined;
    let compactionTaskId: TaskId | undefined;
    let reopenedHookCalls = 0;

    const firstExtension = defineExtension({
      name: 'active-tool-restart-after-commit',
      tools: [
        defineTool({
          name: 'compactor',
          description: 'commits active-tool compaction then crashes before returning tool result',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            const taskId = await firstLane.compactActiveTool(
              { callId: api.callId, summaryAttempt: 'att-after-commit' },
              callCtx,
            );
            compactionTaskId = taskId;
            const settled = await api.waitForTask(taskId, callCtx);
            expect(settled.state.outcome.status).toBe('completed');
            if (settled.state.outcome.status === 'completed') {
              committedEntryId = settled.state.outcome.result.entryId;
            }
            committed.resolve();
            await releaseFirst.promise;
            return { output: [{ type: 'text', text: 'first-should-not-append' }], details: {} };
          },
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            return { kind: 'summary', summary: 'Committed checkpoint' };
          },
        }),
      ],
    });

    const first = await openWithExtension(
      firstExtension,
      [answer(reply('earlier answer')), answer(toolCallsReply([{ id: 'call-after', name: 'compactor' }]))],
      storage,
      { canPlaceSummary: (attempt) => attempt === 'att-after-commit' },
    );
    firstLane = first.lane;

    const old = await first.lane.submit({ type: 'input', content: 'old prompt' }, ctx);
    expect((await old.wait(ctx)).status).toBe('done');
    const active = await first.lane.submit({ type: 'input', content: 'run tool' }, ctx);

    await committed.promise;
    const preCloseView = await first.lane.context(ctx);
    expect(committedEntryId).toBeDefined();
    expect(preCloseView.head?.kind).toBe(CompactionEntry.kind);
    expect(preCloseView.head?.id).toBe(committedEntryId);
    // Context projection synthesizes a missing_result placeholder while the tool is in flight; no toolResult entry is persisted yet.
    const preCloseToolEntries = preCloseView.entries.filter((e) => e.kind === 'pi.toolResult');
    expect(preCloseToolEntries).toHaveLength(0);
    const closing = first.harness.close(ctx);
    releaseFirst.resolve();
    await closing;

    const reopenedExtension = defineExtension({
      name: 'active-tool-restart-after-commit',
      tools: [
        defineTool({
          name: 'compactor',
          description: 'recovered compactor',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ output: [{ type: 'text', text: 'recovered-result' }], details: {} }),
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            reopenedHookCalls += 1;
            return { kind: 'summary', summary: 'Duplicate summary should never commit' };
          },
        }),
      ],
    });

    const second = await openWithExtension(reopenedExtension, [answer(reply('after restart'))], storage, {
      canPlaceSummary: () => false,
    });
    try {
      const reopened = (await second.harness.submission(active.id, ctx))!;
      expect((await reopened.wait(ctx)).status).toBe('done');
      expect(reopenedHookCalls).toBe(0);

      const view = await second.lane.context(ctx);
      expect(view.head?.kind).toBe(CompactionEntry.kind);
      expect(view.head?.id).toBe(committedEntryId);
      const data = view.head?.data as { reason?: string; summaryAttempt?: string };
      expect(data.reason).toBe('manual');
      expect(data.summaryAttempt).toBe('att-after-commit');
      expect(JSON.stringify(view.head?.model)).toContain('Committed checkpoint');
      expect(JSON.stringify(view.head?.model)).not.toContain('Duplicate summary');

      const compactionEntries = view.entries.filter((e) => e.kind === CompactionEntry.kind);
      expect(compactionEntries).toHaveLength(1);
      expect(compactionEntries[0]?.id).toBe(committedEntryId);

      const toolResults = view.messages.filter((m) => m.role === 'toolResult');
      expect(toolResults.map((m) => m.toolCallId)).toEqual(['call-after']);

      const task = await second.lane.commit((tx) => tx.task(compactionTaskId!), ctx);
      expect(task?.state.status).toBe('terminal');
      expect(task?.state.status === 'terminal' ? task.state.outcome.status : undefined).toBe('completed');
    } finally {
      await second.harness.close(ctx);
    }
  });
});
