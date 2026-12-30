import { describe, expect, it } from 'vitest';

import {
  CompactionEntry,
  type CompactionResult,
  CompactionTask,
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  type Extension,
  Harness,
  type HarnessSettings,
  hook,
  MemoryStorage,
  type TaskId,
} from '../src/exports';
import { agent, answer, ctx, reply, scriptedModels, type Turn, until } from './harnessFixture';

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

async function openWithExtension(extension: Extension, turns: Turn[], settings?: HarnessSettings) {
  const registry = createRegistry();
  registry.install(extension);
  const { models, requests } = scriptedModels(turns);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, ...(settings === undefined ? {} : { settings }) },
    ctx,
  );
  const lane = await harness.root(ctx, { agent });
  return { harness, lane, requests };
}

describe('active-tool generation-owned compaction', () => {
  it('commits inside a running parallel tool without deadlock and preserves assistant, sibling results, and steering', async () => {
    let lane!: Conversation;
    let compactResult: CompactionResult | undefined;
    const siblingBeforeDone = Promise.withResolvers<void>();
    const releaseSiblingAfter = Promise.withResolvers<void>();
    let sawActiveToolBoundary = false;

    const extension = defineExtension({
      name: 'active-tool-test',
      tools: [
        defineTool({
          name: 'fast_before',
          description: 'finishes before compaction commits',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            siblingBeforeDone.resolve();
            return { output: [{ type: 'text', text: 'before-result' }], details: {} };
          },
        }),
        defineTool({
          name: 'compactor',
          description: 'runs active-tool compaction',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            await siblingBeforeDone.promise;
            const taskId: TaskId<CompactionResult> = await lane.compactActiveTool(
              { callId: api.callId, summaryAttempt: 'att-1', instructions: 'focus on setup' },
              callCtx,
            );
            const settled = await api.waitForTask(taskId, callCtx);
            const outcome = settled.state.outcome;
            expect(outcome.status).toBe('completed');
            if (outcome.status === 'completed') compactResult = outcome.result;
            releaseSiblingAfter.resolve();
            return { output: [{ type: 'text', text: 'compactor-result' }], details: {} };
          },
        }),
        defineTool({
          name: 'slow_after',
          description: 'finishes after compaction commits',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            await releaseSiblingAfter.promise;
            return { output: [{ type: 'text', text: 'after-result' }], details: {} };
          },
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            sawActiveToolBoundary = true;
            expect(compaction.activeTool.callId).toBe('call-compact');
            expect(compaction.activeTool.summaryAttempt).toBe('att-1');
            expect(compaction.firstKept).toBe(compaction.activeTool.assistant);
            expect(compaction.instructions).toBe('focus on setup');
            return { kind: 'summary', summary: 'Curated checkpoint summary' };
          },
        }),
      ],
    });

    const fixture = await openWithExtension(
      extension,
      [
        answer(reply('earlier answer')),
        answer(
          toolCallsReply([
            { id: 'call-before', name: 'fast_before' },
            { id: 'call-compact', name: 'compactor' },
            { id: 'call-after', name: 'slow_after' },
          ]),
        ),
        answer(reply('post-compaction answer')),
      ],
      {
        toolExecution: 'parallel',
        canPlaceSummary: (attempt) => attempt === 'att-1',
      },
    );
    lane = fixture.lane;

    try {
      const first = await lane.submit({ type: 'input', content: 'old prompt' }, ctx);
      expect((await first.wait(ctx)).status).toBe('done');

      const second = await lane.submit({ type: 'input', content: 'run tools' }, ctx);
      // Queue steering while the tool round is running.
      const steering = await lane.submit({ type: 'input', content: 'steering note', whenBusy: 'steer' }, ctx);
      expect((await second.wait(ctx)).status).toBe('done');
      expect((await steering.wait(ctx)).status).toBe('done');

      expect(sawActiveToolBoundary).toBe(true);
      expect(compactResult?.entryId).toBeDefined();

      const view = await lane.context(ctx);
      expect(view.head?.kind).toBe(CompactionEntry.kind);
      expect(view.head?.id).toBe(compactResult?.entryId);
      const data = view.head?.data as { reason?: string; summaryAttempt?: string };
      expect(data.reason).toBe('manual');
      expect(data.summaryAttempt).toBe('att-1');

      // Summary comes first, then active assistant, then all three sibling tool results in call order.
      const toolResults = view.messages.filter((m) => m.role === 'toolResult');
      expect(toolResults.map((m) => m.toolCallId)).toEqual(['call-before', 'call-compact', 'call-after']);
      const toolTexts = JSON.stringify(toolResults);
      expect(toolTexts).toContain('before-result');
      expect(toolTexts).toContain('compactor-result');
      expect(toolTexts).toContain('after-result');

      // The next model request saw the summary and the steering note, and dropped the pre-cut prompt.
      const thirdRequest = JSON.stringify(fixture.requests[2]!);
      expect(thirdRequest).toContain('Curated checkpoint summary');
      expect(thirdRequest).toContain('steering note');
      expect(thirdRequest).not.toContain('old prompt');
    } finally {
      await fixture.harness.close(ctx);
    }
  });

  it('rejects competing parallel active-tool compactions in the same round and rejects unknown/done calls', async () => {
    let lane!: Conversation;
    const holdHook = Promise.withResolvers<void>();
    const hookEntered = Promise.withResolvers<void>();
    let conflictError: (Error & { code?: string }) | undefined;
    let unknownCallError: Error | undefined;

    const extension = defineExtension({
      name: 'active-tool-conflict',
      tools: [
        defineTool({
          name: 'first_compactor',
          description: 'starts compaction and holds hook',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            const taskId = await lane.compactActiveTool({ callId: api.callId, summaryAttempt: 'att-a' }, callCtx);
            const settled = await api.waitForTask(taskId, callCtx);
            expect(settled.state.outcome.status).toBe('completed');
            return { output: [{ type: 'text', text: 'first-done' }], details: {} };
          },
        }),
        defineTool({
          name: 'second_compactor',
          description: 'attempts competing compaction',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            await hookEntered.promise;
            try {
              await lane.compactActiveTool({ callId: api.callId, summaryAttempt: 'att-b' }, callCtx);
            } catch (error) {
              conflictError = error as Error & { code?: string };
            }
            try {
              await lane.compactActiveTool({ callId: 'missing-call', summaryAttempt: 'att-c' }, callCtx);
            } catch (error) {
              unknownCallError = error as Error;
            }
            holdHook.resolve();
            return { output: [{ type: 'text', text: 'second-done' }], details: {} };
          },
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            hookEntered.resolve();
            await holdHook.promise;
            return { kind: 'summary', summary: 'Winner summary' };
          },
        }),
      ],
    });

    const fixture = await openWithExtension(
      extension,
      [
        answer(
          toolCallsReply([
            { id: 'call-1', name: 'first_compactor' },
            { id: 'call-2', name: 'second_compactor' },
          ]),
        ),
        answer(reply('all done')),
      ],
      {
        toolExecution: 'parallel',
        canPlaceSummary: (attempt) => attempt === 'att-a' || attempt === 'att-b',
      },
    );
    lane = fixture.lane;

    try {
      const sub = await lane.submit({ type: 'input', content: 'go' }, ctx);
      expect((await sub.wait(ctx)).status).toBe('done');
      expect(conflictError?.code).toBe('active_tool_compaction_conflict');
      expect(unknownCallError?.message).toMatch(/not present/i);
    } finally {
      await fixture.harness.close(ctx);
    }
  });

  it('fails closed without native model fallback when hook declines, returns nothing, or throws', async () => {
    for (const mode of ['undefined', 'decline', 'throw'] as const) {
      let lane!: Conversation;
      let outcomeStatus: string | undefined;
      let outcomeReason: string | undefined;
      let outcomeMessage: string | undefined;

      const extension = defineExtension({
        name: `active-tool-fail-${mode}`,
        tools: [
          defineTool({
            name: 'compactor',
            description: 'runs compaction that should fail closed',
            parameters: { type: 'object', properties: {} },
            execute: async (_args, api, callCtx) => {
              const taskId = await lane.compactActiveTool(
                { callId: api.callId, summaryAttempt: `att-${mode}` },
                callCtx,
              );
              const settled = await api.waitForTask(taskId, callCtx);
              const outcome = settled.state.outcome;
              outcomeStatus = outcome.status;
              if (outcome.status === 'failed') {
                outcomeMessage = outcome.error.message;
                outcomeReason = (outcome.error.detail as { reason?: string } | undefined)?.reason;
              }
              return { output: [{ type: 'text', text: 'tool-finished' }], details: {} };
            },
          }),
        ],
        hooks: [
          hook(CompactionTask, {
            beforeCompact: async (compaction) => {
              if (!compaction.activeTool) return undefined;
              if (mode === 'decline') return { kind: 'decline' };
              if (mode === 'throw') throw new Error('auxiliary summarizer unavailable');
              return undefined;
            },
          }),
        ],
      });

      const fixture = await openWithExtension(
        extension,
        [answer(toolCallsReply([{ id: 'call-fail', name: 'compactor' }])), answer(reply('continued'))],
        { canPlaceSummary: () => true },
      );
      lane = fixture.lane;

      try {
        const sub = await lane.submit({ type: 'input', content: 'start' }, ctx);
        expect((await sub.wait(ctx)).status).toBe('done');
        expect(outcomeStatus).toBe('failed');
        if (mode === 'decline') expect(outcomeReason).toBe('summary_declined');
        if (mode === 'undefined') expect(outcomeReason).toBe('summary_required');
        if (mode === 'throw') {
          expect(outcomeReason).toBe('hook_error');
          expect(outcomeMessage).toContain('auxiliary summarizer unavailable');
        }
        // Only the two scripted main-model turns ran; no native compaction model call.
        expect(fixture.requests).toHaveLength(2);
        const view = await lane.context(ctx);
        expect(view.head).toBeUndefined();
      } finally {
        await fixture.harness.close(ctx);
      }
    }
  });

  it('rejects revoked summaryAttempt before hook and before placement', async () => {
    for (const revokeAt of ['before-select', 'before-place'] as const) {
      let lane!: Conversation;
      let allowed = revokeAt !== 'before-select';
      let hookCalled = false;
      let outcomeReason: string | undefined;

      const extension = defineExtension({
        name: `active-tool-revoke-${revokeAt}`,
        tools: [
          defineTool({
            name: 'compactor',
            description: 'runs revoked compaction',
            parameters: { type: 'object', properties: {} },
            execute: async (_args, api, callCtx) => {
              const taskId = await lane.compactActiveTool({ callId: api.callId, summaryAttempt: 'att-rev' }, callCtx);
              const settled = await api.waitForTask(taskId, callCtx);
              const outcome = settled.state.outcome;
              expect(outcome.status).toBe('failed');
              if (outcome.status === 'failed') {
                outcomeReason = (outcome.error.detail as { reason?: string } | undefined)?.reason;
              }
              return { output: [{ type: 'text', text: 'done' }], details: {} };
            },
          }),
        ],
        hooks: [
          hook(CompactionTask, {
            beforeCompact: async (compaction) => {
              if (!compaction.activeTool) return undefined;
              hookCalled = true;
              allowed = false;
              return { kind: 'summary', summary: 'Should never commit' };
            },
          }),
        ],
      });

      const fixture = await openWithExtension(
        extension,
        [answer(toolCallsReply([{ id: 'call-rev', name: 'compactor' }])), answer(reply('ok'))],
        { canPlaceSummary: (attempt) => allowed && attempt === 'att-rev' },
      );
      lane = fixture.lane;

      try {
        const sub = await lane.submit({ type: 'input', content: 'start' }, ctx);
        expect((await sub.wait(ctx)).status).toBe('done');
        expect(outcomeReason).toBe('summary_attempt_revoked');
        expect(hookCalled).toBe(revokeAt === 'before-place');
        const view = await lane.context(ctx);
        expect(view.head).toBeUndefined();
      } finally {
        await fixture.harness.close(ctx);
      }
    }
  });

  it('rejects placement when the context head changed while the summary hook was running', async () => {
    let lane!: Conversation;
    let outcomeReason: string | undefined;

    const extension = defineExtension({
      name: 'active-tool-head-drift',
      tools: [
        defineTool({
          name: 'compactor',
          description: 'runs compaction with drifted head',
          parameters: { type: 'object', properties: {} },
          execute: async (_args, api, callCtx) => {
            const taskId = await lane.compactActiveTool({ callId: api.callId, summaryAttempt: 'att-drift' }, callCtx);
            const settled = await api.waitForTask(taskId, callCtx);
            const outcome = settled.state.outcome;
            expect(outcome.status).toBe('failed');
            if (outcome.status === 'failed') {
              outcomeReason = (outcome.error.detail as { reason?: string } | undefined)?.reason;
            }
            return { output: [{ type: 'text', text: 'done' }], details: {} };
          },
        }),
      ],
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            if (!compaction.activeTool) return undefined;
            // Simulate a concurrent head marker change between select and placeSummary.
            await lane.commit(async (tx) => {
              await tx.appendEntry(lane.id, {
                kind: CompactionEntry.kind,
                head: compaction.firstKept,
                model: [{ role: 'user', content: [{ type: 'text', text: 'external head' }], timestamp: 1 }],
                data: { reason: 'manual' },
              });
            }, ctx);
            return { kind: 'summary', summary: 'Stale summary' };
          },
        }),
      ],
    });

    const fixture = await openWithExtension(
      extension,
      [answer(toolCallsReply([{ id: 'call-drift', name: 'compactor' }])), answer(reply('ok'))],
      { canPlaceSummary: (attempt) => attempt === 'att-drift' },
    );
    lane = fixture.lane;

    try {
      const sub = await lane.submit({ type: 'input', content: 'start' }, ctx);
      expect((await sub.wait(ctx)).status).toBe('done');
      await until(() => outcomeReason !== undefined);
      expect(outcomeReason).toBe('prefix_changed');
      const view = await lane.context(ctx);
      expect(JSON.stringify(view.head?.model)).toContain('external head');
    } finally {
      await fixture.harness.close(ctx);
    }
  });
});
