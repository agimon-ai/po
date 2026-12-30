import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentDoc, CompactionTask, InboxDoc, LiveDoc, MemoryStorage, createSession } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createHistoryOwnership } from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import { safeModelErrorMessage } from '../../../../../src/server/directHarnessRuntimeHelpers';
import { bindGenerationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import { admitCohort, stageCohortInput } from '../../../../../src/services/durableQueue';
import { HeldQueueDoc } from '../../../../../src/services/durableQueue/docs';
import type { AgentMessage, Entry } from '../../../../../src/types/server/directHarnessRuntime';
import { resolveHumanIdentity, steeringOperator } from '../../../../support/steeringOperator';

bindGenerationContext(createNodePlatform().asyncContext);

function canonicalContextJson(context: unknown): string {
  const value = context as { messages?: { role?: string; sections?: Record<string, unknown> }[] } | null | undefined;
  if (!value || !Array.isArray(value.messages)) return JSON.stringify(context);
  return JSON.stringify({
    ...value,
    messages: value.messages.filter(
      (entry) => !(entry?.role === 'system' && entry.sections && 'context-entry-ids' in entry.sections),
    ),
  });
}
const model: Model<Api> = {
  id: 'lifecycle-model',
  name: 'Lifecycle model',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 256,
};

function message(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function fixtures(signalAware = false, selected = model) {
  const repository = new MemoryStorage();
  const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
  const streamSimple = vi.fn<Models['streamSimple']>((_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message('pending') });
    if (signalAware)
      options?.signal?.addEventListener(
        'abort',
        () =>
          stream.push({ type: 'error', reason: 'aborted', error: { ...message('aborted'), stopReason: 'aborted' } }),
        { once: true },
      );
    streams.push(stream);
    return stream;
  });
  const models = {
    getModels: () => [selected],
    getModel: (provider: string, id: string) =>
      provider === selected.provider && id === selected.id ? selected : undefined,
    getAvailable: async () => [selected],
    streamSimple,
    getAuth: vi.fn(),
  } as unknown as Models;
  return { repository, streams, models, streamSimple };
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  await vi.waitFor(async () => expect(await condition()).toBe(true));
}

/** Seeds explicitly queued inputs in `po.queue.held`, each with its ID as text. */
async function hold(target: Pick<ReturnType<typeof createSession>, 'commit'>, paused: boolean, ...ids: string[]) {
  await target.commit(async (tx) => {
    (await tx.doc(HeldQueueDoc)).json = JSON.stringify({
      revision: 1,
      paused,
      held: ids.map((id) => ({ id, text: id, delivery: 'followUp', scheduling: 'automatic', explicitQueue: true })),
    });
  }, BACKGROUND_CONTEXT);
}

describe('direct harness durable lifecycle', () => {
  it.each(['prompt', 'recovery'])('rejects late %s from an expired request before native work', async (source) => {
    const { repository, models } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const submit = vi.spyOn(runtime.lane, 'submit');
      const resume = vi.spyOn(runtime.harness, 'resume');
      const lease = makeGenerationGate().admitRequest()!;
      const pending = lease.run(async () => {
        await Promise.resolve();
        return source === 'recovery' ? runtime.admitResume() : runtime.submitPrompt('late');
      });
      lease.release();
      await expect(pending).rejects.toThrow('no longer active');
      expect(submit).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['prompt', 'recovery', 'promotion'])('runs hooks and resources after %s returns', async (source) => {
    const { repository, models, streams } = fixtures();
    const sender = makeGenerationGate();
    const plugin = makeGenerationGate();
    const reads: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      transformContext: async ({ messages }) => {
        await ready;
        for (const name of ['hook', 'resource']) {
          try {
            plugin.request(name, () => reads.push(name));
          } catch (error) {
            reads.push(String(error));
          }
        }
        return { messages };
      },
    });
    try {
      if (source === 'recovery') {
        // Persist a native drive without starting its scheduler, as at boot after a crash.
        await runtime.harness.commit(async (tx) => {
          await stageCohortInput(tx, runtime.lane.id, 'previous', 'input', {
            text: 'start',
            delivery: 'followUp',
            scheduling: 'automatic',
          });
        }, BACKGROUND_CONTEXT);
        await runtime.harness.commit(async (tx) => {
          expect(await admitCohort(tx, runtime.lane.id, {}, () => true)).toBe(true);
        }, BACKGROUND_CONTEXT);
      }
      if (source === 'promotion') await hold(runtime.harness, true, 'selected');
      const admitted = await sender.request('send', async () => {
        if (source === 'promotion') {
          expect(await runtime.promoteQueued('selected')).toBe('promoted');
          return;
        }
        return source === 'recovery' ? runtime.admitResume() : runtime.submitPrompt('start');
      });
      release();
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await admitted?.settled;
      expect(reads).toEqual(['hook', 'resource']);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it.each(['prompt', 'internal', 'handoff', 'compaction'] as const)(
    'reports non-idle during %s admission before native execution exists',
    async (window) => {
      const { repository, models, streams } = fixtures();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let blocked = false;
      try {
        await runtime.interrupt();
        expect(await runtime.readState()).toMatchObject({ isIdle: true, isStreaming: false });
        if (window === 'handoff') await runtime.enqueueAutomatic('selected');
        if (window === 'compaction') {
          const compact = runtime.lane.compact.bind(runtime.lane);
          vi.spyOn(runtime.lane, 'compact').mockImplementationOnce(async (...args) => {
            blocked = true;
            await gate;
            return compact(...args);
          });
        } else if (window === 'internal' || window === 'handoff') {
          const commit = runtime.lane.commit.bind(runtime.lane);
          vi.spyOn(runtime.lane, 'commit').mockImplementationOnce(async (...args) => {
            blocked = true;
            await gate;
            return commit(...args);
          });
        } else {
          const submit = runtime.lane.submit.bind(runtime.lane);
          vi.spyOn(runtime.lane, 'submit').mockImplementationOnce(async (...args) => {
            blocked = true;
            await gate;
            return submit(...args);
          });
        }
        const admitting =
          window === 'prompt'
            ? runtime.submitPrompt('prompt')
            : window === 'internal'
              ? runtime.submitInternalMessage('internal', 'steer', 'idle-admission')
              : window === 'handoff'
                ? runtime.resumeQueue()
                : runtime.compact();
        await waitFor(() => blocked);
        expect((await runtime.harness.snapshot(LiveDoc, runtime.lane.id, BACKGROUND_CONTEXT))?.run).toBeUndefined();
        expect(await runtime.readState()).toMatchObject({ isIdle: false, isStreaming: false });
        release();
        const admitted = await admitting;
        if (window !== 'compaction') {
          await waitFor(() => streams.length === 1);
          streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
          if (admitted && typeof admitted === 'object') await admitted.settled;
        }
        await waitFor(async () => (await runtime.readState()).isIdle === true);
      } finally {
        release();
        await runtime.dispose();
      }
    },
  );

  it('reports non-idle while native execution has ended but settlement is held', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    runtime.onEvent(async (event) => {
      if (event.type === 'run_end') {
        blocked = true;
        await gate;
      }
    });
    try {
      await runtime.interrupt();
      const admitted = await runtime.submitPrompt('settle');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await waitFor(() => blocked);
      expect((await runtime.harness.snapshot(LiveDoc, runtime.lane.id, BACKGROUND_CONTEXT))?.run).toBeUndefined();
      expect((await runtime.readState()).isIdle).toBe(false);
      release();
      await admitted.settled;
      expect((await runtime.readState()).isIdle).toBe(true);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it.each(['empty', 'native backlog', 'held operator', 'stop', 'resume during settle'] as const)(
    'admits a settle batch atomically with %s',
    async (scenario) => {
      const { repository, models, streams, streamSimple } = fixtures();
      const ctx = BACKGROUND_CONTEXT;
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      const lane = runtime.lane.id;
      const settled: Promise<void>[] = [];
      const frames: string[] = [];
      runtime.onPresentationFrame((frame) => frames.push(String(frame.type)));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let admitted = false;
      const custom = {
        role: 'custom' as const,
        customType: 'test-note',
        content: 'batch-first',
        display: false,
        timestamp: 1,
      };
      const first = runtime.onEvent(async (event) => {
        if (event.type !== 'run_end') return;
        first();
        settled.push((await runtime.submitInternalMessage(custom, 'steer', 'batch:a')).settled);
      });
      const second = runtime.onEvent(async (event) => {
        if (event.type !== 'run_end') return;
        second();
        settled.push((await runtime.submitInternalMessage('duplicate', 'followUp', 'batch:a')).settled);
        settled.push((await runtime.submitInternalMessage('batch-second', 'followUp', 'batch:b')).settled);
        await runtime.submitInternalMessage('saved for next user turn', 'nextTurn');
        admitted = true;
        await gate;
      });
      try {
        const initial = await runtime.submitPrompt('initial');
        await waitFor(() => streams.length === 1);
        if (scenario === 'held operator') await runtime.enqueueAutomatic('operator-first');
        streams[0]!.push({ type: 'done', reason: 'stop', message: message('initial done') });
        await waitFor(() => admitted);
        if (scenario === 'native backlog') {
          // Put older native work and a write cut in the idle inbox, as after an interrupted final boundary.
          await runtime.harness.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, lane);
            const operator = await tx.createSubmission({ conversationId: lane, type: 'input', status: 'queued' });
            const reset = await tx.createSubmission({ conversationId: lane, type: 'write', status: 'queued' });
            inbox.items.push({ id: operator.id, mode: 'followUp', content: 'operator-first' });
            inbox.items.push({ id: reset.id, mode: 'write', entry: { kind: 'po.test-reset', head: 'self' } });
          }, ctx);
        }
        expect(streams).toHaveLength(1);
        const a = await repository.submissionByRequest(lane, 'batch:a', ctx);
        const b = await repository.submissionByRequest(lane, 'batch:b', ctx);
        expect(a).toMatchObject({ status: 'queued' });
        expect(b).toMatchObject({ status: 'queued' });
        expect(a!.id).not.toEqual(b!.id);
        if (scenario === 'stop' || scenario === 'resume during settle') {
          await runtime.abort((await runtime.readLifecycle()).operation?.id);
        }
        if (scenario === 'resume during settle') {
          await runtime.followUp('operator-after-batch');
          await runtime.resumeQueue();
          // Give the in-memory dispatcher a turn while the settle hook is still blocked.
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(streams).toHaveLength(1);
        }
        release();
        await initial.settled;
        if (scenario === 'stop') {
          expect(streams).toHaveLength(1);
          expect((await runtime.readLifecycle()).paused).toBe(true);
          expect(await repository.submission(a!.id, ctx)).toMatchObject({ status: 'queued' });
          await runtime.resumeQueue();
        }
        let batchIndex = 1;
        if (scenario === 'native backlog' || scenario === 'held operator') {
          await waitFor(() => streams.length === 2);
          const older = JSON.stringify(streamSimple.mock.calls[1]![1]);
          expect(older).toContain('operator-first');
          expect(older).not.toContain('batch-first');
          if (scenario === 'native backlog') expect(older).not.toContain('initial done');
          streams[1]!.push({ type: 'done', reason: 'stop', message: message('operator done') });
          batchIndex++;
        }
        await waitFor(() => streams.length === batchIndex + 1);
        if (scenario !== 'stop') expect(frames).not.toContain('agent_settled');
        const sent = JSON.stringify(streamSimple.mock.calls[batchIndex]![1]);
        expect(sent).toContain('batch-second');
        expect(sent.indexOf('batch-first')).toBeGreaterThanOrEqual(0);
        expect(sent.indexOf('batch-first')).toBeLessThan(sent.indexOf('batch-second'));
        expect(sent).not.toMatch(/duplicate|saved for next user turn|operator-after-batch/);
        expect((await runtime.harness.snapshot(LiveDoc, lane, ctx))?.run?.inputs).toEqual([a!.id, b!.id]);
        streams[batchIndex]!.push({ type: 'done', reason: 'stop', message: message('batch done') });
        await Promise.all(settled);
        const placed = await Promise.all([repository.submission(a!.id, ctx), repository.submission(b!.id, ctx)]);
        expect(placed.map((r) => r?.status)).toEqual(['done', 'done']);
        expect(placed[0]?.entry).not.toEqual(placed[1]?.entry);
        expect((await runtime.readEntries()).entries).toContainEqual(expect.objectContaining({ message: custom }));
        if (scenario === 'resume during settle') {
          await waitFor(() => streams.length === batchIndex + 2);
          expect(JSON.stringify(streamSimple.mock.calls[batchIndex + 1]![1])).toContain('operator-after-batch');
          streams[batchIndex + 1]!.push({ type: 'done', reason: 'stop', message: message('operator done') });
          await waitFor(async () => !(await runtime.readLifecycle()).operation);
          batchIndex++;
        }
        const late = await runtime.submitInternalMessage('late separate input', 'followUp', 'batch:late');
        await waitFor(() => streams.length === batchIndex + 2);
        streams[batchIndex + 1]!.push({ type: 'done', reason: 'stop', message: message('late done') });
        await late.settled;
      } finally {
        release();
        await runtime.dispose();
      }
    },
  );

  it('recovers a committed settle batch after a rolled-back promotion and SQLite reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-settle-batch-'));
    const { models, streams, streamSimple } = fixtures();
    const ctx = BACKGROUND_CONTEXT;
    const platform = createNodePlatform({
      sessionsRoot: root,
      historyOwnership: createHistoryOwnership(),
    });
    const options = { cwd: root, platform, sessionId: 'settle_batch_recovery', model, models };
    let runtime = await createDirectHarnessRuntime(options);
    try {
      const lane = runtime.lane.id;
      const ids = [];
      for (const label of ['recover-a', 'recover-b']) {
        ids.push(
          await runtime.harness.commit(
            (tx) =>
              stageCohortInput(tx, lane, 'settled-run', label, {
                text: label,
                delivery: 'followUp',
                scheduling: 'automatic',
              }),
            ctx,
          ),
        );
      }
      await expect(
        runtime.harness.commit(async (tx) => {
          if (!(await admitCohort(tx, lane, {}, () => true))) throw new Error('fixture did not promote');
          throw new Error('promotion rolled back');
        }, ctx),
      ).rejects.toThrow('promotion rolled back');
      expect((await runtime.harness.snapshot(LiveDoc, lane, ctx))?.run).toBeUndefined();
      expect(streams).toHaveLength(0);
      await runtime.dispose();
      runtime = await createDirectHarnessRuntime({ ...options, resume: true });
      await runtime.resume();
      await waitFor(() => streams.length === 1);
      expect((await runtime.harness.snapshot(LiveDoc, lane, ctx))?.run?.inputs).toEqual(ids);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toMatch(/recover-a.*recover-b/);
      const replay = await runtime.submitInternalMessage('duplicate after reopen', 'steer', 'recover-b');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('recovered') });
      await replay.settled;
      await runtime.resume();
      expect(streams).toHaveLength(1);
      expect(JSON.parse((await runtime.harness.snapshot(HeldQueueDoc, ctx))!.json).held).toEqual([]);
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  // Live Voice pairs its admitted request with run_start and reads the reply from turn_end.
  it('gives run_start, assistant message_end and turn_end the runId that run_end settles', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const runIds: Record<string, unknown> = {};
    runtime.onEvent((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant') runIds.message_end = event.runId;
      if (event.type === 'run_start' || event.type === 'turn_end' || event.type === 'run_end')
        runIds[event.type] = event.runId;
    });
    try {
      await runtime.interrupt();
      const admitted = await runtime.submitPrompt('pair');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await admitted.settled;
      await waitFor(() => runIds.run_end !== undefined);
      expect(runIds.run_start).toEqual(expect.any(String));
      expect(runIds).toEqual({
        run_start: runIds.run_end,
        message_end: runIds.run_end,
        turn_end: runIds.run_end,
        run_end: runIds.run_end,
      });
    } finally {
      await runtime.dispose();
    }
  });

  // Voice ties a narrate call to its run, so the run does not narrate its reply a second time when it settles.
  it('gives tool_execution_start the runId that run_end settles', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      tools: [
        {
          name: 'probe',
          label: 'Probe',
          description: 'Returns at once',
          parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: 'text', text: 'ok' }], details: undefined };
          },
        },
      ],
    });
    const runIds: Record<string, unknown> = {};
    runtime.onEvent((event) => {
      if (event.type === 'tool_execution_start' || event.type === 'run_end') runIds[event.type] = event.runId;
    });
    try {
      const admitted = await runtime.submitPrompt('use tool');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({
        type: 'done',
        reason: 'toolUse',
        message: {
          ...message('tool'),
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'probe-1', name: 'probe', arguments: {} }],
        },
      });
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await admitted.settled;
      await waitFor(() => runIds.run_end !== undefined);
      expect(runIds.run_end).toEqual(expect.any(String));
      expect(runIds.tool_execution_start).toBe(runIds.run_end);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('publishes streaming frames in order while an extension listener is blocked', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const frames: string[] = [];
    runtime.onPresentationFrame((frame) => frames.push(String(frame.type)));
    runtime.onEvent(async (event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant' && !blocked) {
        blocked = true;
        await gate;
      }
    });
    try {
      const first = await runtime.submitPrompt('first');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => blocked);
      frames.length = 0;
      const second = await runtime.submitPrompt('second');
      await waitFor(() => streams.length === 2);
      await waitFor(
        async () =>
          !!(await runtime.harness.snapshot(LiveDoc, runtime.lane.id, BACKGROUND_CONTEXT))?.generation?.message,
      );
      streams[1]!.push({ type: 'text_delta', contentIndex: 0, delta: 'streamed', partial: message('streamed') });
      await vi.waitFor(() => expect(frames).toContain('message_update'));
      expect(frames.indexOf('message_start')).toBeGreaterThanOrEqual(0);
      expect(frames.indexOf('message_start')).toBeLessThan(frames.indexOf('message_update'));
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('complete') });
      release();
      await first.settled;
      await second.settled;
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('keeps nonqueue inputs outside destructive queue controls', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      await runtime.harness.commit(async (tx) => {
        (await tx.doc(HeldQueueDoc)).json = JSON.stringify({
          revision: 1,
          paused: true,
          held: [false, true].map((explicitQueue, index) => ({
            id: `retained-${index + 1}`,
            text: `input-${index + 1}`,
            explicitQueue,
            delivery: 'nextRun',
            scheduling: 'automatic',
          })),
        });
      }, BACKGROUND_CONTEXT);
      expect((await runtime.readLifecycle()).queue).toEqual([
        { id: 'retained-2', text: 'input-2', delivery: 'nextRun', scheduling: 'automatic', disposition: 'pending' },
      ]);
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
      for (const id of ['retained-0', 'retained-1']) {
        expect(await runtime.removeQueued(id)).toBe('not_found');
        expect(await runtime.promoteQueued(id)).toBe('not_found');
      }
      await runtime.clearQueue();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect((await runtime.readState()).pendingMessageCount).toBe(1);
      const fresh = await runtime.submitPrompt('fresh Send');
      await waitFor(() => streams.length === 1);
      expect((await runtime.readLifecycle()).paused).toBe(true);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('fresh answer') });
      await fresh.settled;
      expect(streams).toHaveLength(1);
      expect((await runtime.readState()).pendingMessageCount).toBe(1);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('nonqueue answer') });
      await waitFor(async () => (await runtime.readState()).pendingMessageCount === 0);
    } finally {
      await runtime.dispose();
    }
  });

  it('clears only captured eligible inputs and preserves a concurrent enqueue', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    try {
      await runtime.submitPrompt('active');
      await waitFor(() => streams.length === 1);
      await runtime.enqueueAutomatic('captured');
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, context) => {
        blocked = true;
        await gate;
        return commit(change, context);
      });
      const clearing = runtime.clearQueue();
      await waitFor(() => blocked);
      const concurrent = await runtime.enqueueAutomatic('concurrent');
      release();
      await clearing;
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: concurrent.id, text: 'concurrent' }]);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('delivers internal results without exposing or clearing them through the operator queue', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const ended: unknown[] = [];
    const customFrames: unknown[] = [];
    runtime.onPresentationFrame((frame) => {
      const entry = frame.entry as Entry | undefined;
      if (frame.type === 'entry_appended' && entry?.type === 'message' && entry.message.role === 'custom')
        customFrames.push(entry);
    });
    runtime.onEvent((event) => {
      if (event.type === 'message_end') ended.push(event.message);
    });
    try {
      const active = await runtime.submitPrompt('operator');
      await waitFor(() => streams.length === 1);
      await runtime.enqueueAutomatic('operator queued');
      const internal = await runtime.submitInternalMessage({
        role: 'custom',
        customType: 'runner-result',
        content: 'runner finished',
        display: true,
        details: { runId: 'runner-one' },
        timestamp: Date.now(),
      });
      expect((await runtime.readLifecycle()).queue.map((item) => item.text)).toEqual(['operator queued']);
      await runtime.clearQueue();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect((await runtime.readState()).pendingMessageCount).toBe(1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => streams.length === 2);
      const context = canonicalContextJson(streamSimple.mock.calls[1]![1]);
      expect(context.split('runner finished')).toHaveLength(2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await internal.settled;
      await active.settled;
      expect(customFrames).toHaveLength(1);
      expect(ended).toContainEqual(
        expect.objectContaining({ role: 'custom', customType: 'runner-result', details: { runId: 'runner-one' } }),
      );
      expect((await runtime.readEntries()).entries).toContainEqual(
        expect.objectContaining({
          type: 'message',
          message: expect.objectContaining({
            role: 'custom',
            customType: 'runner-result',
            content: 'runner finished',
            display: true,
            details: { runId: 'runner-one' },
          }),
        }),
      );
      // The input is placed as the custom entry itself, without a user-role copy.
      expect(
        (await runtime.readEntries()).entries.some(
          (entry) =>
            entry.type === 'message' && entry.message.role === 'user' && entry.message.content === 'runner finished',
        ),
      ).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['abort', 'failure', 'custom abort', 'custom failure'] as const)(
    'preserves unplaced internal input as passive context after %s',
    async (outcome) => {
      const { repository, models, streams, streamSimple } = fixtures(true);
      const contexts: unknown[] = [];
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
        transformContext: ({ messages }) => {
          contexts.push(messages);
          return { messages };
        },
      });
      try {
        const active = await runtime.submitPrompt('operator');
        await waitFor(() => streams.length === 1);
        const internal = await runtime.submitInternalMessage(
          outcome.startsWith('custom')
            ? {
                role: 'custom',
                customType: 'result',
                content: 'durable result',
                display: true,
                details: { source: 'tool' },
                timestamp: 1,
              }
            : 'durable result',
          'followUp',
        );
        if (outcome.endsWith('abort')) {
          await runtime.abort();
          await expect(active.settled).resolves.toBeUndefined();
        } else {
          streams[0]!.push({
            type: 'error',
            reason: 'error',
            error: { ...message('failed'), stopReason: 'error', errorMessage: 'provider failed' },
          });
          await expect(active.settled).rejects.toThrow('Agent submission failed: model_error');
        }
        await expect(internal.settled).resolves.toBeUndefined();
        expect(streams).toHaveLength(1);
        expect(JSON.stringify(await runtime.lane.context(BACKGROUND_CONTEXT))).toContain('durable result');
        if (outcome.startsWith('custom')) {
          const custom = (await runtime.readEntries()).entries.filter(
            (entry) =>
              entry.type === 'message' && entry.message.role === 'custom' && entry.message.customType === 'result',
          );
          expect(custom).toHaveLength(1);
        }
        const next = await runtime.submitPrompt('ordinary prompt');
        await waitFor(() => streams.length === 2);
        expect(canonicalContextJson(streamSimple.mock.calls[1]![1]).split('durable result')).toHaveLength(2);
        if (outcome.startsWith('custom'))
          expect(contexts.at(-1)).toContainEqual(
            expect.objectContaining({
              role: 'custom',
              customType: 'result',
              display: true,
              details: { source: 'tool' },
            }),
          );
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
        await next.settled;
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('admits internal input durably during the replacement hook but honors the paused queue', async () => {
    const { repository, models, streams, streamSimple } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let internal: { settled: Promise<void> } | undefined;
    runtime.onEvent(async (event) => {
      if (event.type === 'run_end' && !internal) {
        internal = await runtime.submitInternalMessage('environmental during interruption');
        await gate;
      }
    });
    try {
      const first = await runtime.submitPrompt('first');
      await waitFor(() => streams.length === 1);
      const admitting = runtime.submitUserPrompt('fresh operator');
      await waitFor(() => !!internal);
      expect(streams).toHaveLength(1);
      // The replacement and the new environmental input are both durable before the hook releases.
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
      release();
      const replacement = await admitting;
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).not.toContain('environmental during interruption');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('operator answer') });
      await replacement.settled;
      expect(streams).toHaveLength(2);
      expect((await runtime.readLifecycle()).paused).toBe(true);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 3);
      expect(JSON.stringify(streamSimple.mock.calls[2]![1])).toContain('environmental during interruption');
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('environmental answer') });
      await internal!.settled;
      await first.settled;
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it.each(['release', 'dispose'] as const)(
    'reports deferred internal input admitted only once durable and places a replay once after %s',
    async (outcome) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-deferred-'));
      const { models, streams } = fixtures(true);
      const open = () =>
        createDirectHarnessRuntime({
          platform: createNodePlatform({
            sessionsRoot: root,
            historyOwnership: createHistoryOwnership(),
          }),
          cwd: root,
          sessionId: 'deferred_restart',
          models,
          model,
        });
      let runtime = await open();
      const receipt = () =>
        runtime.harness.commit((tx) => tx.submissionByRequest(runtime.lane.id, 'delivery-1'), BACKGROUND_CONTEXT);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let blocked = false;
      const count = async () =>
        (await runtime.readEntries()).entries.filter(
          (entry) => entry.type === 'message' && JSON.stringify(entry.message).includes('peer delivery'),
        ).length;
      try {
        const first = await runtime.submitPrompt('first');
        await waitFor(() => streams.length === 1);
        const submit = runtime.lane.commit.bind(runtime.lane);
        vi.spyOn(runtime.lane, 'commit').mockImplementationOnce(async (...args) => {
          blocked = true;
          await gate;
          return submit(...args);
        });
        const interrupting = runtime.submitUserPrompt('fresh operator');
        const interruption = Promise.allSettled([interrupting.then(({ settled }) => settled)]);
        await waitFor(() => blocked);
        const internal = await runtime.submitInternalMessage('peer delivery', 'followUp', 'delivery-1');
        let admitted = false;
        const internalResults = Promise.allSettled([
          internal.admitted!.then(() => {
            admitted = true;
          }),
          internal.settled,
        ]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(admitted).toBe(false);
        expect(await receipt()).toBeUndefined();
        if (outcome === 'release') {
          release();
          await internal.admitted;
          expect(await receipt()).toBeDefined();
          await interrupting;
          await runtime.dispose();
        } else {
          const disposing = runtime.dispose();
          release();
          await disposing;
        }
        await expect(first.settled).resolves.toBeUndefined();
        // Admission can race shutdown. Only closure errors are expected here; the replay below must succeed.
        for (const result of [...(await interruption), ...(await internalResults)]) {
          if (result.status === 'rejected') {
            expect(result.reason).toBeInstanceOf(Error);
            expect(result.reason).toHaveProperty('message', expect.stringMatching(/^(Session|Harness) is closed$/));
          }
        }
        runtime = await open();
        await runtime.recover();
        if (outcome === 'dispose')
          expect(await runtime.readLifecycle()).toMatchObject({ paused: true, queue: [{ text: 'fresh operator' }] });
        // Delivery replays an unacknowledged admission under the same request ID.
        const replay = await runtime.submitInternalMessage('peer delivery', 'followUp', 'delivery-1');
        await replay.admitted;
        await waitFor(async () => (await count()) === 1);
        // The recovered run requests a model after the replayed input lands, so answer each request as it opens.
        let answered = 0;
        await waitFor(async () => {
          for (; answered < streams.length; answered++)
            streams[answered]!.push({ type: 'done', reason: 'stop', message: message('answer') });
          return (await runtime.readLifecycle()).operation === null;
        });
        await replay.settled;
        expect(await count()).toBe(1);
      } finally {
        release();
        await runtime.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('holds nextTurn through internal and automatic runs until an ordinary user prompt', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      await (
        await runtime.submitInternalMessage(
          { role: 'custom', customType: 'deferred', content: 'next user context', display: true, timestamp: 1 },
          'nextTurn',
        )
      ).settled;
      expect(streams).toHaveLength(0);
      expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('next user context');
      expect((await runtime.readState()).pendingMessageCount).toBe(1);
      const internal = await runtime.submitInternalMessage('environmental input');
      await waitFor(() => streams.length === 1);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).not.toContain('next user context');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('internal done') });
      await internal.settled;
      await runtime.nextRun('automatic input');
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).not.toContain('next user context');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('automatic done') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      const ordinary = await runtime.submitPrompt('ordinary user');
      await waitFor(() => streams.length === 3);
      expect(canonicalContextJson(streamSimple.mock.calls[2]![1]).split('next user context')).toHaveLength(2);
      expect((await runtime.readState()).pendingMessageCount).toBe(0);
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await ordinary.settled;
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['internal continuation', 'normal Send'] as const)(
    'after a fresh Stop only an explicit Send or Resume wakes the agent: %s',
    async (source) => {
      const { repository, models, streams } = fixtures(true);
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      try {
        const active = await runtime.submitPrompt('operator');
        await waitFor(() => streams.length === 1);
        await runtime.enqueueAutomatic('operator queued');
        await runtime.abort();
        await active.settled;
        const internal =
          source === 'normal Send'
            ? await runtime.submitPrompt('fresh operator Send')
            : await runtime.submitInternalMessage('goal continue');
        if (source === 'internal continuation') {
          await runtime.recover();
          expect(await runtime.readLifecycle()).toMatchObject({
            paused: true,
            holdReason: 'stopped',
            heldMessageCount: 2,
            operation: null,
          });
          expect(streams).toHaveLength(1);
          await runtime.clearQueue();
          await runtime.resumeQueue();
          await waitFor(() => streams.length === 2);
          streams[1]!.push({ type: 'done', reason: 'stop', message: message('resumed') });
          await internal.settled;
          return;
        }
        await waitFor(() => streams.length === 2);
        // A person's Send ends the Stop, so the queue no longer holds and runs after the Send.
        expect(await runtime.readLifecycle()).toMatchObject({ paused: false, queue: [{ text: 'operator queued' }] });
        expect((await runtime.readLifecycle()).holdReason).toBeUndefined();
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('continued') });
        await internal.settled;
        await waitFor(() => streams.length === 3);
        streams[2]!.push({ type: 'done', reason: 'stop', message: message('queued done') });
        await waitFor(async () => (await runtime.readLifecycle()).operation === null);
        expect((await runtime.readLifecycle()).queue).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('explains terminal overflow without echoing legacy instructions or provider details', () => {
    expect(safeModelErrorMessage('Antigravity prompt is too long. Run /compact. secret-fixture')).toBe(
      'Antigravity prompt is too long. Automatic compaction could not make it fit.',
    );
  });

  it.each(['success', 'failure'])('defers Antigravity overflow until recovery ends: %s', async (result) => {
    const bridge = { ...model, provider: 'antigravity-bridge' };
    const { repository, models, streams, streamSimple } = fixtures(false, bridge);
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'tool receipt' }] }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completeSimple = vi.fn(async () => {
      await gate;
      return message(result === 'success' ? 'compact history' : '');
    });
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models: Object.assign(models, { completeSimple }),
      model: bridge,
      tools: [{ name: 'once', description: 'fixture', parameters: Type.Object({}), execute }],
      compaction: { enabled: true },
    });
    const errors: unknown[] = [];
    runtime.onPresentationFrame((frame) => {
      if (frame.type === 'error') errors.push(frame);
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'superseded history '.repeat(100), timestamp: 1 });
      const active = await runtime.submitPrompt('latest instruction');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({
        type: 'done',
        reason: 'toolUse',
        message: {
          ...message(''),
          provider: bridge.provider,
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'one', name: 'once', arguments: {} }],
        },
      });
      await waitFor(() => streams.length === 2);
      streams[1]!.push({
        type: 'error',
        reason: 'error',
        error: {
          ...message(''),
          provider: bridge.provider,
          content: [],
          stopReason: 'error',
          errorMessage: 'Antigravity prompt is too long.',
        },
      });
      await vi.waitFor(() => expect(completeSimple).toHaveBeenCalledOnce());
      expect((await runtime.readState()).isIdle).toBe(false);
      expect((await runtime.readLifecycle()).operation).not.toBeNull();
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
      expect(
        (await runtime.readEntries()).entries.filter(
          (entry) => entry.type === 'message' && entry.message.role === 'assistant',
        ),
      ).toHaveLength(1);
      expect(errors).toEqual([]);
      release();
      if (result === 'failure') {
        const explanation = 'Antigravity prompt is too long. Automatic compaction could not make it fit.';
        await expect(active.settled).rejects.toThrow(explanation);
        await waitFor(() => errors.length > 0);
        expect(errors).toEqual([
          {
            type: 'error',
            submissionId: Number(active.receipt?.submissionId),
            error: expect.stringContaining(explanation),
          },
        ]);
        expect(streamSimple).toHaveBeenCalledTimes(2);
        expect(execute).toHaveBeenCalledOnce();
        return;
      }
      await waitFor(() => streams.length === 3);
      expect((await runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(true);
      const rebuilt = JSON.stringify(streamSimple.mock.calls[2]![1].messages);
      expect(rebuilt).toContain('compact history');
      expect(rebuilt).toContain('latest instruction');
      expect(rebuilt).not.toContain('superseded history');
      expect(rebuilt).toContain('tool receipt');
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('answered') });
      await active.settled;
      expect(streamSimple).toHaveBeenCalledTimes(3);
      expect(execute).toHaveBeenCalledOnce();
      expect(completeSimple).toHaveBeenCalledOnce();
      expect(errors).toEqual([]);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it.each(['direct', 'history', 'threshold', 'steering', 'abort', 'decline', 'still oversized'])(
    'holds the original Antigravity turn while summarizing oversized tool output: %s',
    async (scenario) => {
      const bridge = { ...model, provider: 'antigravity-bridge' };
      const { repository, models, streams, streamSimple } = fixtures(true, bridge);
      // Each result fits the 50 KiB tool cap, but their UTF-8 text exceeds the bridge limit.
      const output = '文'.repeat(16_000);
      const tools = ['one', 'two', 'three', 'four'].map((name) => ({
        name,
        description: 'fixture',
        parameters: Type.Object({}),
        execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: output }] })),
      }));
      const calls: AssistantMessage = {
        ...message(''),
        provider: bridge.provider,
        stopReason: 'toolUse',
        content: tools.map(({ name }) => ({ type: 'toolCall' as const, id: name, name, arguments: {} })),
      };
      const reasons: string[] = [];
      const errors: unknown[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let exchange: string[] = [];
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model: bridge,
        tools,
        compaction: {
          enabled: true,
          // Cross the blocking threshold only after the tools run. Request one more token
          // than the exchange to put the safe cut at the latest user instruction.
          keepRecentTokens: estimateMessageTokens(calls) + tools.length * estimateTextTokens(output) + 1,
          backgroundTokens: 0,
          reserveTokens: scenario === 'threshold' ? 50_000 : 0,
        },
        async beforeCompaction({ reason, preparation }) {
          reasons.push(reason);
          const messages = preparation.messagesToSummarize;
          if (!preparation.toolRecovery) {
            return { compaction: { summary: 'old context', tokensBefore: 100, retainedTail: [] } };
          }
          exchange = messages.map((item) => item.role);
          await gate;
          if (scenario === 'decline') return { decline: true };
          return { compaction: { summary: 'compact receipt', tokensBefore: 100, retainedTail: [] } };
        },
      });
      runtime.onPresentationFrame((frame) => {
        if (frame.type === 'error') errors.push(frame);
      });
      const overflow = () =>
        streams.at(-1)!.push({
          type: 'error',
          reason: 'error',
          error: {
            ...message(''),
            provider: bridge.provider,
            content: [],
            stopReason: 'error',
            errorMessage: 'Antigravity prompt is too long.',
          },
        });
      try {
        if (scenario === 'history' || scenario === 'threshold') {
          await runtime.appendMessage({
            role: 'user',
            content: 'older history '.repeat(100),
            timestamp: 1,
          });
        }
        const active = await runtime.submitPrompt('latest instruction');
        const settled = active.settled.then(
          () => 'done',
          (error: unknown) => String(error),
        );
        await waitFor(() => streams.length === 1);
        const operation = (await runtime.readLifecycle()).operation;
        expect(operation?.kind).toBe('run');
        if (scenario === 'steering') await runtime.steer('also report the total');
        streams[0]!.push({ type: 'done', reason: 'toolUse', message: calls });
        await waitFor(() => streams.length === 2);
        expect(JSON.stringify(streamSimple.mock.calls[1]![1].messages).split(output)).toHaveLength(tools.length + 1);
        overflow();
        if (scenario === 'history') {
          await waitFor(() => streams.length === 3);
          expect(JSON.stringify(streamSimple.mock.calls[2]![1].messages)).toContain(output);
          overflow();
        }
        await vi.waitFor(() => expect(exchange.length, JSON.stringify({ reasons, errors })).toBeGreaterThan(0));
        expect(exchange).toEqual(['assistant', ...tools.map(() => 'toolResult')]);
        const attempts = scenario === 'history' ? 3 : 2;
        expect(reasons).toEqual(
          scenario === 'threshold'
            ? ['threshold', 'overflow']
            : scenario === 'history'
              ? ['overflow', 'overflow']
              : ['overflow'],
        );
        expect(await runtime.readLifecycle()).toMatchObject({ operation, queue: [] });
        expect((await runtime.readState()).isIdle).toBe(false);
        expect(streamSimple).toHaveBeenCalledTimes(attempts);
        expect(errors).toEqual([]);
        if (scenario === 'abort') {
          const abort = runtime.abort();
          await waitFor(async () => (await runtime.readLifecycle()).operation?.status !== 'open');
          release();
          await abort;
          await settled;
          expect(streamSimple).toHaveBeenCalledTimes(attempts);
          expect(errors).toEqual([]);
          return;
        }
        release();
        if (scenario !== 'decline') {
          await waitFor(() => streams.length === attempts + 1);
          const { entries } = await runtime.readEntries();
          expect(entries.filter((entry) => entry.type === 'compaction')).toHaveLength(reasons.length);
          expect(JSON.stringify(entries).split(output)).toHaveLength(tools.length + 1);
          const replay = canonicalContextJson({ messages: streamSimple.mock.calls[attempts]![1].messages });
          expect(replay).toContain('latest instruction');
          expect(replay).toContain('compact receipt');
          if (scenario === 'steering') expect(replay.split('also report the total')).toHaveLength(2);
          expect(replay).not.toContain(output);
          expect(replay).not.toContain('"continue"');
          expect((await runtime.readLifecycle()).operation).toEqual(operation);
          if (scenario === 'still oversized') overflow();
          else streams.at(-1)!.push({ type: 'done', reason: 'stop', message: message('answered') });
        }
        if (scenario === 'decline' || scenario === 'still oversized') {
          expect(await settled).toContain('Antigravity prompt is too long.');
          await waitFor(() => errors.length > 0);
          expect(errors).toHaveLength(1);
          expect(reasons).toEqual(['overflow']);
        } else {
          expect(await settled).toBe('done');
          expect(errors).toEqual([]);
        }
        for (const tool of tools) expect(tool.execute).toHaveBeenCalledOnce();
        expect(streamSimple).toHaveBeenCalledTimes(scenario === 'decline' ? attempts : attempts + 1);
        expect(await runtime.readLifecycle()).toMatchObject({ operation: null, queue: [] });
      } finally {
        release();
        await runtime.dispose();
      }
    },
  );

  it('summarizes model failure details before publishing a live error notice', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const errors: unknown[] = [];
    runtime.onPresentationFrame((event) => {
      if (event.type === 'error') errors.push(event);
    });
    try {
      const active = await runtime.submitPrompt('safe provider failure');
      await waitFor(() => streams.length === 1);
      const providerDetail = 'OpenAI API error (401): expired_secret_key sk-test-provider-payload';
      streams[0]!.push({
        type: 'error',
        reason: 'error',
        error: { ...message(''), stopReason: 'error', errorMessage: providerDetail },
      });
      await expect(active.settled).rejects.toThrow(
        'Agent submission failed: model_error: The model could not complete this response. Check the provider connection and try again.',
      );
      await waitFor(() => errors.length > 0);
      expect(JSON.stringify(errors)).not.toContain(providerDetail);
      expect(errors).toContainEqual({
        type: 'error',
        submissionId: Number(active.receipt?.submissionId),
        error:
          'Error: Agent submission failed: model_error: The model could not complete this response. Check the provider connection and try again.',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('surfaces a safe reconnect notice for OAuth refresh failures without leaking payloads', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const errors: unknown[] = [];
    runtime.onPresentationFrame((event) => {
      if (event.type === 'error') errors.push(event);
    });
    try {
      const active = await runtime.submitPrompt('expired oauth failure');
      await waitFor(() => streams.length === 1);
      const providerDetail =
        'OAuth refresh failed for openai-codex: OpenAI Codex token refresh failed (401): {"error":{"code":"refresh_token_reused","token":"rt-secret-fixture"}}';
      streams[0]!.push({
        type: 'error',
        reason: 'error',
        error: { ...message(''), stopReason: 'error', errorMessage: providerDetail },
      });
      await expect(active.settled).rejects.toThrow(
        'Agent submission failed: model_error: Provider sign-in expired. Reconnect in Settings > Providers.',
      );
      await waitFor(() => errors.length > 0);
      expect(JSON.stringify(errors)).not.toContain('rt-secret-fixture');
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['completed', 'aborted with partial', 'aborted before assistant', 'failed'] as const)(
    'reports authoritative run cancellation for %s',
    async (outcome) => {
      const { repository, models, streams } = fixtures();
      if (outcome === 'aborted before assistant') {
        models.streamSimple = vi.fn(() => {
          const stream = createAssistantMessageEventStream();
          streams.push(stream);
          return stream;
        });
      }
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      const ends: { aborted?: boolean }[] = [];
      const settledFrames: unknown[] = [];
      runtime.onEvent((event) => {
        if (event.type === 'run_end') ends.push(event);
      });
      runtime.onPresentationFrame((frame) => {
        if (frame.type === 'agent_settled') settledFrames.push(frame);
      });
      try {
        const active = await runtime.submitPrompt('settle');
        await waitFor(() => streams.length === 1);
        if (outcome.startsWith('aborted')) await runtime.abort();
        else if (outcome === 'failed')
          streams[0]!.push({ type: 'error', reason: 'error', error: { ...message('failure'), stopReason: 'error' } });
        else streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
        if (outcome === 'failed') await expect(active.settled).rejects.toThrow('model_error');
        else await active.settled;
        await waitFor(() => ends.length === 1);
        await waitFor(async () => (await runtime.readLifecycle()).operation === null);
        await waitFor(() => settledFrames.length === 1);
        // One terminal event per run, even when the abort lands mid-stream.
        expect(ends).toEqual([expect.objectContaining({ aborted: outcome.startsWith('aborted') })]);
        expect(settledFrames).toHaveLength(1);
        if (outcome === 'aborted before assistant')
          expect(
            (await runtime.readEntries()).entries.filter(
              (entry) => entry.type === 'message' && entry.message.role === 'assistant',
            ),
          ).toHaveLength(0);
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('reports one abort when the provider also reports it', async () => {
    // The signal-aware provider pushes its own `aborted` error after Po's cancel already ended the stream.
    // ponytail: pi-ai's EventStream also drops pushes after the first terminal event, so this guards the
    // observable turn (one run_end, no duplicate entries), not Po's `ended` flag on its own.
    const { repository, models, streams } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const ends: { aborted?: boolean }[] = [];
    const errors: unknown[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'run_end') ends.push(event);
      if (event.type === 'error') errors.push(event);
    });
    try {
      const active = await runtime.submitPrompt('stop me');
      await waitFor(() => streams.length === 1);
      await runtime.abort();
      await active.settled;
      await waitFor(() => ends.length === 1);
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(ends).toEqual([expect.objectContaining({ aborted: true })]);
      expect(errors).toEqual([]);
      // An aborted empty turn persists no assistant message, so a second abort would surface as an extra entry.
      expect((await runtime.readEntries()).entries).toEqual([
        expect.objectContaining({ message: expect.objectContaining({ role: 'user' }) }),
        expect.objectContaining({ message: expect.objectContaining({ role: 'system' }) }),
        expect.objectContaining({ customType: 'po.agent-settled' }),
      ]);
    } finally {
      await runtime.dispose();
    }
  });
  it('wakes automatic work after settlement without a prompt waiter', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const frames: Record<string, unknown>[] = [];
    runtime.onPresentationFrame((frame) => frames.push(frame));
    try {
      await runtime.enqueueAutomatic('first');
      await waitFor(() => streams.length === 1);
      await runtime.enqueueAutomatic('second');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      await waitFor(() => frames.filter((frame) => frame.type === 'agent_settled').length === 2);
      const markers = (await runtime.readEntries()).entries.filter(
        (entry) => entry.type === 'custom' && entry.customType === 'po.agent-settled',
      );
      expect(markers.map((entry) => entry.type === 'custom' && entry.data)).toEqual(
        frames
          .filter((frame) => frame.type === 'agent_settled')
          .map(({ runId, timestamp }) => ({
            runId,
            timestamp,
            entryIds: expect.arrayContaining([expect.any(String)]),
          })),
      );
      expect(frames.filter((frame) => frame.type === 'lifecycle_update').at(-1)).toMatchObject({
        lifecycle: { operation: null, queue: [] },
      });
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['native', 'manual'])('wakes automatic work after %s compaction', async (kind) => {
    const { repository, models, streams, streamSimple } = fixtures();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeCompaction = vi.fn(async () => {
      await gate;
      return { compaction: { summary: 'summary', tokensBefore: 10, retainedTail: [] } };
    });
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      ...(kind === 'native' ? { compaction: { keepRecentTokens: 0 } } : {}),
      beforeCompaction,
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'old context', timestamp: 1 });
      await runtime.appendMessage({ role: 'user', content: 'recent context', timestamp: 2 });
      const compacted =
        kind === 'manual'
          ? runtime.compact()
          : runtime.lane
              .compact(undefined, BACKGROUND_CONTEXT)
              .then((task) => runtime.harness.waitForTask(task, BACKGROUND_CONTEXT));
      await vi.waitFor(() => expect(beforeCompaction).toHaveBeenCalledOnce());
      const item = await runtime.enqueueAutomatic('annotation feedback', [
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ]);
      expect(await runtime.readLifecycle()).toMatchObject({
        operation: { kind: 'compaction' },
        queue: [{ id: item.id, disposition: 'pending' }],
      });
      expect(streamSimple).not.toHaveBeenCalled();
      release();
      await compacted;
      await waitFor(() => streams.length === 1);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('annotation feedback');
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('AQID');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('applied') });
      await waitFor(async () => {
        const state = await runtime.readLifecycle();
        return state.operation === null && state.queue.length === 0;
      });
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it.each([false, true])('wakes retained automatic work on unlock only if unpaused (paused: %s)', async (paused) => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      await runtime.setAgentLock(true);
      await hold(runtime.harness, paused, 'retained');
      await runtime.setAgentLock(false);
      if (paused) {
        expect(await runtime.readLifecycle()).toMatchObject({ paused: true, queue: [{ id: 'retained' }] });
        expect(streamSimple).not.toHaveBeenCalled();
        await runtime.resumeQueue();
      }
      await waitFor(() => streams.length === 1);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('retained');
    } finally {
      await runtime.dispose();
    }
  });

  it('wakes a follow-up committed after an external operation completes', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let finishExternal!: () => void;
    const externalGate = new Promise<void>((resolve) => {
      finishExternal = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const work = vi.fn(() => externalGate);
    try {
      const external = runtime.runExternalOperation(work);
      await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
      const commit = runtime.harness.commit.bind(runtime.harness);
      const heldCommit = vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (...args) => {
        await commitGate;
        return commit(...args);
      });
      const queued = runtime.followUp('late follow-up');
      await vi.waitFor(() => expect(heldCommit).toHaveBeenCalledOnce());
      const snapshot = vi.spyOn(runtime.harness, 'snapshot');
      finishExternal();
      await external;
      // Wait for publication and dispatch to read the empty held queue before allowing the late write.
      const reads = snapshot.mock.calls.flatMap(([doc], index) =>
        Object.is(doc, HeldQueueDoc) ? [snapshot.mock.results[index]!.value] : [],
      );
      expect(reads).toHaveLength(2);
      await Promise.all(reads);
      releaseCommit();
      await queued;
      await waitFor(() => streams.length === 1);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('late follow-up');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('handled') });
      await waitFor(async () => {
        const state = await runtime.readLifecycle();
        return state.operation === null && state.queue.length === 0;
      });
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      finishExternal();
      releaseCommit();
      await runtime.dispose();
    }
  });

  it('does not idle a successor admitted while prior event delivery is pending', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const frames: Record<string, unknown>[] = [];
    const ends: { successorActive?: boolean }[] = [];
    runtime.onPresentationFrame((frame) => frames.push(frame));
    runtime.onEvent((event) => {
      if (event.type === 'run_end') ends.push(event);
    });
    runtime.onEvent(async (event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant' && !blocked) {
        blocked = true;
        await gate;
      }
    });
    try {
      const first = await runtime.submitPrompt('first');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => blocked);
      const second = await runtime.submitPrompt('second');
      await waitFor(() => streams.length === 2);
      release();
      await waitFor(() => ends.length === 1);
      expect(ends[0]?.successorActive).toBe(true);
      expect(frames.filter((frame) => frame.type === 'agent_end' || frame.type === 'agent_settled')).toHaveLength(0);
      expect((await runtime.readLifecycle()).operation).not.toBeNull();
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await first.settled;
      await second.settled;
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('pauses queued work on abort until explicit resume and then dispatches it once', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const queued = await runtime.enqueueAutomatic('second');
      expect((await runtime.readLifecycle()).queue).toEqual([
        expect.objectContaining({ id: queued.id, text: 'second', disposition: 'pending' }),
      ]);
      const activeId = (await runtime.readLifecycle()).operation?.id;
      expect(activeId).toBeTruthy();
      await runtime.abort(activeId);
      expect((await runtime.readLifecycle()).paused).toBe(true);
      const first = streams[0]!;
      first.push({ type: 'done', reason: 'stop', message: message('late output') });
      await active.settled;
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streamSimple).toHaveBeenCalledTimes(1);
      expect((await runtime.readLifecycle()).queue).toEqual([
        expect.objectContaining({ id: queued.id, disposition: 'pending' }),
      ]);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 2);
      const replacement = (await runtime.readLifecycle()).operation;
      expect(replacement?.id).not.toBe(activeId);
      await runtime.abort(activeId);
      expect((await runtime.readLifecycle()).operation?.id).toBe(replacement?.id);
      expect((await runtime.readLifecycle()).paused).toBe(false);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect(streamSimple).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('preserves identical acknowledged steers as distinct queued inputs after abort', async () => {
    const { repository, models, streams } = fixtures();
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.steer('same');
      await runtime.steer('same');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      const after = await runtime.readLifecycle();
      expect(after.paused).toBe(true);
      // Moved on abort, they become operator-visible queue items with distinct identities.
      expect(after.queue).toEqual([
        expect.objectContaining({ text: 'same', delivery: 'steer', disposition: 'pending' }),
        expect.objectContaining({ text: 'same', delivery: 'steer', disposition: 'pending' }),
      ]);
      expect(new Set(after.queue.map((item) => item.id)).size).toBe(2);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('late') });
      await active.settled;
      expect((await runtime.readLifecycle()).queue.map((item) => item.id)).toEqual(after.queue.map((item) => item.id));
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('shows an in-flight steer in the lifecycle and tags its placed entry with the submission id', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const placed: Array<Record<string, unknown>> = [];
    const lifecycles: unknown[] = [];
    runtime.onPresentationFrame((frame) => {
      const entry = frame.entry as (Entry & { submissionId?: string; turnId?: string }) | undefined;
      if (frame.type === 'entry_appended' && entry?.submissionId) placed.push(entry);
      if (frame.type === 'lifecycle_update') lifecycles.push(frame.lifecycle);
    });
    try {
      expect(await runtime.readLifecycle()).not.toHaveProperty('steers');
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.steer('look here');
      const pending = await runtime.readLifecycle();
      expect(pending.queue).toEqual([]);
      expect(pending.steers).toEqual([{ id: expect.any(String), text: 'look here' }]);
      await waitFor(() => lifecycles.some((lifecycle) => (lifecycle as typeof pending).steers?.length === 1));
      const runId = pending.operation?.id;
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => placed.length === 1);
      await waitFor(() => streams.length === 2);
      const successor = (await runtime.readLifecycle()).operation!.id;
      expect(successor).not.toBe(runId);
      expect(await runtime.readLifecycle()).not.toHaveProperty('steers');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await active.settled;
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      // FINAL appends the input in the old task, but only the new run consumes it.
      const settlements = (await runtime.readEntries()).entries.flatMap((entry) =>
        entry.type === 'custom' && entry.customType === 'po.agent-settled'
          ? [entry.data as { runId: string; entryIds: string[] }]
          : [],
      );
      expect(settlements.map((item) => item.runId)).toEqual([runId, successor]);
      expect(settlements[0]!.entryIds).not.toContain(placed[0]!.id);
      expect(settlements[1]!.entryIds).toContain(placed[0]!.id);
      expect(placed[0]).toMatchObject({ submissionId: pending.steers![0]!.id, turnId: successor });
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('keeps a background completion notice steer out of the pending human steers', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const published: string[] = [];
    try {
      runtime.onPresentationFrame((frame) => {
        if (frame.type !== 'lifecycle_update') return;
        for (const steer of (frame.lifecycle as { steers?: { text: string }[] }).steers ?? [])
          published.push(steer.text);
      });
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      // The shape po-runner wakeAgent admits when a background command finishes mid-run.
      await runtime.submitInternalMessage(
        {
          role: 'custom',
          customType: 'po-runner-finished',
          content: 'Command logs:\n1. /tmp/run.log\n\nFailed Tests 1',
          display: true,
          details: { notice: 'Command sequence command-sequence finished: failed' },
          timestamp: 1,
        } as AgentMessage,
        'steer',
        'runner-finished-1',
      );
      await runtime.steer('look here');
      expect((await runtime.readLifecycle()).steers).toEqual([{ id: expect.any(String), text: 'look here' }]);
      await waitFor(() => published.includes('look here'));
      // No lifecycle frame, even one published mid-admission, may show the notice as a person's message.
      expect(published.filter((text) => text.startsWith('Command logs'))).toEqual([]);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await active.settled;
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('lists follow-ups moved on abort so the operator can clear them before resume', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.followUp('later');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      expect((await runtime.readLifecycle()).queue).toEqual([
        expect.objectContaining({ text: 'later', delivery: 'followUp', disposition: 'pending' }),
      ]);
      await runtime.clearQueue();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('late') });
      await active.settled;
      await runtime.resumeQueue();
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streamSimple).toHaveBeenCalledTimes(1);
      expect((await runtime.readState()).pendingMessageCount).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['resume', 'promote'] as const)(
    'places a stranded custom input moved on abort as its own entry after %s',
    async (release) => {
      const { repository, models, streams, streamSimple } = fixtures();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      try {
        const active = await runtime.submitPrompt('long');
        await waitFor(() => streams.length === 1);
        // Like an internal delivery a crash stranded in pi.inbox: this process holds no record of it.
        const custom = {
          role: 'custom',
          customType: 'result',
          content: 'stranded result',
          display: true,
          timestamp: 1,
        };
        await runtime.lane.submit(
          {
            type: 'input',
            content: 'stranded result',
            whenBusy: 'followUp',
            requestId: 'stranded',
            entry: { kind: 'po.entry', data: { type: 'message', message: custom, timestamp: 1 } },
          },
          BACKGROUND_CONTEXT,
        );
        await runtime.abort((await runtime.readLifecycle()).operation?.id);
        const [held] = (await runtime.readLifecycle()).queue;
        expect(held).toMatchObject({ text: 'stranded result', delivery: 'followUp' });
        expect(held).not.toHaveProperty('entry');
        streams[0]!.push({ type: 'done', reason: 'stop', message: message('late') });
        await active.settled;
        await waitFor(async () => (await runtime.readLifecycle()).operation === null);
        if (release === 'resume') await runtime.resumeQueue();
        else expect(await runtime.promoteQueued(held!.id)).toBe('promoted');
        await waitFor(() => streams.length === 2);
        expect(canonicalContextJson(streamSimple.mock.calls[1]![1]).split('stranded result')).toHaveLength(2);
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
        await waitFor(async () => (await runtime.readLifecycle()).operation === null);
        const placed = (await runtime.readEntries()).entries.filter((entry) =>
          JSON.stringify(entry).includes('stranded result'),
        );
        expect(placed).toEqual([
          expect.objectContaining({
            type: 'message',
            message: expect.objectContaining({ role: 'custom', customType: 'result' }),
          }),
        ]);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it('records one entry when a locked agent receives the same internal request twice', async () => {
    const { repository, models, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      initialAgentLocked: true,
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++)
        await (
          await runtime.submitInternalMessage('peer delivery', 'followUp', 'delivery-1')
        ).settled;
      const entries = (await runtime.readEntries()).entries.filter((entry) =>
        JSON.stringify(entry).includes('peer delivery'),
      );
      expect(entries).toHaveLength(1);
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('pops queued follow-up and next-run inputs FIFO after normal settlement', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.followUp('voice');
      await runtime.nextRun('next');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
      expect(streams).toHaveLength(1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('first') });
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('voice');
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).not.toContain('next');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect((await runtime.readState()).pendingMessageCount).toBe(1);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('second') });
      await waitFor(() => streams.length === 3);
      expect(JSON.stringify(streamSimple.mock.calls[2]![1])).toContain('next');
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('third') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      await active.settled;
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('does not publish a cancellation if marking fails and can retry the same target', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const abortTask = vi
        .spyOn(runtime.lane, 'abortRun')
        .mockRejectedValueOnce(new Error('interrupted abort admission'));
      await expect(runtime.abort()).rejects.toThrow('interrupted abort admission');
      const failedAbortLifecycle = await runtime.readLifecycle();
      expect(failedAbortLifecycle.paused).toBe(false);
      expect(failedAbortLifecycle.operation?.status).toBe('open');
      await runtime.recover();
      expect(abortTask).toHaveBeenCalledOnce();
      await runtime.abort(failedAbortLifecycle.operation!.id);
      expect(abortTask).toHaveBeenCalledTimes(2);
      await active.settled;
      expect((await runtime.readLifecycle()).operation).toBeNull();
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, holdReason: 'stopped' });
    } finally {
      await runtime.dispose();
    }
  });
  it('fences automatic input even if the queue was empty at Stop', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('stopped') });
      await active.settled;
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, holdReason: 'stopped' });

      await runtime.enqueueAutomatic('after empty stop');
      await runtime.resume();
      expect(streams).toHaveLength(1);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('after empty stop');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('second') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('runs annotation feedback queued after replacing a turn with no backlog', async () => {
    const { repository, models, streams, streamSimple } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('original');
      await waitFor(() => streams.length === 1);
      const replacement = await runtime.submitUserPrompt('replacement');
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('replaced') });
      await Promise.all([active.settled, replacement.settled]);
      expect(await runtime.readLifecycle()).toMatchObject({ operation: null, queue: [] });

      await runtime.enqueueAutomatic('annotation feedback', [{ type: 'image', data: 'AQID', mimeType: 'image/png' }]);
      await vi.waitFor(() => expect(streams).toHaveLength(3));
      const context = JSON.stringify(streamSimple.mock.calls[2]![1]);
      expect(context).toContain('annotation feedback');
      expect(context).toContain('AQID');
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('applied') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: false, queue: [] });
      expect(streamSimple).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.dispose();
    }
  });
  it('accepts a new turn exactly once while the previous run is still delivering settlement hooks', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    runtime.onEvent(async (event) => {
      if (event.type === 'run_end' && !waiting) {
        waiting = true;
        await gate;
      }
    });
    const operations: (string | undefined)[] = [];
    runtime.onPresentationFrame((frame) => {
      if (frame.type === 'lifecycle_update')
        operations.push((frame.lifecycle as { operation: { id: string } | null }).operation?.id);
    });
    try {
      const first = await runtime.submitPrompt('first');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await waitFor(() => waiting && operations.some((id) => id?.startsWith('settling:')));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const quick = runtime.showSettlementHook!('quick');
      quick();
      vi.advanceTimersByTime(500);
      expect((await runtime.readLifecycle()).settlementHook).toBeUndefined();
      const finish = runtime.showSettlementHook!('slow');
      vi.advanceTimersByTime(499);
      expect((await runtime.readLifecycle()).settlementHook).toBeUndefined();
      vi.advanceTimersByTime(1);
      vi.useRealTimers();
      expect((await runtime.readLifecycle()).settlementHook).toBe('slow');
      const next = await runtime.submitPrompt('new question', undefined, 'steer');
      await waitFor(() => streams.length === 2);
      expect(canonicalContextJson(streamSimple.mock.calls[1]![1]).match(/new question/g)).toHaveLength(1);
      const successor = await runtime.readLifecycle();
      expect(successor.operation?.id).not.toMatch(/^settling:/);
      expect(successor.settlementHook).toBeUndefined();
      finish();
      release();
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('next answer') });
      await Promise.all([first.settled, next.settled]);
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect((await runtime.readLifecycle()).operation).toBeNull();
    } finally {
      vi.useRealTimers();
      release();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('holds a message queued mid-stop and drains it only on explicit resume', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settlingAbort = false;
    runtime.onEvent(async (event) => {
      if (event.type === 'run_end' && !settlingAbort) {
        settlingAbort = true;
        await gate;
      }
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      await waitFor(() => settlingAbort);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, holdReason: 'stopped' });
      expect((await runtime.readLifecycle()).operation?.id).toMatch(/^settling:.+/);

      const queuedMidStop = await runtime.enqueueAutomatic('queued mid-stop');
      expect(streams).toHaveLength(1);
      expect((await runtime.readLifecycle()).queue).toEqual([
        expect.objectContaining({ id: queuedMidStop.id, text: 'queued mid-stop' }),
      ]);

      release();
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('stopped') });
      await active.settled;
      expect(streams).toHaveLength(1);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('queued mid-stop');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('second') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      release();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('retains a paused queue across an actual SQLite close and reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lifecycle-'));
    const { models, streams, streamSimple } = fixtures();
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'lifecycle_restart',
        models,
        model,
      });
    let runtime = await open();
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const pending = await runtime.enqueueAutomatic('after restart');
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('late') });
      await active.settled;
      await runtime.dispose();
      runtime = await open();
      await runtime.recover();
      const recovered = await runtime.readLifecycle();
      expect(recovered.paused).toBe(true);
      expect(recovered.queue).toEqual([expect.objectContaining({ id: pending.id, text: 'after restart' })]);
      expect(streamSimple).toHaveBeenCalledTimes(1);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('resumed') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streamSimple).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A rejected settled-marker write used to poison the run_end chain, so the operation never
  // cleared and every later prompt read as "A turn is already running".
  it('settles the run and frees the lane when the settled marker cannot be written', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-settled-'));
    const { models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      cwd: root,
      sessionId: 'settled_marker_failure',
      models,
      model,
    });
    const frames: string[] = [];
    runtime.onPresentationFrame((frame) => frames.push(String(frame.type)));
    let failed = false;
    const commit = runtime.harness.commit.bind(runtime.harness);
    const failMarker = vi.spyOn(runtime.harness, 'commit').mockImplementation((change, ctx) =>
      commit(
        (tx) =>
          change(
            new Proxy(tx, {
              get(target, key) {
                if (key === 'appendEntry')
                  return async (...args: Parameters<typeof target.appendEntry>) => {
                    const draft: unknown = args[1];
                    if (
                      !failed &&
                      typeof draft === 'object' &&
                      draft !== null &&
                      'kind' in draft &&
                      draft.kind === 'po.agent-settled'
                    ) {
                      failed = true;
                      throw new Error('marker unavailable');
                    }
                    return target.appendEntry(...args);
                  };
                const value: unknown = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ),
        ctx,
      ),
    );
    try {
      const first = await runtime.submitPrompt('first');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('one') });
      await first.settled;
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(failMarker).toHaveBeenCalled();
      expect(failed).toBe(true);
      expect(frames).toContain('agent_settled');

      const second = await runtime.submitPrompt('second');
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('two') });
      await second.settled;
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('promotes busy queued work at the native boundary without aborting or pausing automatic neighbors', async () => {
    const { repository, models, streams, streamSimple } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('active');
      await waitFor(() => streams.length === 1);
      const signal = streamSimple.mock.calls[0]![2]!.signal!;
      const selected = await runtime.enqueueAutomatic('selected-boundary');
      const neighbor = await runtime.enqueueAutomatic('neighbor-after-complete');
      const id = (await runtime.readLifecycle()).operation!.id;
      expect(await runtime.readLifecycle()).toMatchObject({ paused: false });
      expect(await runtime.promoteQueued(selected.id, id)).toBe('promoted');
      expect(signal.aborted).toBe(false);
      expect(streams).toHaveLength(1);
      expect(await runtime.readLifecycle()).toMatchObject({
        paused: false,
        queue: [
          { id: selected.id, disposition: 'handoff' },
          { id: neighbor.id, disposition: 'pending' },
        ],
      });
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(() => streams.length === 2);
      const boundaryContext = canonicalContextJson(streamSimple.mock.calls[1]![1]);
      expect(boundaryContext.split('selected-boundary')).toHaveLength(2);
      expect(boundaryContext).not.toContain('neighbor-after-complete');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('selected answer') });
      await active.settled;
      await waitFor(() => streams.length === 3);
      const neighborContext = canonicalContextJson(streamSimple.mock.calls[2]![1]);
      expect(neighborContext.split('selected-boundary')).toHaveLength(2);
      expect(neighborContext.split('neighbor-after-complete')).toHaveLength(2);
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('neighbor answer') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: false, queue: [] });
      expect(streams).toHaveLength(3);
    } finally {
      await runtime.dispose();
    }
  });

  it('removes one pending item without replaying its neighbors and promotes by stable identity', async () => {
    const { repository, models, streams } = fixtures();
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const first = await runtime.enqueueAutomatic('first');
      const middle = await runtime.enqueueAutomatic('middle');
      const last = await runtime.enqueueAutomatic('last');
      expect(await runtime.removeQueued(middle.id)).toBe('removed');
      const id = (await runtime.readLifecycle()).operation?.id;
      expect(id).toBeTruthy();
      expect(await runtime.promoteQueued(first.id, id!)).toBe('promoted');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(() => streams.length === 2);
      expect((await runtime.readLifecycle()).queue.map((item) => item.id)).toEqual([last.id]);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('selected') });
      await waitFor(() => streams.length === 3);
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('neighbor') });
      await active.settled;
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('does not resurrect an input removed while promotion is awaiting its commit', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const gate = { promise: Promise.resolve(), resolve: () => {} };
    gate.promise = new Promise<void>((resolve) => {
      gate.resolve = resolve;
    });
    let blocked = false;
    try {
      await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const queued = await runtime.enqueueAutomatic('must not run');
      const operationId = (await runtime.readLifecycle()).operation!.id;
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, context) => {
        blocked = true;
        await gate.promise;
        return commit(change, context);
      });
      const submit = vi.spyOn(runtime.lane, 'submit');
      const promoting = runtime.promoteQueued(queued.id, operationId);
      await waitFor(() => blocked);
      expect(await runtime.removeQueued(queued.id)).toBe('removed');
      gate.resolve();
      expect(await promoting).toBe('not_found');
      expect(submit).not.toHaveBeenCalled();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      gate.resolve();
      await runtime.dispose();
    }
  });

  it('does not report removal when a concurrent handoff already claimed the input', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const gate = { promise: Promise.resolve(), resolve: () => {} };
    gate.promise = new Promise<void>((resolve) => {
      gate.resolve = resolve;
    });
    let blocked = false;
    try {
      await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const queued = await runtime.enqueueAutomatic('claimed');
      const operationId = (await runtime.readLifecycle()).operation!.id;
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, context) => {
        blocked = true;
        await gate.promise;
        return commit(change, context);
      });
      const removing = runtime.removeQueued(queued.id);
      await waitFor(() => blocked);
      expect(await runtime.promoteQueued(queued.id, operationId)).toBe('promoted');
      gate.resolve();
      expect(await removing).toBe('in_flight');
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: queued.id, disposition: 'handoff' }]);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(() => streams.length === 2);
      expect(await runtime.removeQueued(queued.id)).toBe('already_consumed');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
    } finally {
      gate.resolve();
      await runtime.dispose();
    }
  });

  it('claims an explicitly queued input before promoting it to steer', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    const gate = { promise: Promise.resolve(), resolve: () => {} };
    gate.promise = new Promise<void>((resolve) => {
      gate.resolve = resolve;
    });
    let blocked = false;
    try {
      await runtime.submitPrompt('active');
      await waitFor(() => streams.length === 1);
      await runtime.enqueueAutomatic('pending');
      const queued = (await runtime.readLifecycle()).queue[0]!;
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, context) => {
        const result = await commit(change, context);
        blocked = true;
        await gate.promise;
        return result;
      });
      expect(queued).toMatchObject({ scheduling: 'automatic', disposition: 'pending' });
      const starting = runtime.promoteQueued(queued.id, (await runtime.readLifecycle()).operation!.id);
      await waitFor(() => blocked);
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: queued.id, disposition: 'handoff' }]);
      gate.resolve();
      expect(await starting).toBe('promoted');
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: queued.id, disposition: 'handoff' }]);
      expect(await runtime.promoteQueued(queued.id)).toBe('in_flight');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(() => streams.length === 2);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
    } finally {
      gate.resolve();
      await runtime.dispose();
    }
  });

  it('starts persisted idle automatic work when reopening the session', async () => {
    const { repository, models, streams } = fixtures();
    const session = repository;
    await hold(createSession(session), false, 'recovered');
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      await expect(runtime.resume()).resolves.toBe(false);
      await waitFor(() => streams.length === 1);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('admits immediate user input while preserving paused queued inputs with images', async () => {
    const { repository, models, streams } = fixtures(true);
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    const image = { type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' };
    try {
      const first = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      await runtime.followUp('follow-up', [image]);
      const automatic = await runtime.enqueueAutomatic('automatic', [image]);
      const before = (await runtime.readLifecycle()).queue;
      const replacement = await runtime.submitUserPrompt('voice now', [image]);
      await first.settled;
      await waitFor(() => streams.length === 2);
      // The interruption moves the follow-up out of pi.inbox into the visible queue, ahead of the held input.
      expect(await runtime.readLifecycle()).toMatchObject({
        paused: true,
        queue: [
          { text: 'follow-up', images: [image], delivery: 'followUp', disposition: 'pending' },
          ...before.map((entry) => ({ ...entry, disposition: 'pending' })),
        ],
      });
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await replacement.settled;
      const entries = (await runtime.readEntries()).entries;
      expect(
        entries.filter(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'user' &&
            JSON.stringify(entry.message.content).includes('voice now'),
        ),
      ).toHaveLength(1);
      expect(streams).toHaveLength(2);
      expect((await runtime.readLifecycle()).queue.find((entry) => entry.id === automatic.id)?.images).toEqual([image]);
      await runtime.resumeQueue();
      await waitFor(() => streams.length === 3);
      streams[2]!.push({ type: 'done', reason: 'stop', message: message('resumed') });
      await waitFor(() => streams.length === 4);
      streams[3]!.push({ type: 'done', reason: 'stop', message: message('last') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('sends one selected paused input from idle and rejects stale active targets', async () => {
    const { repository, models, streams } = fixtures(true);
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const first = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const one = await runtime.enqueueAutomatic('one');
      const two = await runtime.enqueueAutomatic('two');
      // The person's stop, as the cockpit sends it.
      await runtime.abort();
      await first.settled;
      expect(await runtime.promoteQueued(one.id, 'stale')).toBe('target_changed');
      expect(await runtime.promoteQueued(one.id)).toBe('promoted');
      await waitFor(() => streams.length === 2);
      expect(await runtime.promoteQueued(two.id)).toBe('target_changed');
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, queue: [{ id: two.id }] });
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streams).toHaveLength(2);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it.each([
    ['a shutdown sends it once the session starts again', false, 2],
    ["a person's stop keeps it paused across that start", true, 1],
  ] as const)('holds a queued message still while the session closes: %s', async (_name, stopped, runs) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-shutdown-'));
    const { models, streams } = fixtures(true);
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'shutdown_queue',
        models,
        model,
      });
    let runtime = await open();
    try {
      const running = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const queued = await runtime.enqueueAutomatic('after');
      if (stopped) await runtime.abort();
      // What a closing session host does; nothing may start while it closes.
      await runtime.interrupt();
      await running.settled;
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, queue: [{ id: queued.id }] });
      await runtime.dispose();
      runtime = await open();
      await runtime.resume();
      await waitFor(() => streams.length === runs);
      expect(await runtime.readLifecycle()).toMatchObject(
        stopped ? { paused: true, queue: [{ id: queued.id }] } : { paused: false, queue: [] },
      );
      if (!stopped) {
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
        await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('blocks competing admissions during cancellation without holding the mutation line', async () => {
    const { repository, models, streams } = fixtures();
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const first = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      let releaseAbort!: () => void;
      const abortGate = new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });
      const nativeAbort = runtime.lane.abortRun.bind(runtime.lane);
      const barrier = vi.spyOn(runtime.lane, 'abortRun').mockImplementationOnce(async (...args) => {
        await abortGate;
        return nativeAbort(...args);
      });
      const replacement = runtime.submitUserPrompt('voice now');
      await vi.waitFor(() => expect(barrier).toHaveBeenCalledOnce());
      expect((await runtime.readLifecycle()).operation?.status).toBe('open');
      await expect(runtime.submitPrompt('competitor')).rejects.toThrow('interruption');
      await expect(runtime.submitUserPrompt('second interruption')).rejects.toThrow('interruption');
      await expect(runtime.resumeQueue()).rejects.toThrow('interruption');
      await expect(runtime.compact()).rejects.toThrow('interruption');
      await expect(runtime.navigateTree(null)).rejects.toThrow('interruption');
      const retained = await runtime.enqueueAutomatic('retained');
      expect(await runtime.removeQueued(retained.id)).toBe('removed');
      releaseAbort();
      await waitFor(async () => (await runtime.readLifecycle()).operation?.status === 'aborting');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('late') });
      await first.settled;
      const admitted = await replacement;
      await waitFor(() => streams.length === 2);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await admitted.settled;
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('serializes user admissions after asynchronous command dispatch', async () => {
    const { repository, models } = fixtures(true);
    let release!: () => void;
    const commands = new Promise<false>((resolve) => {
      release = () => resolve(false);
    });
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      dispatchCommand: () => commands,
    });
    try {
      const outcomes = Promise.allSettled([runtime.submitUserPrompt('first'), runtime.submitUserPrompt('second')]);
      release();
      const [first, second] = await outcomes;
      expect(first.status).toBe('fulfilled');
      expect(second).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: 'A user interruption is already being admitted' }),
      });
    } finally {
      release();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('does not expose fresh user input to queue removal before its admission claim', async () => {
    const { repository, models } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const native = runtime.lane.submit.bind(runtime.lane);
    const submit = vi.spyOn(runtime.lane, 'submit').mockImplementationOnce(async (...args) => {
      blocked = true;
      await gate;
      return native(...args);
    });
    try {
      const admission = Promise.allSettled([runtime.submitUserPrompt('removed')]);
      await waitFor(() => blocked);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      await runtime.clearQueue();
      release();
      expect(await admission).toEqual([
        {
          status: 'fulfilled',
          value: {
            receipt: {
              requestId: expect.any(String),
              submissionId: expect.any(String),
              requestedDelivery: 'interrupt',
              admissionKind: 'harness_submission',
            },
            settled: expect.any(Promise),
          },
        },
      ]);
      expect(submit).toHaveBeenCalledOnce();
    } finally {
      release();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('reconciles a selected native acceptance with a lost acknowledgement without retrying', async () => {
    const { repository, models, streams } = fixtures(true);
    const session = repository;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
    });
    try {
      const first = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const selected = await runtime.enqueueAutomatic('selected');
      const id = (await runtime.readLifecycle()).operation!.id;
      const commit = runtime.harness.commit.bind(runtime.harness);
      let accepted = false;
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, context) => {
        await commit(change, context);
        accepted = true;
        throw new Error('acknowledgement lost');
      });
      expect(await runtime.promoteQueued(selected.id, id)).toBe('promoted');
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(() => streams.length === 2);
      expect(accepted).toBe(true);
      await runtime.recover();
      expect(await runtime.removeQueued(selected.id)).toBe('already_consumed');
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(streams).toHaveLength(2);
      await first.settled;
    } finally {
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });
  it('admits steering during a held tool without aborting or delivering early', async () => {
    const { repository, models, streams, streamSimple } = fixtures(true);
    let started!: () => void;
    let release!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let aborted = false;
    const runtime = await createDirectHarnessRuntime({
      resolveHumanIdentity,
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      tools: [
        {
          name: 'gated',
          label: 'Gated',
          description: 'Waits for release',
          parameters: Type.Object({}),
          async execute(_id, _args, _update, _toolContext, _invocation, context) {
            context.abortSignal!.addEventListener(
              'abort',
              () => {
                aborted = true;
              },
              { once: true },
            );
            started();
            await gate;
            return { content: [{ type: 'text', text: 'released tool result' }], details: undefined };
          },
        },
      ],
    });
    try {
      const first = await runtime.submitPrompt('use tool', undefined, undefined, undefined, steeringOperator);
      await waitFor(() => streams.length === 1);
      streams[0]!.push({
        type: 'done',
        reason: 'toolUse',
        message: {
          ...message('tool'),
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'gated-1', name: 'gated', arguments: {} }],
        },
      });
      await toolStarted;
      const target = (await runtime.readLifecycle()).operation!.id;
      await runtime.steer('steered', undefined, target, steeringOperator);
      expect(aborted).toBe(false);
      expect(streams).toHaveLength(1);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).not.toContain('steered');
      release();
      await waitFor(() => streams.length === 2);
      const messages = streamSimple.mock.calls[1]![1].messages;
      const resultIndex = messages.findIndex((entry) => entry.role === 'toolResult');
      const steeredIndices = messages.flatMap((entry, index) =>
        entry.role === 'user' && JSON.stringify(entry.content).includes('steered') ? [index] : [],
      );
      expect(resultIndex).toBeGreaterThanOrEqual(0);
      expect(steeredIndices).toHaveLength(1);
      expect(steeredIndices[0]).toBeGreaterThan(resultIndex);
      expect((await runtime.readLifecycle()).operation?.id).toBe(target);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await first.settled;
    } finally {
      release();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('waits for signal-aware tool cleanup before starting the replacement provider', async () => {
    const { repository, models, streams } = fixtures();
    const session = repository;
    let started!: () => void;
    let cancelled!: () => void;
    let releaseCleanup!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const toolCancelled = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanedUp = false;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: session,
      models,
      model,
      tools: [
        {
          name: 'gated',
          label: 'Gated',
          description: 'Waits for cancellation',
          parameters: Type.Object({}),
          async execute(_id, _args, _update, _toolContext, _invocation, context) {
            started();
            await new Promise<void>((resolve) =>
              context.abortSignal!.addEventListener(
                'abort',
                () => {
                  cancelled();
                  resolve();
                },
                { once: true },
              ),
            );
            await cleanup;
            cleanedUp = true;
            return { content: [{ type: 'text', text: 'cleaned up' }], details: undefined };
          },
        },
      ],
    });
    try {
      const first = await runtime.submitPrompt('use tool');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({
        type: 'done',
        reason: 'toolUse',
        message: {
          ...message('tool'),
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'gated-1', name: 'gated', arguments: {} }],
        },
      });
      await toolStarted;
      const replacement = runtime.submitUserPrompt('answer instead');
      await toolCancelled;
      expect(cleanedUp).toBe(false);
      expect(streams).toHaveLength(1);
      releaseCleanup();
      const admitted = await replacement;
      await first.settled;
      await waitFor(() => streams.length === 2);
      expect(cleanedUp).toBe(true);
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await admitted.settled;
    } finally {
      releaseCleanup();
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  });

  it('promotes an idle automatic input without pausing its unpaused neighbors', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      await hold(runtime.harness, false, 'selected', 'neighbor');
      expect(await runtime.promoteQueued('selected')).toBe('promoted');
      await waitFor(() => streams.length === 1);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await waitFor(() => streams.length === 2);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: false });
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('neighbor answer') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: false, queue: [] });
      expect(streams).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });
  it('resumes the exact accepted user replacement without unpausing retained inputs', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const active = await runtime.submitPrompt('long');
      await waitFor(() => streams.length === 1);
      const retained = await runtime.enqueueAutomatic('later');
      const replacement = await runtime.submitUserPrompt('voice');
      await active.settled;
      await waitFor(() => streams.length === 2);
      const resumed = await runtime.admitResume();
      expect(resumed.resumed).toBe(true);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, queue: [{ id: retained.id }] });
      streams[1]!.push({ type: 'done', reason: 'stop', message: message('answer') });
      await replacement.settled;
      await resumed.settled;
      expect(streams).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['completed', 'replaced', 'aborting'] as const)(
    'keeps selected promotion pending when its native target is %s before admission',
    async (race) => {
      const { repository, models, streams } = fixtures();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let blocked = false;
      try {
        await runtime.submitPrompt('active');
        await waitFor(() => streams.length === 1);
        const selected = await runtime.enqueueAutomatic('selected-race');
        const operationId = (await runtime.readLifecycle()).operation!.id;
        const commit = runtime.harness.commit.bind(runtime.harness);
        vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, ctx) => {
          blocked = true;
          await gate;
          return commit(change, ctx);
        });
        const promoting = runtime.promoteQueued(selected.id, operationId);
        await waitFor(() => blocked);
        if (race === 'completed') {
          streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
          await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
        } else {
          await runtime.lane.abort(BACKGROUND_CONTEXT);
          if (race === 'replaced') {
            await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
            await runtime.lane.submit(
              { type: 'input', content: 'replacement', whenBusy: 'reject' },
              BACKGROUND_CONTEXT,
            );
            await waitFor(() => streams.length === 2);
          }
        }
        release();
        expect(await promoting).toBe('target_changed');
        expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: selected.id, disposition: 'pending' }]);
      } finally {
        release();
        await runtime.dispose();
      }
    },
  );

  it('keeps an idle selection pending when a native run starts before its admission commit', async () => {
    const { repository, models, streams } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    try {
      const selected = await runtime.enqueueAutomatic('idle-selection');
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, ctx) => {
        blocked = true;
        await gate;
        return commit(change, ctx);
      });
      const promoting = runtime.promoteQueued(selected.id);
      await waitFor(() => blocked);
      await runtime.lane.submit({ type: 'input', content: 'native-active', whenBusy: 'reject' }, BACKGROUND_CONTEXT);
      await waitFor(() => streams.length === 1);
      release();
      expect(await promoting).toBe('target_changed');
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: selected.id, disposition: 'pending' }]);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('dispatches a queued message after a promotion loses its target while the run settles', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    try {
      await runtime.submitPrompt('active');
      await waitFor(() => streams.length === 1);
      const selected = await runtime.enqueueAutomatic('stranded');
      const operationId = (await runtime.readLifecycle()).operation!.id;
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, ctx) => {
        blocked = true;
        await gate;
        return commit(change, ctx);
      });
      const promoting = runtime.promoteQueued(selected.id, operationId);
      await waitFor(() => blocked);
      // The run settles while admission is held, so its dispatch stops at the admission gate.
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
      await waitFor(async () => (await runtime.readLifecycle()).operation === null);
      release();
      expect(await promoting).toBe('target_changed');
      await waitFor(() => streams.length === 2);
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('stranded');
    } finally {
      release();
      await runtime.dispose();
    }
  });
  it.each(['one-at-a-time', 'all'] as const)(
    'preserves the idle native inbox final boundary in %s mode',
    async (mode) => {
      const { repository, models, streams, streamSimple } = fixtures();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
        steeringMode: mode,
        followUpMode: mode,
      });
      try {
        const selected = { id: 'selected-after-native' };
        await hold(runtime.harness, true, selected.id);
        await runtime.harness.commit(async (tx) => {
          const inbox = await tx.doc(InboxDoc, runtime.lane.id);
          for (const [content, delivery] of [
            ['native-steer-first', 'steer'],
            ['native-steer-second', 'steer'],
            ['native-follow-first', 'followUp'],
            ['native-follow-second', 'followUp'],
          ] as const) {
            const submission = await tx.createSubmission({
              conversationId: runtime.lane.id,
              type: 'input',
              status: 'queued',
            });
            inbox.items.push({ id: submission.id, mode: delivery, content });
          }
        }, BACKGROUND_CONTEXT);
        expect(await runtime.promoteQueued(selected.id)).toBe('promoted');
        await waitFor(() => streams.length === 1);
        const first = JSON.stringify(streamSimple.mock.calls[0]![1]);
        expect(first).toContain('native-steer-first');
        expect(first).toContain('native-follow-first');
        expect(first.indexOf('native-steer-first')).toBeLessThan(first.indexOf('native-follow-first'));
        if (mode === 'all') {
          expect(first).toContain('native-steer-second');
          expect(first).toContain('native-follow-second');
          expect(first).toContain('selected-after-native');
          expect((await runtime.readLifecycle()).queue).toEqual([]);
        } else {
          expect(first).not.toContain('native-steer-second');
          expect(first).not.toContain('selected-after-native');
          expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: selected.id, disposition: 'handoff' }]);
          streams[0]!.push({ type: 'done', reason: 'stop', message: message('first boundary') });
          await waitFor(() => streams.length === 2);
          const second = JSON.stringify(streamSimple.mock.calls[1]![1]);
          expect(second).toContain('native-steer-second');
          expect(second).toContain('native-follow-second');
          expect(second).not.toContain('selected-after-native');
          streams[1]!.push({ type: 'done', reason: 'stop', message: message('second boundary') });
          await waitFor(() => streams.length === 3);
          expect(JSON.stringify(streamSimple.mock.calls[2]![1])).toContain('selected-after-native');
        }
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('deduplicates accepted promotion before rechecking a replaced target after lost acknowledgement', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      await runtime.submitPrompt('active');
      await waitFor(() => streams.length === 1);
      const selected = await runtime.enqueueAutomatic('accepted-once');
      const operationId = (await runtime.readLifecycle()).operation!.id;
      const commit = runtime.harness.commit.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, ctx) => {
        await commit(change, ctx);
        streams[0]!.push({ type: 'done', reason: 'stop', message: message('boundary') });
        await waitFor(() => streams.length === 2);
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('selected done') });
        await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
        await runtime.lane.submit({ type: 'input', content: 'new target', whenBusy: 'reject' }, BACKGROUND_CONTEXT);
        await waitFor(() => streams.length === 3);
        throw new Error('acknowledgement lost after replacement');
      });
      expect(await runtime.promoteQueued(selected.id, operationId)).toBe('promoted');
      await runtime.recover();
      expect(streams).toHaveLength(3);
      expect(canonicalContextJson(streamSimple.mock.calls[2]![1]).split('accepted-once')).toHaveLength(2);
      const entries = (await runtime.readEntries()).entries;
      expect(
        entries.filter(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'user' &&
            JSON.stringify(entry.message.content).includes('accepted-once'),
        ),
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('places idle native writes before selected input and settles stale heads like a final boundary', async () => {
    const { repository, models, streams, streamSimple } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
    });
    try {
      const selected = { id: 'after-reset' };
      await hold(runtime.harness, true, selected.id);
      const staleId = await runtime.harness.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, runtime.lane.id);
        const old = await tx.appendEntry(runtime.lane.id, {
          kind: 'test.old',
          model: [{ role: 'user', content: 'old-range', timestamp: 1 }],
        });
        const reset = await tx.createSubmission({ conversationId: runtime.lane.id, type: 'write', status: 'queued' });
        const stale = await tx.createSubmission({ conversationId: runtime.lane.id, type: 'write', status: 'queued' });
        inbox.items.push({
          id: reset.id,
          mode: 'write',
          entry: { kind: 'test.reset', head: 'self', model: [{ role: 'user', content: 'reset-range', timestamp: 2 }] },
        });
        inbox.items.push({ id: stale.id, mode: 'write', entry: { kind: 'test.stale', head: old.id } });
        return stale.id;
      }, BACKGROUND_CONTEXT);
      expect(await runtime.promoteQueued(selected.id)).toBe('promoted');
      await waitFor(() => streams.length === 1);
      const first = JSON.stringify(streamSimple.mock.calls[0]![1]);
      expect(first).not.toContain('old-range');
      expect(first).toContain('reset-range');
      expect(first.indexOf('reset-range')).toBeLessThan(first.indexOf('after-reset'));
      expect(
        await (await runtime.harness.submission(staleId, BACKGROUND_CONTEXT))!.status(BACKGROUND_CONTEXT),
      ).toMatchObject({ status: 'unanswered', reason: 'stale' });
      expect((await runtime.harness.snapshot(InboxDoc, runtime.lane.id, BACKGROUND_CONTEXT))!.items).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
  it.each([false, true])(
    'checks native compaction foreground ownership atomically (background: %s)',
    async (background) => {
      const { repository, models } = fixtures();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: repository,
        models,
        model,
      });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let blocked = false;
      try {
        const selected = await runtime.enqueueAutomatic('after-compaction');
        const commit = runtime.harness.commit.bind(runtime.harness);
        vi.spyOn(runtime.harness, 'commit').mockImplementationOnce(async (change, ctx) => {
          blocked = true;
          await gate;
          return commit(change, ctx);
        });
        const promoting = runtime.promoteQueued(selected.id);
        await waitFor(() => blocked);
        await commit(
          (tx) =>
            tx.createTask(
              CompactionTask,
              { reason: 'manual' },
              {
                ownership: { kind: 'conversation' },
                conversationId: runtime.lane.id,
                background,
              },
            ),
          BACKGROUND_CONTEXT,
        );
        release();
        expect(await promoting).toBe(background ? 'promoted' : 'target_changed');
        if (!background) {
          expect((await runtime.readLifecycle()).queue).toMatchObject([{ id: selected.id, disposition: 'pending' }]);
          expect((await runtime.harness.snapshot(LiveDoc, runtime.lane.id, BACKGROUND_CONTEXT))?.run).toBeUndefined();
        } else {
          expect((await runtime.harness.snapshot(LiveDoc, runtime.lane.id, BACKGROUND_CONTEXT))?.run).toBeDefined();
        }
      } finally {
        release();
        await runtime.dispose();
      }
    },
  );

  it.each(['submitPrompt', 'submitUserPrompt'] as const)(
    'surfaces matching LiveDoc.runFailure detail on reopened no_model settlement via %s',
    async (entryPoint) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-no-model-'));
      const { models } = fixtures();
      const platform = createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      });
      const sessionId = `reopen_no_model_${entryPoint}`;
      const missingStreamSimple = vi.fn<Models['streamSimple']>();
      const missingModels = {
        getModels: () => [],
        getModel: () => undefined,
        getAvailable: async () => [],
        streamSimple: missingStreamSimple,
        getAuth: vi.fn(),
      } as unknown as Models;

      let reopened: Awaited<ReturnType<typeof createDirectHarnessRuntime>> | undefined;
      try {
        const initial = await createDirectHarnessRuntime({ cwd: root, platform, sessionId, models, model });
        await initial.dispose();

        reopened = await createDirectHarnessRuntime({
          cwd: root,
          platform,
          sessionId,
          models: missingModels,
          resume: true,
        });
        const errors: Array<{ type: string; code?: string; error: string }> = [];
        reopened.onPresentationFrame((event) => {
          if (event.type === 'error') errors.push(event as { type: string; code?: string; error: string });
        });
        expect((await reopened.harness.snapshot(AgentDoc, reopened.lane.id, BACKGROUND_CONTEXT))?.model).toEqual({
          provider: model.provider,
          modelId: model.id,
        });
        const expected = `Agent submission failed: no_model: Model ${model.provider}/${model.id} is not available`;
        const admitted =
          entryPoint === 'submitPrompt'
            ? await reopened.submitPrompt('after restart')
            : await reopened.submitUserPrompt('after restart');
        await expect(admitted.settled).rejects.toThrow(expected);
        await waitFor(() => errors.length > 0);
        expect(missingStreamSimple).not.toHaveBeenCalled();
        expect(errors).toContainEqual(
          entryPoint === 'submitUserPrompt'
            ? {
                type: 'error',
                code: 'user_prompt',
                submissionId: Number(admitted.receipt?.submissionId),
                error: `Error: ${expected}`,
              }
            : { type: 'error', submissionId: Number(admitted.receipt?.submissionId), error: `Error: ${expected}` },
        );
      } finally {
        await reopened?.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['missing', 'mismatched'] as const)(
    'falls back to generic no_model error when LiveDoc.runFailure is %s',
    async (mode) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-no-model-fallback-'));
      const { models } = fixtures();
      const platform = createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      });
      const sessionId = `reopen_no_model_fallback_${mode}`;
      const missingStreamSimple = vi.fn<Models['streamSimple']>();
      const missingModels = {
        getModels: () => [],
        getModel: () => undefined,
        getAvailable: async () => [],
        streamSimple: missingStreamSimple,
        getAuth: vi.fn(),
      } as unknown as Models;

      let reopened: Awaited<ReturnType<typeof createDirectHarnessRuntime>> | undefined;
      try {
        const initial = await createDirectHarnessRuntime({ cwd: root, platform, sessionId, models, model });
        await initial.dispose();

        reopened = await createDirectHarnessRuntime({
          cwd: root,
          platform,
          sessionId,
          models: missingModels,
          resume: true,
        });
        const errors: Array<{ type: string; code?: string; error: string }> = [];
        reopened.onPresentationFrame((event) => {
          if (event.type === 'error') errors.push(event as { type: string; code?: string; error: string });
        });
        const origSnapshot = reopened.harness.snapshot.bind(reopened.harness);
        vi.spyOn(reopened.harness, 'snapshot').mockImplementation((async (...args: Parameters<typeof origSnapshot>) => {
          const result = await origSnapshot(...args);
          if (!Object.is(args[0], LiveDoc) || !result) return result;
          return {
            ...result,
            runFailure:
              mode === 'missing'
                ? undefined
                : {
                    taskId: 'other-task' as never,
                    inputs: ['other-submission' as never],
                    reason: 'no_model' as const,
                    detail: 'Model other-provider/other-model is not available',
                  },
          };
        }) as typeof origSnapshot);
        const admitted = await reopened.submitPrompt('after restart');
        await expect(admitted.settled).rejects.toThrow(/^Agent submission failed: no_model$/);
        await waitFor(() => errors.length > 0);
        expect(missingStreamSimple).not.toHaveBeenCalled();
        expect(errors).toContainEqual({
          type: 'error',
          submissionId: Number(admitted.receipt?.submissionId),
          error: 'Error: Agent submission failed: no_model',
        });
        expect(JSON.stringify(errors)).not.toContain('other-provider/other-model');
      } finally {
        await reopened?.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
