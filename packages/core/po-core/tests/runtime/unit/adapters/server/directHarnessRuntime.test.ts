import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

import {
  CompactionTask,
  defineDoc,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
  UsageDoc,
  type EntryId,
  type ConversationView,
  type ConversationId,
  type Harness,
  type SubmissionDraft,
} from '@agimon-ai/po-agent';
import type { AgentCommitBatch, AgentEvent as ConversationEvent } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import type { Op } from '@agimon-ai/po-contract/delta';
import { createHistoryOwnership, historyOwnershipLockPath } from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createPoProtocolClient, createPoProtocolServer, memoryLinkPair } from '@agimon-ai/po-transport';
import {
  createAssistantMessageEventStream,
  type Api,
  type Model,
  type Models,
  type AssistantMessage,
  type Message,
} from '@earendil-works/pi-ai';
import { streamSimple as codexStreamSimple } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { PoHeadlessToolBusyError } from '../../../../../src/dataTypes/headlessErrors';
import { PoSessionSwitchContract } from '../../../../../src/exports/sessionProtocol';
import type { PoHeadlessToolContinuation } from '../../../../../src/schemas/headless';
import type { PoPlatform } from '../../../../../src/schemas/platform';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '../../../../../src/schemas/profileIdentity';
import { serveAgentSessions } from '../../../../../src/server/agentSessionServe';
import { createDirectHarnessRuntime, promptForAssistantText } from '../../../../../src/server/directHarnessRuntime';
import { anchoredContext } from '../../../../../src/server/directHarnessRuntimeInstall';
import * as runtimeTools from '../../../../../src/server/directHarnessRuntimeTools';
import { MAX_DELIVERY_RETENTION_MS } from '../../../../../src/services/durableQueue';
import { HeldQueueDoc, PromptReceiptsDoc } from '../../../../../src/services/durableQueue/docs';
import { deliveryActorKey } from '../../../../../src/services/durableQueue/receiptIdentity';
import { SubagentsDoc } from '../../../../../src/services/durableSubagents';
import { cacheBeforeTail } from '../../../../../src/services/modelDispatch';
import { createSessionSwitch } from '../../../../../src/services/sessionSwitch';
import { durableEntriesNewestFirst } from '../../../../../src/services/transcriptPages';
import { systemPromptSectionKeys, toolAdapter } from '../../../../../src/systems/main/adapters/headlessSessionHost';
import type { DirectHarnessRuntime, HarnessEvent } from '../../../../../src/types/server/directHarnessRuntime';
import type { DirectHarnessRuntimeOptions } from '../../../../../src/types/server/directHarnessRuntime';

// Passthrough that remembers each runtime's event listener, so a test can replay deltas Po's tools never produce, and
// records every delivered batch for the golden event-sequence test.
type EventListener = (events: ConversationEvent[], context: Context) => Promise<void>;
const eventListeners = vi.hoisted((): EventListener[] => []);
const holdCompaction = vi.hoisted(() => vi.fn<() => Promise<void>>());
const eventBatches = vi.hoisted((): ConversationEvent[][] => []);
vi.mock('@agimon-ai/po-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-agent')>();
  return {
    ...actual,
    openConversationTransport: async (...args: Parameters<typeof actual.openConversationTransport>) => {
      const transport = await actual.openConversationTransport(...args);
      return {
        ...transport,
        subscribeControl: (listener: (batch: AgentCommitBatch) => Promise<void>, ...rest: never[]) => {
          eventListeners.push((events, context) =>
            listener({ publicationSeq: 0, conversationSeq: 0, conversationId: args[1], context, events }),
          );
          return transport.subscribeControl(
            async (batch) => {
              eventBatches.push([...batch.events]);
              if (batch.events.some((event) => event.type === 'compaction_end')) await holdCompaction();
              return listener(batch);
            },
            ...(rest as [never, never]),
          );
        },
      };
    },
  };
});

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test',
  provider: 'fixture',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 256,
};
const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function response(content: AssistantMessage['content'], stopReason: 'stop' | 'toolUse' = 'stop') {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    usage,
    stopReason,
  };
  stream.push({ type: 'start', partial: message });
  stream.push({ type: 'done', reason: stopReason, message });
  stream.end();
  return stream;
}
async function setup(
  options: Partial<DirectHarnessRuntimeOptions> = {},
  answers: ReturnType<typeof response>[] = [response([{ type: 'text', text: 'answer' }])],
) {
  const streamSimple = vi.fn<Models['streamSimple']>(() => {
    const answer = answers.shift();
    if (!answer) throw new Error('Unexpected model request');
    return answer;
  });
  const models = {
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    streamSimple,
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
  const storage = new MemoryStorage();
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: storage,
    models,
    model,
    compaction: { enabled: false },
    ...options,
  });
  return { runtime, streamSimple, storage, models };
}
// Independent full-history oracle for main-lane fixtures without child conversations.
async function statsFromHistory(runtime: DirectHarnessRuntime, models: Models) {
  const { entries } = await runtime.readEntries();
  const messages = entries.flatMap((entry) => (entry.type === 'message' ? [entry.message] : []));
  const latest = entries
    .slice(entries.findLastIndex((entry) => entry.type === 'compaction') + 1)
    .flatMap((entry) => (entry.type === 'message' ? [entry.message] : []))
    .findLast((message) => message.role === 'assistant');
  const measured = latest?.role === 'assistant' ? latest.usage : undefined;
  const occupied = measured === undefined ? null : measured.input + measured.cacheRead + measured.cacheWrite;
  const agent = await runtime.lane.agent(BACKGROUND_CONTEXT);
  const selected = agent.model ? models.getModel(agent.model.provider, agent.model.modelId) : undefined;
  const ledger = await runtime.harness.usage(BACKGROUND_CONTEXT);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  for (const row of [...Object.values(ledger.models), ...Object.values(ledger.tools)]) {
    tokens.input += row.input;
    tokens.output += row.output;
    tokens.cacheRead += row.cacheRead;
    tokens.cacheWrite += row.cacheWrite;
    tokens.total += row.totalTokens;
    cost += row.cost.total;
  }
  return {
    sessionId: runtime.sessionId,
    ...(selected?.contextWindow === undefined
      ? {}
      : {
          contextUsage: {
            tokens: occupied,
            contextWindow: selected.contextWindow,
            percent: occupied === null ? null : Math.round((occupied / selected.contextWindow) * 100),
          },
        }),
    messageCount: messages.length,
    totalMessages: messages.length,
    userMessages: messages.filter((message) => message.role === 'user').length,
    assistantMessages: messages.filter((message) => message.role === 'assistant').length,
    toolCalls: messages.flatMap((message) =>
      message.role === 'assistant' ? message.content.filter((part) => part.type === 'toolCall') : [],
    ).length,
    toolResults: messages.filter((message) => message.role === 'toolResult').length,
    tokens,
    cost,
    totalCost: cost,
    costBreakdown: { own: cost, agents: 0, total: cost },
    usage: {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      totalTokens: tokens.total,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    },
  };
}
describe('durable direct runtime', () => {
  it.each(['off', 'pending-off'] as const)(
    'fences direct assistant admission and navigation when %s',
    async (state) => {
      const { runtime, streamSimple, models } = await setup({ assistantParticipation: async () => state });
      const reason = state === 'off' ? 'assistant_off' : 'assistant_turning_off';
      try {
        await expect(runtime.submitPrompt('prompt')).rejects.toThrow(reason);
        await expect(runtime.submitUserPrompt('user')).rejects.toThrow(reason);
        await expect(runtime.followUp('follow')).rejects.toThrow(reason);
        await expect(runtime.submitInternalMessage('trigger')).rejects.toThrow(reason);
        await expect(runtime.submitInternalMessage('trigger', 'nextTurn')).rejects.toThrow(reason);
        await expect(runtime.compact()).rejects.toThrow(reason);
        await expect(runtime.admitCompact()).rejects.toThrow(reason);
        await expect(runtime.navigateTree(null, { summarize: true })).rejects.toThrow(reason);
        const rewind = runtime.navigateTree(null, { summarize: false });
        if (state === 'off') await rewind;
        else await expect(rewind).rejects.toThrow(reason);
        expect(streamSimple).not.toHaveBeenCalled();
        expect(models.complete).not.toHaveBeenCalled();
        expect((await runtime.readState()).pendingMessageCount).toBe(0);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it('binds operator receipts to actual placement without aborting a running tool', async () => {
    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let toolAborted: boolean | undefined;
    const execute = vi.fn(
      async (
        _id: string,
        _params: unknown,
        _update: unknown,
        _tool: unknown,
        _invocation: unknown,
        ctx: typeof BACKGROUND_CONTEXT,
      ) => {
        await work;
        toolAborted = ctx.abortSignal?.aborted;
        return { content: [{ type: 'text' as const, text: 'done' }] };
      },
    );
    const { runtime, streamSimple } = await setup(
      {
        assistantParticipation: async () => 'on',
        resolveHumanIdentity: async (actor) =>
          actor.kind === 'member'
            ? { name: actor.subject, profileId: actor.subject === 'first' ? 'u-111111111111' : 'u-222222222222' }
            : undefined,
        tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }],
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'ok' }]),
      ],
    );
    const author = { kind: 'member', issuer: 'test', subject: 'first' } as const;
    const stages: string[] = [];
    const onPlacement = vi.fn(() => {
      stages.push('placed');
    });
    const options = {
      requestId: 'speech',
      requestedDelivery: 'steer' as const,
      isAuthorized: () => true,
      onAdmission: () => {
        stages.push('admitted');
      },
      onPlacement,
      onSettlement: ({ status }: { status: string }) => {
        stages.push(status);
      },
      context: {
        role: 'custom' as const,
        customType: 'voice-context',
        display: false,
        content: 'private hint',
        timestamp: 1,
      },
    };
    try {
      const first = await runtime.submitPrompt('first', undefined, undefined, undefined, author);
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      const target = (await runtime.readLifecycle()).operation!.id;
      await expect(runtime.submitUserPrompt('cancel', undefined, 'reject')).rejects.toThrow('Unverified operator');
      await expect(
        runtime.submitUserPrompt('cancel', undefined, 'reject', { ...author, subject: 'other' }, target),
      ).rejects.toThrow('not owned');
      const steer = await runtime.submitPrompt(
        'steer',
        undefined,
        'steer',
        undefined,
        author,
        undefined,
        undefined,
        options,
      );
      expect(steer.receipt).toMatchObject({ admissionKind: 'harness_submission', reason: 'waiting_for_tool' });
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect(stages).toEqual(['admitted']);
      const removed = vi.fn();
      const held = await runtime.followUp('later', undefined, author, undefined, {
        requestId: 'queued',
        requestedDelivery: 'followUp',
        isAuthorized: () => true,
        onSettlement: removed,
      });
      expect(held.admissionKind).toBe('held_queue');
      await runtime.removeQueued(held.heldEntryId!);
      expect(removed).toHaveBeenCalledExactlyOnceWith({ ...held, status: 'removed' });
      finish();
      await Promise.all([first.settled, steer.settled]);
      expect(toolAborted).toBe(false);
      expect(stages).toEqual(['admitted', 'placed', 'done']);
      expect(onPlacement).toHaveBeenCalledWith(
        expect.objectContaining({ consumingRunId: target, effectivePlacement: 'postTools' }),
      );
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('private hint');
    } finally {
      finish();
      await runtime.dispose();
    }
  });
  it.each([true, false])('keeps held voice context bound to a live activation (authorized: %s)', async (authorized) => {
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup(
      {
        assistantParticipation: async () => 'on',
        resolveHumanIdentity: async () => ({ name: 'Verified', profileId: 'u-111111111111' }),
      },
      [active, response([{ type: 'text', text: 'done' }])],
    );
    const author = { kind: 'host' } as const;
    let current = true;
    const onPlacement = vi.fn();
    const onSettlement = vi.fn();
    try {
      const first = await runtime.submitPrompt('first', undefined, undefined, undefined, author);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const firstRun = (await runtime.readLifecycle()).operation!.id;
      const held = await runtime.followUp('later', undefined, author, undefined, {
        requestId: 'voice',
        requestedDelivery: 'followUp',
        isAuthorized: () => current,
        onPlacement,
        onSettlement,
        context: { role: 'custom', customType: 'voice-context', content: 'second only', display: false, timestamp: 1 },
      });
      expect(held.admissionKind).toBe('held_queue');
      expect(JSON.stringify(await runtime.readLifecycle())).not.toContain('second only');
      current = authorized;
      active.push({
        type: 'done',
        reason: 'stop',
        message: await response([{ type: 'text', text: 'first' }]).result(),
      });
      active.end();
      await first.settled;
      await vi.waitFor(() => expect(onSettlement).toHaveBeenCalledOnce());
      if (authorized) {
        expect(onPlacement).toHaveBeenCalledWith(expect.objectContaining({ ...held, effectivePlacement: 'newRun' }));
        expect(onPlacement.mock.calls[0]![0].consumingRunId).not.toBe(firstRun);
        expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('second only');
      } else {
        expect(onPlacement).not.toHaveBeenCalled();
        expect(streamSimple).toHaveBeenCalledOnce();
      }
    } finally {
      active.end();
      await runtime.dispose();
    }
  });
  it('places an authorized interruption on its own run without releasing retained input', async () => {
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup(
      {
        assistantParticipation: async () => 'on',
        resolveHumanIdentity: async (actor) => ({
          name: 'Verified',
          profileId: actor.kind === 'host' ? 'u-111111111111' : 'u-222222222222',
        }),
      },
      [active, response([{ type: 'text', text: 'done' }])],
    );
    const author = { kind: 'host' } as const;
    const onPlacement = vi.fn();
    const onSettlement = vi.fn();
    try {
      const first = await runtime.submitPrompt('first', undefined, undefined, undefined, author);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const firstRun = (await runtime.readLifecycle()).operation!.id;
      const held = await runtime.followUp('retained', undefined, author);
      const idle = vi.spyOn(runtime.lane, 'waitForIdle');
      const other = { kind: 'member', issuer: 'test', subject: 'other' } as const;
      const interrupt = runtime.submitUserPrompt('replace', undefined, 'reject', other, firstRun, undefined, {
        requestId: 'interrupt',
        requestedDelivery: 'interrupt',
        isAuthorized: () => true,
        onPlacement,
        onSettlement,
      });
      await vi.waitFor(() => expect(idle).toHaveBeenCalled());
      active.push({ type: 'done', reason: 'stop', message: await response([]).result() });
      active.end();
      const result = await interrupt;
      await Promise.all([first.settled, result.settled]);
      expect(result.receipt).toMatchObject({ admissionKind: 'harness_submission', requestedDelivery: 'interrupt' });
      expect(onPlacement).toHaveBeenCalledWith(
        expect.objectContaining({ ...result.receipt, effectivePlacement: 'newRun' }),
      );
      expect(onPlacement.mock.calls[0]![0].consumingRunId).not.toBe(firstRun);
      expect(onSettlement).toHaveBeenCalledExactlyOnceWith({ ...result.receipt, status: 'done' });
      expect(await runtime.readLifecycle()).toMatchObject({
        paused: true,
        queue: [{ id: held.heldEntryId, text: 'retained' }],
      });
    } finally {
      active.end();
      await runtime.dispose();
    }
  });
  it('fences ordinary sends after commit and drops authority on settlement', async () => {
    let permitted = true;
    const executionPermitted = vi.fn(() => permitted);
    const actorKey = deliveryActorKey({ kind: 'host_owner', hostId: 'verified' })!;
    const factory = vi.spyOn(runtimeTools, 'createOperationAuthority');
    const { runtime, streamSimple } = await setup();
    const grants = factory.mock.calls[0]![0].executionGrants;
    factory.mockRestore();
    const send = vi.fn();
    streamSimple.mockImplementationOnce((requested, _request, options) => {
      const stream = createAssistantMessageEventStream();
      const { poBeforeSend } = options as { poBeforeSend: () => Promise<() => void> };
      void (async () => {
        try {
          const verify = await poBeforeSend();
          permitted = false;
          verify();
          send();
          stream.end();
        } catch (error) {
          stream.end({
            role: 'assistant',
            content: [],
            provider: requested.provider,
            api: requested.api,
            model: requested.id,
            usage,
            timestamp: Date.now(),
            stopReason: 'error',
            errorMessage: String(error),
          });
        }
      })();
      return stream;
    });
    try {
      const first = await runtime.submitPrompt(
        'once',
        undefined,
        'steer',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          actorKey,
          clientRequestId: 'once',
          executionPermitted,
        },
      );
      await expect(first.settled).rejects.toThrow('model_error');
      expect(grants.size).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(executionPermitted.mock.results.at(-1)?.value).toBe(false);
      expect(await runtime.lookupPromptReceipt!('once', actorKey)).toEqual(first.ordinaryReceipt);
      executionPermitted.mockClear();
      const next = await runtime.submitPrompt(
        'independent',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          actorKey,
          clientRequestId: 'next',
          executionPermitted: () => true,
        },
      );
      await next.settled;
      expect(grants.size).toBe(0);
      expect(executionPermitted).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('binds ordinary receipts to inbox admission and rolls back duplicate inputs without retrying', async () => {
    const { runtime, streamSimple } = await setup();
    const actorKey = deliveryActorKey({ kind: 'host_owner', hostId: 'verified' })!;
    const clientRequestId = 'ordinary';
    const submit = () =>
      runtime.submitPrompt('once', undefined, 'steer', undefined, undefined, undefined, undefined, undefined, {
        actorKey,
        clientRequestId,
      });
    try {
      const first = await submit();
      await first.settled;
      expect(first.ordinaryReceipt).toEqual({
        status: 'admitted',
        intent: 'ordinary_prompt',
        clientRequestId,
        receiptId: first.receipt?.submissionId,
      });
      await expect(submit()).rejects.toThrow('already admitted');
      const before = await runtime.harness.snapshot(PromptReceiptsDoc, BACKGROUND_CONTEXT);
      expect(await runtime.lookupPromptReceipt!(clientRequestId, actorKey)).toEqual(first.ordinaryReceipt);
      expect(
        await runtime.lookupPromptReceipt!(clientRequestId, deliveryActorKey({ kind: 'host_owner', hostId: 'other' })!),
      ).toBeUndefined();
      await expect(runtime.lookupPromptReceipt!(clientRequestId, 'local-owner')).rejects.toThrow();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MAX_DELIVERY_RETENTION_MS);
      try {
        expect(await runtime.lookupPromptReceipt!(clientRequestId, actorKey)).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
      expect(await runtime.harness.snapshot(PromptReceiptsDoc, BACKGROUND_CONTEXT)).toEqual(before);
      expect(streamSimple).toHaveBeenCalledOnce();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
  it('parks native inbox receipts and holds cross-author prompts until individually reauthorized', async () => {
    let state: 'on' | 'pending-off' = 'on';
    const blocked = new Set<string>();
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup(
      {
        assistantParticipation: async () => state,
        resolveHumanIdentity: async (actor) =>
          actor.kind === 'member'
            ? { name: actor.subject, profileId: actor.subject === 'first' ? 'u-111111111111' : 'u-222222222222' }
            : undefined,
        canDispatchAssistantInput: async (id) => !blocked.has(id),
      },
      [active, response([{ type: 'text', text: 'second' }]), response([{ type: 'text', text: 'third' }])],
    );
    try {
      const author = { kind: 'member', issuer: 'test', subject: 'first' } as const;
      const other = { ...author, subject: 'other' };
      const first = await runtime.submitPrompt('first', undefined, undefined, undefined, author);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const actorKey = deliveryActorKey({ ...other, orgIncarnation: 1 })!;
      const submitHeld = () =>
        runtime.submitPrompt('other', undefined, 'followUp', undefined, other, undefined, undefined, undefined, {
          actorKey,
          clientRequestId: 'held',
        });
      const queued = await submitHeld();
      expect(queued.ordinaryReceipt?.receiptId).toBe((await runtime.readLifecycle()).queue[0]?.id);
      expect(await runtime.lookupPromptReceipt!('held', actorKey)).toEqual(queued.ordinaryReceipt);
      expect(
        await runtime.lookupPromptReceipt!('held', deliveryActorKey({ ...other, orgIncarnation: 2 })!),
      ).toBeUndefined();
      await expect(submitHeld()).rejects.toThrow('already admitted');
      expect((await runtime.readLifecycle()).queue.map((item) => item.text)).toEqual(['other']);
      const internal = await runtime.submitInternalMessage('native', 'followUp');
      state = 'pending-off';
      const parked = await runtime.parkAssistantInputs!();
      expect(parked).toHaveLength(2);
      parked.forEach((id) => blocked.add(id));
      active.push({
        type: 'done',
        reason: 'stop',
        message: await response([{ type: 'text', text: 'first' }]).result(),
      });
      active.end();
      await first.settled;
      state = 'on';
      await runtime.resume();
      expect(streamSimple).toHaveBeenCalledOnce();
      expect((await runtime.readState()).pendingMessageCount).toBe(2);
      blocked.delete(parked[1]!);
      await runtime.resume();
      await queued.settled;
      expect(streamSimple).toHaveBeenCalledTimes(2);
      blocked.clear();
      await runtime.resume();
      await internal.settled;
      expect(streamSimple).toHaveBeenCalledTimes(3);
    } finally {
      active.end();
      await runtime.dispose();
    }
  });
  it('checks participation again after workflow authorization and navigation request hooks', async () => {
    let state: 'on' | 'pending-off' = 'on';
    const turnOff = async () => {
      state = 'pending-off';
    };
    const { runtime, streamSimple, models } = await setup({
      assistantParticipation: async () => state,
      beforeModelRequest: turnOff,
    });
    try {
      const actor = { kind: 'member', issuer: 'test', subject: 'member' } as const;
      await expect(runtime.submitWorkflowPrompt('run', actor, 'race', turnOff)).rejects.toThrow(
        'assistant_turning_off',
      );
      state = 'on';
      await expect(runtime.navigateTree(null, { summarize: true })).rejects.toThrow('assistant_turning_off');
      expect(streamSimple).not.toHaveBeenCalled();
      expect(models.complete).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('shares admission recovery and defers expired Stop release and drive until activation', async () => {
    const assistantParticipation = vi.fn(async () => 'on' as const);
    const { runtime, streamSimple } = await setup({ assistantParticipation });
    const resume = vi.spyOn(runtime.harness, 'resume');
    const record = () =>
      runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        return JSON.parse(doc.json);
      }, BACKGROUND_CONTEXT);
    try {
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        doc.json = JSON.stringify({
          revision: 1,
          held: [],
          paused: true,
          stopped: true,
          resumeOnStart: true,
          replacementId: 'old',
        });
      }, BACKGROUND_CONTEXT);
      assistantParticipation.mockClear();
      await Promise.all([runtime.recoverAdmission!(), runtime.recoverAdmission!()]);
      expect(assistantParticipation).toHaveBeenCalledOnce();
      expect(await record()).toMatchObject({ paused: true, stopped: true });
      expect(await record()).not.toHaveProperty('replacementId');
      expect(resume).not.toHaveBeenCalled();
      expect(streamSimple).not.toHaveBeenCalled();
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        doc.json = JSON.stringify({ ...JSON.parse(doc.json), replacementId: 'new' });
      }, BACKGROUND_CONTEXT);
      await runtime.recoverAdmission!();
      await runtime.recover();
      expect(await record()).toMatchObject({ paused: false, replacementId: 'new' });
      await (
        await runtime.admitResume()
      ).settled;
      expect(resume).toHaveBeenCalledOnce();
      expect(await record()).toHaveProperty('replacementId', 'new');
      await runtime.recover();
      expect(await record()).not.toHaveProperty('replacementId');
    } finally {
      await runtime.dispose();
    }
  });

  it('holds recovered automatic queue items across a restart and reactivation', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    let state: 'on' | 'off' = 'on';
    const held = new Set<string>();
    const options: Partial<DirectHarnessRuntimeOptions> = {
      durableStorage: storage,
      assistantParticipation: async () => state,
      canDispatchAssistantInput: async (id) => !held.has(id),
      onAssistantInputsHeld: async (ids) => {
        for (const id of ids) held.add(id);
      },
    };
    let current = await setup(options);
    try {
      const gate = current.runtime.reserveSettingsSwitch!('pause');
      const { id } = await current.runtime.enqueueAutomatic('held');
      state = 'off';
      gate.release(true);
      await current.runtime.dispose();
      current = await setup(options);
      await current.runtime.recover();
      expect(held.has(id)).toBe(true);
      state = 'on';
      await current.runtime.resume();
      expect((await current.runtime.readLifecycle()).queue.map((item) => item.id)).toEqual([id]);
      expect(current.streamSimple).not.toHaveBeenCalled();
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  // Golden ConversationEvent sequence for one tool turn; the po-agent cutover must deliver the same batches.
  it('delivers the golden conversation event sequence for a tool turn', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
    const { runtime } = await setup(
      { tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }] },
      [
        response([{ type: 'toolCall', id: 'golden-call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'answer' }]),
      ],
    );
    eventBatches.length = 0;
    try {
      await runtime.prompt('golden');
      await runtime.readState();
      const shape = eventBatches
        .map((batch) =>
          batch
            .map((event) =>
              event.type === 'entry_appended' || event.type === 'message_end'
                ? `${event.type}:${event.entry.kind}`
                : event.type,
            )
            .join(','),
        )
        .filter((batch) => batch.length > 0);
      expect(shape).toMatchInlineSnapshot(`
        [
          "message_start,message_end:pi.user,run_start,turn_start",
          "message_start,message_end:pi.system",
          "message_start,message_end:pi.assistant",
          "tool_execution_start",
          "tool_execution_end,message_start,message_end:pi.tool-result",
          "turn_end,turn_start",
          "message_start,message_end:pi.assistant,turn_end,run_end",
          "entry_appended:po.agent-settled",
        ]
      `);
    } finally {
      await runtime.dispose();
    }
  });
  it('reports a lone presentation listener failure without failing the state change', async () => {
    const { runtime } = await setup();
    const failure = new Error('fixture listener failed');
    const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const unsubscribe = runtime.onPresentationFrame(() => {
      throw failure;
    });
    try {
      await runtime.setAgentLock(true);
      expect(runtime.agentLocked()).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.any(String), 'Direct harness presentation listener failed.', failure);
    } finally {
      unsubscribe();
      warn.mockRestore();
      await runtime.dispose();
    }
  });
  it('admits each generation by its placed actor, not by inherited or visible authors', async () => {
    const ada = { kind: 'member', issuer: 'https://po.test', subject: 'ada' } as const;
    const bob = { ...ada, subject: 'bob' };
    const content = 'Pinned persona only on the request';
    const operationModelPrompt = vi.fn<NonNullable<DirectHarnessRuntimeOptions['operationModelPrompt']>>(
      async (actors) => {
        if (actors.some((actor) => actor.kind !== 'member' || actor.subject !== ada.subject))
          throw new Error('Revoked');
        return { version: 1, content };
      },
    );
    const { runtime, models, streamSimple } = await setup({
      operationModelPrompt,
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Same display identity' }),
    });
    try {
      await (
        await runtime.submitPrompt('Allowed', undefined, undefined, undefined, ada)
      ).settled;
      expect(operationModelPrompt.mock.calls[0]?.[0]).toEqual([ada]);
      expect(streamSimple.mock.calls[0]?.[1].messages.at(-1)).toMatchObject({ role: 'system', content });
      expect(JSON.stringify(await runtime.getContextMessages())).not.toContain(content);
      const { entries } = await runtime.readEntries();
      expect(JSON.stringify(entries)).not.toContain(ada.issuer);
      const scanned = await runtime.scanEntries({}, 10, undefined, BACKGROUND_CONTEXT);
      expect(JSON.stringify(scanned.items)).not.toContain(ada.issuer);
      const forkAt = entries.find((entry) => entry.type === 'message' && entry.humanAuthor)?.id;
      expect(forkAt).toBeDefined();
      await runtime.navigateTree(forkAt!);
      await expect(
        (await runtime.submitPrompt('Revoked on fork', undefined, undefined, undefined, bob)).settled,
      ).rejects.toThrow('Model dispatch unavailable');
      expect(operationModelPrompt.mock.calls.at(-1)?.[0]).toEqual([bob]);
      await expect(runtime.prompt('No verified actor')).rejects.toThrow('Model dispatch unavailable');
      expect(operationModelPrompt).toHaveBeenCalledTimes(2);
      expect(streamSimple).toHaveBeenCalledOnce();
      streamSimple.mockReturnValueOnce(response([]));
      await (
        await runtime.submitPrompt('Authorized new fork input', undefined, undefined, undefined, ada)
      ).settled;
      expect(() => runtime.completeModel!(model, { messages: [] })).toThrow('Verified operation actor unavailable');
      expect(models.complete).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('authorizes a placed workflow prompt without claiming human authorship or dispatching a slash command', async () => {
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'enabler' } as const;
    const operationModelPrompt = vi.fn(async () => ({ version: 1, content: 'Pinned workflow persona' }));
    const dispatchCommand = vi.fn(async () => true);
    const resolveHumanIdentity = vi.fn(async () => ({ profileId: 'u-111111111111', name: 'Enabler' }));
    const { runtime, streamSimple } = await setup({ operationModelPrompt, dispatchCommand, resolveHumanIdentity });
    try {
      await (
        await runtime.submitWorkflowPrompt('/workflow input', actor)
      ).settled;
      expect(operationModelPrompt).toHaveBeenCalledWith([actor], expect.anything());
      expect(streamSimple.mock.calls[0]?.[1].messages).toContainEqual(
        expect.objectContaining({ role: 'user', content: '/workflow input' }),
      );
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(resolveHumanIdentity).not.toHaveBeenCalled();
      const { items } = await runtime.scanEntries({}, 30, undefined, BACKGROUND_CONTEXT);
      expect(JSON.stringify(items)).not.toMatch(/operationActor|humanAuthor/);
    } finally {
      await runtime.dispose();
    }
  });
  it('binds a detached persona only to its exact workflow input, not other inputs by the same member', async () => {
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'enabler' } as const;
    const pin = vi.fn(async () => ({ version: 1, content: 'Current pin' }));
    const detached = vi.fn(async () => ({ version: 7, content: 'Exact named persona' }));
    const { runtime, streamSimple, storage } = await setup(
      {
        operationModelPrompt: pin,
        resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Enabler' }),
      },
      [response([]), response([]), response([])],
    );
    try {
      await (
        await runtime.submitPrompt('ordinary', undefined, undefined, undefined, actor)
      ).settled;
      await (
        await runtime.submitWorkflowPrompt('named', actor, 'named-request', undefined, detached)
      ).settled;
      await (
        await runtime.submitWorkflowPrompt('ordinary workflow', actor, 'ordinary-request')
      ).settled;
      expect(streamSimple.mock.calls.map(([, request]) => request.messages.at(-1)?.content)).toEqual([
        'Current pin',
        'Exact named persona',
        'Current pin',
      ]);
      expect(pin).toHaveBeenCalledTimes(2);
      expect(detached).toHaveBeenCalledOnce();
      const receipt = await storage.submissionByRequest(runtime.lane.id, 'named-request', BACKGROUND_CONTEXT);
      expect(receipt?.type).toBe('input');
      if (receipt?.type !== 'input' || receipt.entry === undefined) throw new Error('Missing placed input');
      expect((await storage.entry(runtime.lane.id, receipt.entry, BACKGROUND_CONTEXT))?.entry.data).toMatchObject({
        operationActor: actor,
        operationModelPrompt: true,
      });
      expect(JSON.stringify(await runtime.readEntries())).not.toMatch(
        /operationActor|operationModelPrompt|Exact named persona/,
      );
      expect(JSON.stringify(await runtime.scanEntries({}, 30, undefined, BACKGROUND_CONTEXT))).not.toMatch(
        /operationActor|operationModelPrompt|Exact named persona/,
      );
      await expect(
        runtime.submitWorkflowPrompt('duplicate', actor, 'named-request', undefined, detached),
      ).rejects.toThrow('new request ID');
      await expect(runtime.submitWorkflowPrompt('unstable', actor, undefined, undefined, detached)).rejects.toThrow(
        'stable request ID',
      );
    } finally {
      await runtime.dispose();
    }
  });

  it.each([true, false])(
    'rejects a durable tagged input with no activation grant (pin configured: %s)',
    async (configured) => {
      const actor = { kind: 'member', issuer: 'https://po.test', subject: 'enabler' } as const;
      const pin = vi.fn(async () => ({ version: 1, content: 'Must not fall back' }));
      const { runtime, streamSimple } = await setup({ operationModelPrompt: configured ? pin : undefined });
      try {
        // The durable representation left by a lost activation, using real admission and placement.
        const input = await runtime.lane.submit(
          {
            type: 'input',
            content: 'cold replay',
            requestId: 'lost-grant',
            entry: {
              kind: 'po.entry',
              data: {
                type: 'message',
                message: { role: 'user', content: 'cold replay', timestamp: 1 },
                operationActor: actor,
                operationModelPrompt: true,
                timestamp: 1,
              },
            },
          },
          BACKGROUND_CONTEXT,
        );
        expect(await input.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'unanswered' });
        expect(streamSimple).not.toHaveBeenCalled();
        expect(pin).not.toHaveBeenCalled();
        await expect(runtime.submitWorkflowPrompt('reattach', actor, 'lost-grant', undefined, pin)).rejects.toThrow(
          configured ? 'new request ID' : 'operationModelPrompt',
        );
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('does not attach a fresh resolver to an old request after restarting', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'enabler' } as const;
    const pin = vi.fn(async () => ({ version: 1, content: 'Current pin' }));
    const detached = vi.fn(async () => ({ version: 7, content: 'Named persona' }));
    let { runtime } = await setup({ durableStorage: storage, operationModelPrompt: pin });
    try {
      await (
        await runtime.submitWorkflowPrompt('original', actor, 'stable', undefined, detached)
      ).settled;
      await runtime.dispose();
      ({ runtime } = await setup({ durableStorage: storage, operationModelPrompt: pin }));
      await expect(runtime.submitWorkflowPrompt('retry', actor, 'stable', undefined, detached)).rejects.toThrow(
        'new request ID',
      );
      expect(detached).toHaveBeenCalledOnce();
      expect(pin).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
      close.mockRestore();
    }
  });

  it.each(['native', 'synthetic'])('rechecks detached authority before %s tool effects', async (phase) => {
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'enabler' } as const;
    let revoked = false;
    const detached = vi.fn(async () => {
      if (revoked) throw new Error('Detached authority revoked');
      return { version: 7, content: 'Named persona' };
    });
    const effect = vi.fn();
    const execute = vi.fn<NonNullable<DirectHarnessRuntimeOptions['tools']>[number]['execute']>(
      async (_id, _args, _update, _context, _options, ctx) => {
        if (phase === 'synthetic') {
          revoked = true;
          await expect(runtime.toolOperationMember!(ctx.abortSignal!)).rejects.toThrow('revoked');
        } else effect();
        return { content: [] };
      },
    );
    const { runtime, streamSimple } = await setup(
      {
        operationModelPrompt: async () => {
          throw new Error('Unexpected ordinary pin');
        },
        beforeTool: async () => {
          if (phase === 'native') revoked = true;
          return undefined;
        },
        tools: [{ name: 'effect', description: 'test', parameters: Type.Object({}), execute }],
      },
      [response([{ type: 'toolCall', id: 'effect-call', name: 'effect', arguments: {} }], 'toolUse')],
    );
    try {
      await expect(
        (await runtime.submitWorkflowPrompt('named', actor, 'effect-request', undefined, detached)).settled,
      ).rejects.toThrow();
      expect(effect).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(phase === 'native' ? 0 : 1);
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it.each([
    ['revocation', false],
    ['refresh', false],
    ['revocation', true],
    ['refresh', true],
  ] as const)('rechecks %s after payload shaping and before the wire send (detached: %s)', async (change, tagged) => {
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'actor' } as const;
    let shaped = false;
    const resolve = async () => {
      if (shaped && change === 'revocation') throw new Error('Revoked before send');
      return { version: shaped ? 2 : 1, content: 'Pinned persona' };
    };
    const { runtime, streamSimple } = await setup({
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
      operationModelPrompt: tagged
        ? async () => {
            throw new Error('Unexpected ordinary pin');
          }
        : resolve,
      beforePayload: async () => {
        shaped = true;
        return undefined;
      },
    });
    const send = vi.fn();
    streamSimple.mockImplementation((requested, request, options) => {
      const stream = createAssistantMessageEventStream();
      void Promise.resolve(options?.onPayload?.(request, requested)).then(
        () => {
          send();
          stream.end();
        },
        (error: unknown) => {
          stream.end({
            role: 'assistant',
            content: [],
            provider: requested.provider,
            api: requested.api,
            model: requested.id,
            usage,
            timestamp: Date.now(),
            stopReason: 'error',
            errorMessage: String(error),
          });
        },
      );
      return stream;
    });
    try {
      const { settled } = tagged
        ? await runtime.submitWorkflowPrompt(
            'Admission changed between preparation and send',
            actor,
            'named-send',
            undefined,
            resolve,
          )
        : await runtime.submitPrompt(
            'Admission changed between preparation and send',
            undefined,
            undefined,
            undefined,
            actor,
          );
      await expect(settled).rejects.toThrow('model_error');
      expect(shaped).toBe(true);
      expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0, transport: 'sse' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('keeps raw queue display when an attributed follow-up moves from inbox to held on abort', async () => {
    const activeStream = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup(
      {
        resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
      },
      [activeStream, response([])],
    );
    try {
      const active = await runtime.submitPrompt('active');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      await runtime.followUp('raw follow-up', undefined, { kind: 'host' });
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      activeStream.push({ type: 'done', reason: 'stop', message: await response([]).result() });
      await expect(active.settled).resolves.toBeUndefined();
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ text: 'raw follow-up' }]);
      await runtime.resumeQueue();
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(2));
      await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
      const messages = JSON.stringify(
        streamSimple.mock.calls[1]![1].messages.filter(
          (m: Message) => !(m.role === 'system' && m.sections && 'context-entry-ids' in m.sections),
        ),
      );
      expect(messages.match(/\[author:/g)).toHaveLength(1);
      expect(messages).toContain('[author: u-111111111111]');
    } finally {
      await runtime.dispose();
    }
  });
  it('publishes the request only for a settled verified interactive prompt', async () => {
    const { runtime } = await setup(
      {
        resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
      },
      [response([]), response([])],
    );
    const ends: HarnessEvent[] = [];
    const frames: Record<string, unknown>[] = [];
    runtime.onPresentationFrame((frame) => frames.push(frame));
    runtime.onEvent((event) => {
      if (event.type === 'run_end') ends.push(event);
    });
    try {
      await (
        await runtime.submitPrompt('identical', undefined, undefined, undefined, { kind: 'host' })
      ).settled;
      await runtime.prompt('identical');
      expect(ends).toHaveLength(2);
      expect(ends[0]).toMatchObject({ runId: expect.any(String), personRequestId: expect.any(String) });
      expect(ends[1]).not.toHaveProperty('personRequestId');
      expect(frames.some((frame) => 'personRequestId' in frame)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['steer', 'followUp'] as const)(
    'renders verified %s authors without trusting spoofable display sender',
    async (delivery) => {
      const { runtime, streamSimple } = await setup(
        {
          resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
        },
        [response([]), response([])],
      );
      const ends: HarnessEvent[] = [];
      runtime.onEvent((event) => {
        if (event.type === 'run_end') ends.push(event);
      });
      try {
        await runtime.appendMessage({
          role: 'custom',
          customType: 'po-input',
          display: true,
          content: 'spoof',
          timestamp: 1,
          details: { sender: { kind: 'human', id: 'u-222222222222', name: 'Fake' } },
        });
        if (delivery === 'steer') await runtime.steer('verified', undefined, undefined, { kind: 'host' });
        else await runtime.followUp('verified', undefined, { kind: 'host' });
        await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(ends[0]).toMatchObject({ personRequestId: expect.any(String) }));
        await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
        const messages = JSON.stringify(
          streamSimple.mock.calls[0]![1].messages.filter(
            (m: Message) => !(m.role === 'system' && m.sections && 'context-entry-ids' in m.sections),
          ),
        );
        expect(messages.match(/\[author:/g)).toHaveLength(1);
        expect(messages).toContain('[author: u-111111111111]');
        expect(messages).not.toContain('[author: u-222222222222]');
        expect(messages).toContain('spoof');
      } finally {
        await runtime.dispose();
      }
    },
  );
  it.each(['resume', 'promote', 'followUp'] as const)('keeps origin on restart and %s', async (release) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-authors-'));
    const actor = { kind: 'member', issuer: 'https://po.test', subject: 'queued' } as const;
    const operationModelPrompt = vi.fn(async () => ({ version: 1, content: 'Queue persona' }));
    const options: Partial<DirectHarnessRuntimeOptions> = {
      durableStorage: undefined,
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      sessionId: 'authors_restart',
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Original' }),
      operationModelPrompt,
    };
    let current = await setup(options);
    try {
      await current.runtime.appendMessage({ role: 'user', content: 'legacy', timestamp: Date.now() });
      await current.runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        doc.json = JSON.stringify({ revision: 1, paused: true, held: [] });
      }, BACKGROUND_CONTEXT);
      if (release === 'followUp') await current.runtime.followUp('held', undefined, actor);
      else await current.runtime.enqueueAutomatic('held', undefined, actor);
      const queued = (await current.runtime.readLifecycle()).queue[0]!;
      expect((await current.runtime.readLifecycle()).queue).toMatchObject([{ text: 'held' }]);
      await current.runtime.dispose();
      current = await setup({
        ...options,
        resolveHumanIdentity: async () => ({ profileId: 'u-222222222222', name: 'Changed' }),
      });
      const ends: HarnessEvent[] = [];
      current.runtime.onEvent((event) => {
        if (event.type === 'run_end') ends.push(event);
      });
      await current.runtime.recover();
      expect((await current.runtime.readLifecycle()).queue).toMatchObject([{ id: queued.id, text: 'held' }]);
      if (release !== 'promote') await current.runtime.resumeQueue();
      else expect(await current.runtime.promoteQueued(queued.id)).toBe('promoted');
      await vi.waitFor(() => expect(current.streamSimple).toHaveBeenCalledOnce());
      await current.runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(ends).toHaveLength(1));
      if (release === 'followUp') expect(ends[0]).toMatchObject({ personRequestId: expect.any(String) });
      else expect(ends[0]).not.toHaveProperty('personRequestId');
      const input = current.streamSimple.mock.calls[0]![1].messages.filter((message) => message.role === 'user');
      expect(input).toMatchObject([{ content: 'legacy' }, { content: '[author: u-111111111111]\nheld' }]);
      expect(operationModelPrompt).toHaveBeenCalledExactlyOnceWith([actor], expect.anything());
      expect(JSON.stringify((await current.runtime.readEntries()).entries)).not.toContain('[author:');
    } finally {
      await current.runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves stable authors, raw display and images through hooks, restart and summary input', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const actor = { kind: 'host' as const };
    const firstId = 'u-111111111111';
    const secondId = 'u-222222222222';
    let profileId = firstId;
    const summaries: Message[][] = [];
    const options: Partial<DirectHarnessRuntimeOptions> = {
      durableStorage: storage,
      resolveHumanIdentity: async () => ({ profileId, name: 'Display only' }),
      // Force custom context reprojection by changing the prompt on every request.
      transformContext: ({ messages }) => ({ messages, systemPrompt: 'changed' }),
      compaction: { enabled: false, keepRecentTokens: 0 },
      beforeCompaction: ({ preparation }) => {
        summaries.push(structuredClone(preparation.messagesToSummarize) as Message[]);
        return { compaction: { summary: 'summary', tokensBefore: 0, retainedTail: [] } };
      },
    };
    const image = { type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' };
    let current = await setup(options, [response([]), response([])]);
    try {
      await (
        await current.runtime.submitPrompt('first', [image], undefined, undefined, actor)
      ).settled;
      profileId = secondId;
      await (
        await current.runtime.submitPrompt('second', undefined, undefined, undefined, actor)
      ).settled;
      const users = current.streamSimple.mock.calls[1]![1].messages.filter((message) => message.role === 'user');
      expect(users).toMatchObject([
        { content: [{ type: 'text', text: `[author: ${firstId}]\n` }, { type: 'text', text: 'first' }, image] },
        { content: `[author: ${secondId}]\nsecond` },
      ]);
      const display = (await current.runtime.readEntries()).entries.filter(
        (entry) => entry.type === 'message' && entry.message.role === 'custom',
      );
      expect(JSON.stringify(display)).not.toContain('[author:');
      expect(JSON.stringify(display)).toContain('first');
      await current.runtime.dispose();
      current = await setup(options, [response([]), response([])]);
      await current.runtime.prompt('legacy');
      const restored = current.streamSimple.mock.calls[0]![1].messages;
      expect(restored.filter((message) => message.role === 'user').slice(0, 2)).toEqual(users);
      await current.runtime.compact();
      const summary = JSON.stringify(summaries[0]);
      expect(summary.match(/\[author:/g)).toHaveLength(2);
      expect(summary).toContain(firstId);
      expect(summary).toContain(secondId);
      expect(summary).toContain('aGVsbG8=');
      await (
        await current.runtime.submitPrompt('after compaction', undefined, undefined, undefined, actor)
      ).settled;
      const threshold = await current.runtime.harness.commit(
        (tx) =>
          tx.createTask(
            CompactionTask,
            { reason: 'threshold' },
            {
              ownership: { kind: 'conversation' },
              conversationId: current.runtime.lane.id,
              background: true,
            },
          ),
        BACKGROUND_CONTEXT,
      );
      current.runtime.harness.resume();
      await current.runtime.harness.waitForTask(threshold, BACKGROUND_CONTEXT);
      expect(JSON.stringify(summaries[1]).match(/\[author:/g)).toHaveLength(1);
      expect(JSON.stringify(summaries[1])).toContain(secondId);
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });

  it('guards idle teardown against pending human work and admissions during a durable read', async () => {
    const { runtime } = await setup();
    const teardown = vi.fn();
    try {
      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledTimes(1);
      teardown.mockClear();
      const readState = runtime.readState.bind(runtime);
      let resume!: () => void;
      let sampled!: () => void;
      const sample = new Promise<void>((resolve) => {
        sampled = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const read = vi.spyOn(runtime, 'readState').mockImplementationOnce(async () => {
        const state = await readState();
        sampled();
        await gate;
        return state;
      });
      const release = runtime.runIfIdle(teardown);
      await sample;
      await (
        await runtime.submitUserPrompt('human work during the snapshot')
      ).settled;
      resume();
      expect(await release).toBe(false);
      read.mockRestore();
      await runtime.submitInternalMessage('pending next-turn work', 'nextTurn');
      expect(await runtime.runIfIdle(teardown)).toBe(false);
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('observes each full-history read without reporting bounded reads or payloads', async () => {
    const onFullHistoryRead = vi.fn();
    const { runtime } = await setup({ sessionId: 'history-read', onFullHistoryRead });
    try {
      await runtime.appendCustomEntry('fixture', { secret: 'not telemetry' });
      onFullHistoryRead.mockClear();
      const { entries } = await runtime.readEntries();
      expect(onFullHistoryRead).toHaveBeenCalledExactlyOnceWith('history-read', entries.length);
      await runtime.readEntriesFrom(Number(entries.at(-1)!.id));
      expect(onFullHistoryRead).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('opens storage and builds its execution env through an injected platform', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close');
    const release = vi.fn(async () => undefined);
    const env = { cleanup: vi.fn() } as unknown as ReturnType<PoPlatform['env']>;
    const platform: PoPlatform = {
      abiVersion: 1,
      homeDirectory: '/home',
      env: vi.fn(() => env),
      sqlite: { abiVersion: 1, open: vi.fn() },
      sessions: {
        abiVersion: 1,
        open: vi.fn(async () => ({ storage, assertWritable() {}, release })),
        openReadOnly: vi.fn(),
        list: vi.fn(async () => []),
      },
    };
    const { runtime } = await setup({ durableStorage: undefined, platform, sessionId: 'edge' });
    try {
      await runtime.prompt('hello');
      expect(platform.sessions.open).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'edge' }),
        expect.anything(),
      );
      expect(platform.env).toHaveBeenCalledWith('/tmp');
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('answer');
    } finally {
      await runtime.dispose();
    }
    expect(close).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });
  it('settles every receipt when an internal request is retried before its run finishes', async () => {
    const pending = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup({}, [pending]);
    try {
      const message = {
        role: 'custom' as const,
        customType: 'completion',
        content: 'Done',
        display: true,
        timestamp: Date.now(),
      };
      const first = await runtime.submitInternalMessage(message, 'followUp', 'same-completion');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const retry = await runtime.submitInternalMessage(message, 'followUp', 'same-completion');
      let firstSettled = false;
      let retrySettled = false;
      void first.settled.then(() => {
        firstSettled = true;
      });
      void retry.settled.then(() => {
        retrySettled = true;
      });
      const answer = await response([{ type: 'text', text: 'answer' }]).result();
      pending.push({ type: 'done', reason: 'stop', message: answer });
      pending.end();
      await vi.waitFor(
        () => {
          expect(retrySettled).toBe(true);
          expect(firstSettled).toBe(true);
        },
        { timeout: 1_000 },
      );
      expect(streamSimple).toHaveBeenCalledOnce();
      const { entries } = await runtime.readEntries();
      expect(entries.filter((entry) => entry.type === 'message' && entry.message.role === 'custom')).toHaveLength(1);
    } finally {
      pending.end();
      await runtime.dispose();
    }
  });
  it('applies UI configuration after every tool settles and before the next model request', async () => {
    const releases: (() => void)[] = [];
    const execute = vi.fn(async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return { content: [{ type: 'text' as const, text: 'done' }] };
    });
    const { runtime, streamSimple } = await setup(
      {
        toolExecution: 'parallel',
        tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }],
      },
      [
        response(
          [
            { type: 'toolCall', id: 'one', name: 'fixture', arguments: {} },
            { type: 'toolCall', id: 'two', name: 'fixture', arguments: {} },
          ],
          'toolUse',
        ),
        response([]),
      ],
    );
    const callback = vi.fn(async () => {
      expect(streamSimple).toHaveBeenCalledTimes(1);
      await runtime.setThinkingLevel('low');
      return { invoked: true };
    });
    try {
      const run = runtime.prompt('tools');
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      const applied = runtime.runAtToolBoundary(callback);
      await runtime.readState();
      expect(callback).not.toHaveBeenCalled();
      releases[0]!();
      await vi.waitFor(async () => {
        const entries = JSON.stringify((await runtime.readEntries()).entries);
        expect(entries).toContain('toolResult');
      });
      expect(callback).not.toHaveBeenCalled();
      releases[1]!();
      expect(await applied).toEqual({ invoked: true });
      await run;
      expect(callback).toHaveBeenCalledOnce();
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect((await runtime.readState()).thinkingLevel).toBe('low');
    } finally {
      releases.forEach((release) => release());
      await runtime.dispose();
    }
  });

  it('streams cumulative tool output snapshots to clients once each', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(
      async (
        _id: string,
        _args: unknown,
        onUpdate?: (partial: { content: { type: 'text'; text: string }[] }) => void,
      ) => {
        // The runner sends a placeholder, then the whole output so far on every poll.
        for (const text of ['Starting command...', 'a', 'ab']) onUpdate?.({ content: [{ type: 'text', text }] });
        await gate;
        return { content: [{ type: 'text' as const, text: 'ab' }] };
      },
    );
    const { runtime } = await setup(
      { tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }] },
      [response([{ type: 'toolCall', id: 'one', name: 'fixture', arguments: {} }], 'toolUse'), response([])],
    );
    const outputs: string[] = [];
    runtime.onPresentationFrame((frame) => {
      const partial = (frame as { type?: string; partialResult?: { content: { text: string }[] } }).partialResult;
      if (frame.type === 'tool_execution_update' && partial) outputs.push(partial.content[0]!.text);
    });
    try {
      const run = runtime.prompt('tools');
      await vi.waitFor(() => expect(outputs.at(-1)).toBe('Starting command...\nab'));
      release();
      await run;
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('still answers after a tool returns a very large picture', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'image' as const, mimeType: 'image/png', data: 'A'.repeat(5_700_000) }],
    }));
    const { runtime, streamSimple } = await setup(
      { tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }] },
      [
        response([{ type: 'toolCall', id: 'one', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'I can see it.' }]),
      ],
    );
    const errors: unknown[] = [];
    runtime.onPresentationFrame((frame) => {
      if (frame.type === 'handler_error') errors.push(frame);
    });
    runtime.onEvent(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    try {
      await runtime.prompt('look');
      expect(errors).toEqual([]);
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('I can see it.');
    } finally {
      await runtime.dispose();
    }
  });

  it('answers speech that arrives just as the previous answer finishes', async () => {
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup(
      { resolveHumanIdentity: async () => ({ name: 'Verified', profileId: 'u-111111111111' }) },
      [active, response([{ type: 'text', text: 'second answer' }])],
    );
    const stages: string[] = [];
    try {
      const first = await runtime.submitPrompt('first', undefined, 'steer', undefined, { kind: 'host' });
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const spoken = runtime.submitPrompt(
        'spoken',
        undefined,
        'steer',
        undefined,
        { kind: 'host' },
        undefined,
        undefined,
        {
          requestId: 'speech',
          requestedDelivery: 'steer',
          isAuthorized: () => true,
          onAdmission: () => stages.push('admitted'),
          onPlacement: () => stages.push('placed'),
          onSettlement: ({ status }) => stages.push(status),
        },
      );
      for await (const event of response([{ type: 'text', text: 'first answer' }])) active.push(event);
      active.end();
      const second = await spoken;
      await Promise.all([first.settled, second.settled]);
      await vi.waitFor(() => expect(stages).toEqual(['admitted', 'placed', 'done']));
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('second answer');
    } finally {
      await runtime.dispose();
    }
  });

  it('rebuilds tool output from trimmed and replaced windows', async () => {
    const { runtime } = await setup();
    const outputs: string[] = [];
    runtime.onPresentationFrame((frame) => {
      const partial = (frame as { type?: string; partialResult?: { content: { text: string }[] } }).partialResult;
      if (frame.type === 'tool_execution_update' && partial) outputs.push(partial.content[0]!.text);
    });
    const call = { type: 'tool_execution_update', toolCallId: 'window', toolName: 'bash' } as const;
    const updates: ConversationEvent[] = [
      { ...call, output: { append: 'abcdef' } },
      { ...call, output: { trimStart: 3, append: 'gh' } },
      { ...call, output: { set: 'xyz' } },
      call,
    ];
    try {
      await eventListeners.at(-1)!(updates, BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(outputs).toEqual(['abcdef', 'defgh', 'xyz', 'xyz']));
    } finally {
      await runtime.dispose();
    }
  });
  it('completes idle callbacks and defers UI work until an external operation completes', async () => {
    const { runtime } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = vi.fn(async () => {
      await gate;
    });
    try {
      expect(await runtime.runAtToolBoundary(async () => 42)).toBe(42);
      await expect(
        runtime.runAtToolBoundary(async () => {
          throw new Error('configuration failed');
        }),
      ).rejects.toThrow('configuration failed');
      const external = runtime.runExternalOperation(work);
      await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
      const callback = vi.fn(async () => 'configured');
      const applied = runtime.runAtToolBoundary(callback);
      await runtime.readState();
      expect(callback).not.toHaveBeenCalled();
      release();
      await external;
      expect(await applied).toBe('configured');
    } finally {
      release();
      await runtime.dispose();
    }
    await expect(runtime.runAtToolBoundary(async () => 0)).rejects.toThrow('disposed');
  });

  it('signals a running external operation when the session is aborted', async () => {
    const { runtime } = await setup();
    let received: AbortSignal | undefined;
    try {
      const external = runtime.runExternalOperation(
        (signal) =>
          new Promise<never>((_, reject) => {
            received = signal;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      );
      await vi.waitFor(() => expect(received).toBeDefined());
      await runtime.abort();
      await expect(external).rejects.toMatchObject({ name: 'AbortError' });
      expect((await runtime.readLifecycle()).operation).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['terminal', 'dispose'] as const)('handles queued UI work at %s without a tool round', async (ending) => {
    const answer = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup({}, [answer]);
    const callback = vi.fn(async () => 'configured');
    try {
      const run = runtime.prompt('wait').then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const applied = runtime.runAtToolBoundary(callback);
      await runtime.readState();
      expect(callback).not.toHaveBeenCalled();
      if (ending === 'dispose') {
        const rejected = expect(applied).rejects.toThrow('disposed');
        await runtime.dispose();
        await rejected;
        expect(callback).not.toHaveBeenCalled();
      } else {
        await runtime.abort();
        expect(await applied).toBe('configured');
      }
      const outcome = await run;
      if (ending === 'terminal') expect(outcome).toBeUndefined();
      else if (outcome !== undefined) expect(outcome).toMatchObject({ message: 'Session is closed' });
    } finally {
      await runtime.dispose();
    }
  });

  it('commits checkpoint messages only while idle or in the current tool boundary, without queued receipts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return { content: [{ type: 'text' as const, text: 'tool completed' }] };
    });
    const { runtime, streamSimple } = await setup(
      { tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }] },
      [response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'), response([])],
    );
    let expired: ((message: Parameters<typeof runtime.appendMessage>[0]) => Promise<string | undefined>) | undefined;
    const boundary = vi.fn(
      async (scope: Parameters<Parameters<NonNullable<typeof runtime.registerCheckpointBoundary>>[0]>[0]) => {
        expired = scope.appendMessage;
        const history = await runtime.readEntries();
        expect(history.entries.some((entry) => entry.type === 'message' && entry.message.role === 'toolResult')).toBe(
          true,
        );
        expect(await scope.appendMessage({ role: 'user', content: 'boundary checkpoint', timestamp: 2 })).toEqual(
          expect.any(String),
        );
      },
    );
    const registration = runtime.registerCheckpointBoundary!(boundary);
    try {
      expect(await registration.appendMessage({ role: 'user', content: 'idle checkpoint', timestamp: 1 })).toEqual(
        expect.any(String),
      );
      const run = runtime.prompt('tools');
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      expect(
        await registration.appendMessage({ role: 'user', content: 'must not queue', timestamp: 2 }),
      ).toBeUndefined();
      release();
      await run;
      expect(boundary).toHaveBeenCalledOnce();
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('boundary checkpoint');
      expect(await expired!({ role: 'user', content: 'expired scope', timestamp: 3 })).toBeUndefined();
      registration.dispose();
      expect(
        await registration.appendMessage({ role: 'user', content: 'disposed registration', timestamp: 3 }),
      ).toBeUndefined();
      expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('must not queue');
      expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('expired scope');
    } finally {
      release();
      registration.dispose();
      await runtime.dispose();
    }
  });
  it('isolates a rejected passive boundary and expires its writer while queued receipts progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return { content: [] };
    });
    const { runtime, streamSimple } = await setup(
      { tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }] },
      [response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'), response([])],
    );
    const frames: unknown[] = [];
    runtime.onPresentationFrame((frame) => frames.push(frame));
    let expired!: Parameters<Parameters<NonNullable<typeof runtime.registerCheckpointBoundary>>[0]>[0]['appendMessage'];
    const callback = vi.fn(
      async (scope: Parameters<Parameters<NonNullable<typeof runtime.registerCheckpointBoundary>>[0]>[0]) => {
        expired = scope.appendMessage;
        await scope.appendMessage({ role: 'user', content: 'one checkpoint', timestamp: 2 });
        throw new Error('passive telemetry rejected');
      },
    );
    const registration = runtime.registerCheckpointBoundary!(callback);
    try {
      const run = runtime.prompt('tools');
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      const receipt = await runtime.lane.submit(
        {
          type: 'write',
          entry: {
            kind: 'fixture.passive',
            model: [{ role: 'user', content: 'preceding receipt', timestamp: 1 }],
          },
        },
        BACKGROUND_CONTEXT,
      );
      expect((await receipt.status(BACKGROUND_CONTEXT)).status).toBe('queued');
      release();
      await run;
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect(await receipt.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' });
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('preceding receipt');
      expect(callback).toHaveBeenCalledOnce();
      expect(frames).toContainEqual({ type: 'handler_error', error: 'Error: passive telemetry rejected' });
      expect(await expired({ role: 'user', content: 'delayed checkpoint', timestamp: 3 })).toBeUndefined();
      const entries = JSON.stringify((await runtime.readEntries()).entries);
      expect(entries.split('one checkpoint')).toHaveLength(2);
      expect(entries).not.toContain('delayed checkpoint');
    } finally {
      release();
      registration.dispose();
      await runtime.dispose();
    }
  });
  it('keeps storage quarantine fatal after SDK isolation of a boundary writer rejection', async () => {
    const { runtime, streamSimple } = await setup(
      {
        tools: [
          {
            name: 'fixture',
            description: 'fixture',
            parameters: Type.Object({}),
            execute: async () => ({ content: [] }),
          },
        ],
      },
      [response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'), response([])],
    );
    const frames: unknown[] = [];
    runtime.onPresentationFrame((frame) => frames.push(frame));
    const diskFailure = Object.assign(new Error('disk failure'), { code: 'EIO' });
    const registration = runtime.registerCheckpointBoundary!(async (scope) => {
      vi.spyOn(runtime.harness, 'commit').mockRejectedValueOnce(diskFailure);
      await scope.appendMessage({ role: 'user', content: 'failed checkpoint', timestamp: 1 });
    });
    try {
      await expect(runtime.prompt('tools')).rejects.toThrow();
      expect(runtime.storageQuarantined).toBe(true);
      expect(streamSimple).toHaveBeenCalledOnce();
      expect(frames).toContainEqual({ type: 'error', code: 'storage_quarantined', error: 'Error: disk failure' });
      expect(frames).toContainEqual({ type: 'handler_error', error: 'Error: disk failure' });
      const failure = await runtime
        .appendMessage({ role: 'user', content: 'later write', timestamp: 2 })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ message: 'Direct harness writes are unavailable' });
      expect((failure as Error).cause).toBe(diskFailure);
      await expect(runtime.prompt('later request')).rejects.toThrow();
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      registration.dispose();
      await expect(runtime.dispose()).rejects.toThrow('Direct harness cleanup failed');
    }
  });
  it('refuses a checkpoint from an aborted tool-boundary scope without dispatching a successor', async () => {
    const { runtime, streamSimple } = await setup(
      {
        tools: [
          {
            name: 'fixture',
            description: 'fixture',
            parameters: Type.Object({}),
            execute: async () => ({ content: [] }),
          },
        ],
      },
      [response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse')],
    );
    let abort: Promise<void> | undefined;
    const registration = runtime.registerCheckpointBoundary!(async (scope) => {
      abort = runtime.abort();
      await vi.waitFor(() => expect(scope.signal?.aborted).toBe(true));
      expect(await scope.appendMessage({ role: 'user', content: 'aborted checkpoint', timestamp: 1 })).toBeUndefined();
    });
    try {
      await runtime.prompt('tools');
      await abort;
      expect(streamSimple).toHaveBeenCalledOnce();
      expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('aborted checkpoint');
    } finally {
      registration.dispose();
      await runtime.dispose();
    }
  });
  it('keeps persisted request identity across successive and resumed turns, distinct from children', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const first = await setup({ durableStorage: storage, sessionId: 'owner' }, [response([]), response([])]);
    try {
      await first.runtime.prompt('one');
      await first.runtime.prompt('two');
      expect(first.streamSimple.mock.calls.map((call) => call[2]?.sessionId)).toEqual(['owner', 'owner']);
    } finally {
      await first.runtime.dispose();
    }
    const resumed = await setup({ durableStorage: storage, sessionId: 'ignored' });
    const child = await setup({ parentSessionId: 'owner' });
    try {
      await resumed.runtime.prompt('resume');
      await child.runtime.prompt('child');
      expect(resumed.streamSimple.mock.calls[0]![2]?.sessionId).toBe('owner');
      expect(child.streamSimple.mock.calls[0]![2]?.sessionId).toEqual(expect.any(String));
      expect(child.streamSimple.mock.calls[0]![2]?.sessionId).not.toBe('owner');
    } finally {
      await resumed.runtime.dispose();
      await child.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('preserves auxiliary request overrides, retention and payload chaining', async () => {
    const beforePayload = vi.fn(({ payload }: { payload: unknown }) => ({ payload }));
    const { runtime, models } = await setup({ sessionId: 'owner', beforePayload });
    const onPayload = vi.fn(() => ({ changed: true }));
    try {
      await runtime.completeModel!(
        model,
        { messages: [] },
        {
          sessionId: 'auxiliary',
          cacheRetention: 'none',
          temperature: 0.25,
          onPayload,
        },
      );
      const complete = vi.mocked(models.complete);
      const options = complete.mock.calls[0]![2]!;
      expect(options).toMatchObject({ sessionId: 'auxiliary', cacheRetention: 'none', temperature: 0.25 });
      expect(await options.onPayload!({ original: true }, model)).toEqual({ changed: true });
      expect(onPayload).toHaveBeenCalledOnce();
      expect(beforePayload).toHaveBeenCalledWith({ payload: { changed: true }, model }, BACKGROUND_CONTEXT);
    } finally {
      await runtime.dispose();
    }
  });
  it('keeps cloned duplicate contributions and chronological deltas on append, falling back on ambiguous deletion', () => {
    const repeated = { role: 'user' as const, content: 'same', timestamp: 1 };
    const delta = { role: 'system' as const, content: '', sections: { mode: 'new' }, timestamp: 2 };
    const native = [repeated, delta, repeated];
    const original = [repeated, repeated];
    const extra = { ...repeated, content: 'notice' };
    expect(anchoredContext(native, original, [[0], [2]], structuredClone([...original, extra]))).toEqual([
      ...native,
      extra,
    ]);
    expect(anchoredContext(native, original, [[0], [2]], [repeated])).toBeUndefined();
  });
  it('replays only the pre-marker baseline for a legacy projection', () => {
    const initial = { role: 'system' as const, content: 'base', timestamp: 1 };
    const marker = {
      role: 'custom' as const,
      customType: 'checkpoint',
      content: 'summary',
      timestamp: 2,
      display: false,
      details: { retainedMessages: [] },
    };
    const delta = { ...initial, content: 'later', timestamp: 3 };
    const last = { role: 'user' as const, content: 'question', timestamp: 4 };
    const result = anchoredContext(
      [initial, { ...last, content: 'summary' }, delta, last],
      [marker, last],
      [[1], [3]],
      [{ role: 'compactionSummary', summary: 'summary', tokensBefore: 100, timestamp: 2 }, structuredClone(last)],
    );
    expect(result).toEqual([initial, expect.objectContaining({ role: 'user' }), delta, last]);
  });
  it('uses the stable provider declaration without overwriting local discovery', async () => {
    const tool = {
      name: 'exec',
      description: 'live catalog',
      providerDescription: 'call discover()',
      parameters: Type.Object({}),
      execute: async () => ({ content: [] }),
    };
    const adapt = () =>
      toolAdapter(
        tool,
        () => {
          throw new Error('not executing');
        },
        new Set(),
      );
    expect(adapt().description).toBe('call discover()');
    tool.description = 'new catalog';
    expect(adapt().description).toBe('call discover()');
    expect(tool.description).toBe('new catalog');
    const answer = () => response([{ type: 'text', text: 'answer' }]);
    const { runtime, streamSimple } = await setup({ tools: [adapt()] }, [answer(), answer(), answer()]);
    try {
      await runtime.prompt('first');
      tool.description = 'another catalog';
      await runtime.replaceTools([adapt()]);
      await runtime.prompt('unchanged');
      tool.providerDescription = 'call navigate()';
      await runtime.replaceTools([adapt()]);
      await runtime.prompt('changed');
      const declarations = streamSimple.mock.calls.map(([, context]) =>
        context.messages.flatMap((message) => (message.role === 'system' ? (message.toolsAdded ?? []) : [])),
      );
      expect(declarations[0]).toMatchObject([{ name: 'exec', description: 'call discover()', parameters: {} }]);
      expect(declarations[1]).toEqual(declarations[0]);
      expect(declarations[2]?.map(({ description }) => description)).toEqual(['call discover()', 'call navigate()']);
    } finally {
      await runtime.dispose();
    }
  });
  it('checks context listeners at dispatch and isolates in-place edits from history', async () => {
    let active = false;
    const transformContext = vi.fn<NonNullable<DirectHarnessRuntimeOptions['transformContext']>>(({ messages }) => {
      const first = messages.find((message) => message.role === 'user');
      if (first) first.content = 'hook-only';
      return { messages };
    });
    const { runtime, streamSimple } = await setup({ hasContextTransform: () => active, transformContext }, [
      response([{ type: 'text', text: 'first' }]),
      response([{ type: 'text', text: 'second' }]),
    ]);
    try {
      await runtime.prompt('original');
      expect(transformContext).not.toHaveBeenCalled();
      active = true;
      await runtime.prompt('again');
      expect(streamSimple.mock.calls.at(-1)![1].messages).toContainEqual(
        expect.objectContaining({ content: 'hook-only' }),
      );
      expect(JSON.stringify(await runtime.readEntries())).not.toContain('hook-only');
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['same', 'copy', 'prompt', 'messages'] as const)(
    'preserves positional messages only for unchanged %s patches',
    async (kind) => {
      let native: unknown[] = [];
      const { runtime, streamSimple } = await setup({
        systemPrompt: 'original',
        beforeModelRequest: (event) => {
          if (event.phase === 'turn') native = structuredClone(event.prompt ?? []);
        },
        transformContext: ({ messages, systemPrompt }) => ({
          messages: kind === 'copy' ? structuredClone(messages) : kind === 'messages' ? [] : messages,
          systemPrompt: kind === 'prompt' ? 'changed' : systemPrompt,
        }),
      });
      try {
        await runtime.prompt('question');
        const actual = streamSimple.mock.calls[0]![1].messages;
        if (kind === 'same' || kind === 'copy') {
          expect(actual.slice(0, -1)).toEqual(native);
          expect(actual.at(-1)).toMatchObject({
            role: 'system',
            sections: { 'context-entry-ids': expect.stringContaining('<context-entry-ids>') },
          });
        } else if (kind === 'prompt') expect(actual[0]).toMatchObject({ role: 'system', content: 'changed' });
        else expect(actual.filter((message) => message.role !== 'system')).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it.each(['test', 'claude-bridge'])('fails closed on an unstable prompt read failure (%s)', async (api) => {
    const read = vi.fn(async () => [{ id: 'a', text: 'recovered' }]).mockRejectedValueOnce(undefined);
    const { runtime, models, streamSimple } = await setup({ unstablePromptSnapshot: read });
    vi.spyOn(models, 'getModel').mockReturnValue({ ...model, api, poPromptMetadata: api !== 'test' } as typeof model);
    try {
      await expect(runtime.prompt('failed')).rejects.toThrow();
      expect(streamSimple).not.toHaveBeenCalled();
      await runtime.prompt('retry');
      expect(streamSimple).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });
  it('routes prompt metadata by the declared model capability, not the api name', async () => {
    const read = vi.fn(async () => [{ id: 'a', text: 'live tail' }]);
    const { runtime, models, streamSimple } = await setup({ systemPrompt: 'base', unstablePromptSnapshot: read }, [
      response([{ type: 'text', text: 'one' }]),
      response([{ type: 'text', text: 'two' }]),
    ]);
    const selected = vi.spyOn(models, 'getModel');
    try {
      selected.mockReturnValue({ ...model, api: 'anthropic-messages', poPromptMetadata: true } as typeof model);
      await runtime.prompt('declared');
      const [, declared, declaredOptions] = streamSimple.mock.calls[0]!;
      expect(declaredOptions?.metadata?.poUnstablePrompt).toEqual([{ id: 'a', text: 'live tail' }]);
      expect(getCurrentSystemPrompt(declared.messages)).toBe('base');
      selected.mockReturnValue({ ...model, api: 'claude-bridge' });
      await runtime.prompt('undeclared');
      const [, undeclared, undeclaredOptions] = streamSimple.mock.calls[1]!;
      expect(undeclaredOptions?.metadata?.poUnstablePrompt).toBeUndefined();
      expect(JSON.stringify(undeclared)).toContain('live tail');
    } finally {
      selected.mockRestore();
      await runtime.dispose();
    }
  });
  it('reads the unstable prompt once after parallel results without committing bridge data', async () => {
    let completed = 0;
    const execute = async () => {
      completed++;
      return { content: [{ type: 'text' as const, text: 'done' }] };
    };
    const read = vi.fn(async () => [{ id: 'a', text: `live:${completed}` }]);
    const { runtime, models, streamSimple } = await setup(
      {
        unstablePromptSnapshot: read,
        toolExecution: 'parallel',
        tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }],
      },
      [
        response(
          [
            { type: 'toolCall', id: 'one', name: 'fixture', arguments: {} },
            { type: 'toolCall', id: 'two', name: 'fixture', arguments: {} },
          ],
          'toolUse',
        ),
        response([]),
      ],
    );
    vi.spyOn(models, 'getModel').mockReturnValue({
      ...model,
      api: 'antigravity-bridge',
      poPromptMetadata: true,
    } as typeof model);
    try {
      await runtime.prompt('tools');
      expect(read).toHaveBeenCalledTimes(2);
      expect(streamSimple.mock.calls.map(([, , options]) => options?.metadata?.poUnstablePrompt)).toEqual([
        [{ id: 'a', text: 'live:0' }],
        [{ id: 'a', text: 'live:2' }],
      ]);
      expect(JSON.stringify((await runtime.lane.context(BACKGROUND_CONTEXT)).messages)).not.toContain('live:');
    } finally {
      await runtime.dispose();
    }
  });
  it('refreshes unstable context after compaction without changing the system prompt', async () => {
    let text = 'Current plan file: /repo/first.md';
    const { runtime, models, streamSimple } = await setup(
      {
        systemPrompt: 'base',
        unstablePromptSnapshot: async () => [{ id: 'current-plan', text }],
        compaction: { enabled: false, keepRecentTokens: 0 },
        beforeCompaction: () => ({ compaction: { summary: 'SUMMARY', tokensBefore: 0, retainedTail: [] } }),
      },
      [response([]), response([])],
    );
    try {
      vi.spyOn(models, 'getModel').mockReturnValue({
        ...model,
        api: 'claude-bridge',
        poPromptMetadata: true,
      } as typeof model);
      await runtime.prompt('first');
      expect(streamSimple.mock.calls[0]![2]?.metadata?.poUnstablePrompt).toEqual([{ id: 'current-plan', text }]);
      await runtime.compact();
      expect((await runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(true);
      text = 'Current plan file: /repo/second.md';
      await runtime.prompt('next');
      const [, request, options] = streamSimple.mock.calls.at(-1)!;
      expect(options?.metadata?.poUnstablePrompt).toEqual([{ id: 'current-plan', text }]);
      expect(getCurrentSystemPrompt(request.messages)).toBe('base');
      expect(JSON.stringify(request.messages)).not.toContain('first.md');
    } finally {
      await runtime.dispose();
    }
  });
  it('deletes a legacy committed context section on restart before bridge delivery', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const legacyKey = 'po-context-legacy';
    let current = await setup({
      durableStorage: storage,
      systemPromptSections: ['po', legacyKey],
      systemPrompt: () => ({ po: 'base', [legacyKey]: 'legacy data' }),
    });
    try {
      await current.runtime.prompt('first');
      expect(getCurrentSystemPrompt(current.streamSimple.mock.calls[0]![1].messages)).toContain('legacy data');
      await current.runtime.dispose();
      current = await setup({
        durableStorage: storage,
        systemPrompt: 'base',
        unstablePromptSnapshot: async () => [{ id: 'a', text: 'fresh data' }],
      });
      vi.spyOn(current.models, 'getModel').mockReturnValue({
        ...model,
        api: 'claude-bridge',
        poPromptMetadata: true,
      } as typeof model);
      await current.runtime.prompt('reopened');
      const [, request, options] = current.streamSimple.mock.calls[0]!;
      expect(getCurrentSystemPrompt(request.messages)).toBe('base');
      expect(options?.metadata?.poUnstablePrompt).toEqual([{ id: 'a', text: 'fresh data' }]);
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('routes unstable prompt snapshots once per generation and strips fallback history on bridge switches', async () => {
    const entries = [
      { id: 'a', text: 'live A' },
      { id: 'b', text: 'live B' },
    ];
    const read = vi.fn(async () => entries.slice());
    const { runtime, models, streamSimple } = await setup(
      {
        systemPrompt: 'base',
        unstablePromptSnapshot: read,
        streamOptions: { metadata: { poUnstablePrompt: 'spoofed', other: 'keep' } },
      },
      Array.from({ length: 4 }, () => response([{ type: 'text', text: 'answer' }])),
    );
    try {
      await runtime.prompt('ordinary');
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('live A');
      expect(streamSimple.mock.calls[0]![2]?.metadata?.poUnstablePrompt).toBeUndefined();
      const selected = vi
        .spyOn(models, 'getModel')
        .mockReturnValue({ ...model, api: 'claude-bridge', poPromptMetadata: true } as typeof model);
      await runtime.prompt('switch');
      expect(JSON.stringify(streamSimple.mock.calls[1]![1])).not.toContain('live A');
      expect(streamSimple.mock.calls[1]![2]?.metadata).toMatchObject({
        poUnstablePrompt: entries,
        other: 'keep',
        poEntryIndex: expect.any(Array),
      });
      entries.length = 0;
      selected.mockReturnValue({ ...model, api: 'antigravity-bridge', poPromptMetadata: true } as typeof model);
      await runtime.prompt('clear');
      expect(streamSimple.mock.calls[2]![2]?.metadata?.poUnstablePrompt).toEqual([]);
      selected.mockRestore();
      await runtime.prompt('ordinary again');
      expect(streamSimple.mock.calls[3]![2]?.metadata?.poUnstablePrompt).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      await runtime.dispose();
    }
  });
  it('sends mode text as an uncommitted request tail, so leaving the mode leaves nothing behind', async () => {
    let mode = true;
    const answer = () => response([{ type: 'text', text: 'answer' }]);
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const sectionsOf = (messages: Message[]) =>
      messages.flatMap((message) => (message.role === 'system' ? [message.sections] : []));
    const prompt = async () => ({ po: 'base', ...(mode ? { 'po-modes': 'PLAN MODE ACTIVE' } : {}) });
    // A session from before the tail committed its mode text to the transcript.
    const legacy = await setup({
      durableStorage: storage,
      systemPromptSections: ['po', 'po-modes'],
      systemPrompt: prompt,
    });
    try {
      await legacy.runtime.prompt('plan it');
    } finally {
      await legacy.runtime.dispose();
    }
    const current = await setup(
      {
        durableStorage: storage,
        systemPromptSections: ['po'],
        isTailSection: (key) => key === 'po-modes',
        systemPrompt: prompt,
      },
      [answer(), answer(), answer()],
    );
    try {
      await current.runtime.prompt('keep planning');
      mode = false;
      await current.runtime.prompt('build it');
      mode = true;
      await current.runtime.prompt('plan again');
      const requests = current.streamSimple.mock.calls.map(([, context]) => context.messages);
      // The committed copy is gone from every request; only the active mode's tail is sent, last.
      expect(sectionsOf(requests[0]!)).toMatchObject([
        { po: 'base' },
        { 'po-modes': 'PLAN MODE ACTIVE', 'context-entry-ids': expect.stringContaining('<context-entry-ids>') },
      ]);
      expect(sectionsOf(requests[1]!)).toEqual([
        { po: 'base' },
        { 'context-entry-ids': expect.stringContaining('<context-entry-ids>') },
      ]);
      expect(requests[2]!.at(-1)).toMatchObject({
        role: 'system',
        sections: {
          'po-modes': 'PLAN MODE ACTIVE',
          'context-entry-ids': expect.stringContaining('<context-entry-ids>'),
        },
      });
      // Nothing is committed for the tail, so each request begins with the previous one minus its tail.
      expect(requests[1]!.slice(0, requests[0]!.length - 1)).toEqual(requests[0]!.slice(0, -1));
      expect(requests[2]!.slice(0, requests[1]!.length - 1)).toEqual(requests[1]!.slice(0, -1));
      const { messages } = await current.runtime.lane.context(BACKGROUND_CONTEXT);
      expect(JSON.stringify(messages.slice(1))).not.toContain('PLAN MODE ACTIVE');
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('re-renders request-tail context after restart without retaining it in the transcript', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    let text = 'PRIVATE CONTEXT FIRST';
    const resources = [{ name: 'private', kind: 'context' as const, requestTail: true, source: 'test', text: '' }];
    const read = vi.fn(async () => ({ po: 'base', 'po-tail-context-private': text }));
    const options = {
      durableStorage: storage,
      systemPromptSections: () => systemPromptSectionKeys(resources),
      isTailSection: (key: string) => key.startsWith('po-tail-context-'),
      systemPrompt: read,
    };
    let current = await setup(options);
    try {
      await current.runtime.prompt('first');
      expect(current.streamSimple.mock.calls[0]![1].messages.at(-1)).toMatchObject({
        role: 'system',
        sections: { 'po-tail-context-private': text },
      });
      expect(JSON.stringify(await current.runtime.readEntries())).not.toContain('PRIVATE CONTEXT');
      expect(JSON.stringify((await current.runtime.lane.context(BACKGROUND_CONTEXT)).messages)).not.toContain(
        'PRIVATE CONTEXT',
      );
      await current.runtime.dispose();
      text = 'PRIVATE CONTEXT REOPENED';
      const reads = read.mock.calls.length;
      current = await setup(options);
      await current.runtime.prompt('second');
      expect(read.mock.calls.length).toBeGreaterThan(reads);
      const messages = current.streamSimple.mock.calls[0]![1].messages;
      expect(messages.at(-1)).toMatchObject({ role: 'system', sections: { 'po-tail-context-private': text } });
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain('PRIVATE CONTEXT');
      expect(JSON.stringify(await current.runtime.readEntries())).not.toContain('PRIVATE CONTEXT');
      expect(JSON.stringify((await current.runtime.lane.context(BACKGROUND_CONTEXT)).messages)).not.toContain(
        'PRIVATE CONTEXT',
      );
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('wires request-tail onDispatch callbacks to actual modelDispatch onPayload without speculative consumption', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const dispatched = vi.fn();
    const resources = [{ name: 'reminder', kind: 'context' as const, requestTail: true, source: 'test', text: '' }];
    const current = await setup({
      durableStorage: storage,
      systemPromptSections: () => systemPromptSectionKeys(resources),
      isTailSection: (key: string) => key.startsWith('po-tail-context-'),
      systemPrompt: async (_toolContext, _ctx, _committed, onDispatch) => {
        onDispatch?.(dispatched);
        return { po: 'base', 'po-tail-context-reminder': 'Context is 68% full.' };
      },
    });
    let payloadCalls = 0;
    let sawBeforePayload = false;
    current.streamSimple.mockImplementationOnce((requested, context, options) => {
      const stream = createAssistantMessageEventStream();
      sawBeforePayload = !dispatched.mock.calls.length;
      void Promise.resolve(options?.onPayload?.({ messages: context.messages }, requested))
        .then(async () => {
          payloadCalls += 1;
          await options?.onPayload?.({ messages: context.messages }, requested);
          stream.end({
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            api: requested.api,
            provider: requested.provider,
            model: requested.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          });
        })
        .catch((error: unknown) => {
          stream.end({
            role: 'assistant',
            content: [],
            api: requested.api,
            provider: requested.provider,
            model: requested.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'error',
            errorMessage: error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
          });
        });
      return stream;
    });
    try {
      await current.runtime.prompt('hello');
      const [, context] = current.streamSimple.mock.calls[0]!;
      expect(context.messages.at(-1)).toMatchObject({
        role: 'system',
        sections: { 'po-tail-context-reminder': 'Context is 68% full.' },
      });
      expect(sawBeforePayload).toBe(true);
      expect(payloadCalls).toBe(1);
      expect(dispatched).toHaveBeenCalledTimes(1);
    } finally {
      await current.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('moves the Anthropic cache marker off the request tail onto the history before it', () => {
    const marker = { type: 'ephemeral' };
    const payload = {
      model: 'claude',
      messages: [
        { role: 'user', content: 'question' },
        { role: 'system', content: [{ type: 'text', text: 'PLAN MODE ACTIVE', cache_control: marker }] },
      ],
    };
    expect(cacheBeforeTail(payload)).toEqual({
      model: 'claude',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'question', cache_control: marker }] },
        { role: 'system', content: [{ type: 'text', text: 'PLAN MODE ACTIVE' }] },
      ],
    });
    // A payload without a marked system tail is left alone.
    const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'q', cache_control: marker }] }] };
    expect(cacheBeforeTail(plain)).toBe(plain);
  });
  it('skips the trailing effort markers pi-ai appends after the tail', () => {
    const marker = { type: 'ephemeral' };
    const effort = { role: 'system', content: [], output_config: { effort: 'high' } };
    const payload = {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'system', content: [{ type: 'text', text: 'HINT', cache_control: marker }] },
        effort,
      ],
    };
    expect(cacheBeforeTail(payload)).toEqual({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'question', cache_control: marker }] },
        { role: 'system', content: [{ type: 'text', text: 'HINT' }] },
        effort,
      ],
    });
  });
  it('sends only the tools and sections that changed wherever plugins list them, also after a resume', async () => {
    const tool = (name: string) => ({
      name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [] }),
    });
    const answer = () => response([{ type: 'text', text: 'answer' }]);
    let sections: Record<string, string> = { po: 'base', 'skill-a': 'A', 'skill-c': 'C' };
    // The catalog a skill loader describes changed, so only its declaration is resent.
    const loader = { ...tool('write'), description: 'write with skill-b' };
    let listed = () => Object.keys(sections);
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const options = {
      durableStorage: storage,
      sessionId: 'owner',
      systemPromptSections: () => listed(),
      systemPrompt: async () => sections,
    };
    // What each request appended to the transcript's system entries.
    const withoutEntryIndex = (messages: Message[]) =>
      messages.filter(
        (message) => !(message.role === 'system' && message.sections && 'context-entry-ids' in message.sections),
      );
    const changes = (requests: Message[][], index: number) =>
      withoutEntryIndex(requests[index]!)
        .slice(index > 0 ? withoutEntryIndex(requests[index - 1]!).length : 0)
        .flatMap((message) =>
          message.role === 'system'
            ? [
                {
                  sections: message.sections,
                  added: message.toolsAdded?.map(({ name }) => name),
                  removed: message.toolsRemoved?.map(({ name }) => name),
                },
              ]
            : [],
        );
    const first = await setup({ ...options, tools: [tool('read'), tool('write')] }, [answer(), answer(), answer()]);
    try {
      await first.runtime.prompt('one');
      // A plugin lists its skill and its tool before the ones already shown, and changes another tool's description.
      sections = { po: 'base', 'skill-a': 'A', 'skill-b': 'B', 'skill-c': 'C' };
      await first.runtime.replaceTools([tool('plan'), tool('read'), loader]);
      await first.runtime.prompt('two');
      // Another plugin leaves; a key the list missed still reaches the model.
      sections = { po: 'base', 'skill-b': 'B', 'skill-c': 'C', late: 'L' };
      listed = () => Object.keys(sections).filter((key) => key !== 'late');
      await first.runtime.replaceTools([tool('plan'), loader]);
      await first.runtime.prompt('three');
      const requests = first.streamSimple.mock.calls.map(([, context]) => context.messages);
      expect(changes(requests, 1)).toEqual([
        { sections: { 'skill-b': 'B' }, added: ['plan', 'write'], removed: ['write'] },
      ]);
      expect(changes(requests, 2)).toEqual([
        { sections: { 'skill-a': null, 'po-unlisted': 'L' }, added: undefined, removed: ['read'] },
      ]);
    } finally {
      await first.runtime.dispose();
    }
    // Reopened with every list in another order, nothing is resent.
    sections = { 'skill-c': 'C', po: 'base', late: 'L', 'skill-b': 'B' };
    const resumed = await setup({ ...options, tools: [loader, tool('plan')] });
    try {
      await resumed.runtime.prompt('four');
      const request = withoutEntryIndex(resumed.streamSimple.mock.calls[0]![1].messages);
      expect(request.slice(request.findLastIndex((message) => message.role === 'user'))).toEqual([
        expect.objectContaining({ role: 'user' }),
      ]);
    } finally {
      await resumed.runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
  it('preserves every delta and immutable snapshot behind a blocked extension listener', async () => {
    const diagnostics = vi.fn();
    const { runtime } = await setup({ onQueueDiagnostics: diagnostics });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: HarnessEvent[] = [];
    const snapshots: string[] = [];
    runtime.onEvent(async (event) => {
      events.push(event);
      if (event.type === 'message_start') await gate;
      if (event.type === 'message_update') {
        expect('partial' in event.event && event.event.partial).toBe(event.message);
        expect(Object.isFrozen(event.message)).toBe(true);
        expect(Object.isFrozen(event.message.content)).toBe(true);
        for (const block of event.message.content) {
          expect(Object.isFrozen(block)).toBe(true);
          if (block.type === 'toolCall') expect(Object.isFrozen(block.arguments)).toBe(true);
        }
        snapshots.push(JSON.stringify(event.message));
      }
    });
    const initial = await response([
      { type: 'text', text: '' },
      { type: 'thinking', thinking: '' },
      { type: 'toolCall', id: 'call', name: 'fixture', arguments: {} },
    ]).result();
    const expected = { text_delta: '', thinking_delta: '', toolcall_delta: '' };
    const replay = eventListeners.at(-1)!;
    try {
      await replay([{ type: 'message_start', message: initial }], BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      for (let index = 0; index < 64; index++) {
        const text = `${index}:${'x'.repeat(1024)}🙂`;
        const thinking = `thought-${index};`;
        const args = index === 0 ? '{"value":"' : index === 63 ? 'end"}' : `arg${index}`;
        expected.text_delta += text;
        expected.thinking_delta += thinking;
        expected.toolcall_delta += args;
        await replay(
          [
            {
              type: 'message_update',
              changes: [
                { type: 'text_delta', contentIndex: 0, delta: text },
                { type: 'thinking_delta', contentIndex: 1, delta: thinking },
                { type: 'toolcall_delta', contentIndex: 2, path: ['value'], delta: args },
              ],
            },
          ],
          BACKGROUND_CONTEXT,
        );
      }
      const final = structuredClone(initial);
      final.content = [
        { type: 'text', text: expected.text_delta },
        { type: 'thinking', thinking: expected.thinking_delta },
        { type: 'toolCall', id: 'call', name: 'fixture', arguments: JSON.parse(expected.toolcall_delta) },
      ];
      await replay(
        [
          {
            type: 'message_end',
            entry: { id: 999 as EntryId, conversationId: runtime.lane.id, kind: 'message', model: [final] },
          },
          { type: 'turn_end' },
          { type: 'run_end', inputs: [] },
        ],
        BACKGROUND_CONTEXT,
      );
      expect(events).toHaveLength(1);
      expect(diagnostics).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(events.some((event) => event.type === 'run_end')).toBe(true));
      const reconstructed = { text_delta: '', thinking_delta: '', toolcall_delta: '' };
      const updates = events.filter((event) => event.type === 'message_update');
      for (const update of updates) {
        const delta = update.event;
        if (delta.type === 'text_delta' || delta.type === 'thinking_delta' || delta.type === 'toolcall_delta')
          reconstructed[delta.type] += delta.delta;
      }
      expect(reconstructed).toEqual(expected);
      expect(updates).toHaveLength(192);
      expect(updates.map((update) => JSON.stringify(update.message))).toEqual(snapshots);
      expect(updates[0]!.message.content[0]).toEqual({ type: 'text', text: `0:${'x'.repeat(1024)}🙂` });
      expect(
        events
          .filter((event) => ['message_start', 'message_end', 'turn_end', 'run_end'].includes(event.type))
          .map((event) => event.type),
      ).toEqual(['message_start', 'message_end', 'turn_end', 'run_end']);
      expect(events.find((event) => event.type === 'message_end')).toMatchObject({ message: final });
      expect(diagnostics).toHaveBeenCalledOnce();
      expect(diagnostics.mock.calls[0]![0]).toMatchObject({
        queue: 'extension_updates',
        outcome: 'drained',
        depth: 0,
        max_depth: 192,
        estimated_bytes: 0,
      });
      expect(diagnostics.mock.calls[0]![0].max_estimated_bytes).toBeGreaterThan(65536);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('forwards aggregate block snapshots to frames and event listeners', async () => {
    const stream = createAssistantMessageEventStream();
    const initial: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'initial' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      usage,
      stopReason: 'stop',
    };
    const { runtime } = await setup({}, [stream]);
    const events: HarnessEvent[] = [];
    const frames: Record<string, unknown>[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    runtime.onPresentationFrame((frame) => frames.push(frame));
    try {
      const active = await runtime.submitPrompt('stream');
      stream.push({ type: 'start', partial: initial });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'message_start' && event.message.role === 'assistant')).toBe(true),
      );
      const partial = { ...initial, content: [{ type: 'text' as const, text: 'whole block' }] };
      stream.push({ type: 'text_start', contentIndex: 0, partial });
      await vi.waitFor(() =>
        expect(
          events.some(
            (event) =>
              event.type === 'message_update' &&
              event.message.content.some((block) => block.type === 'text' && block.text === 'whole block'),
          ),
        ).toBe(true),
      );
      // Clients stream from session `live`; the presentation frame carries only the aggregate.
      expect(Object.keys(frames.find((frame) => frame.type === 'message_update') ?? {})).toEqual(['type', 'message']);
      const aggregate: AssistantMessage = {
        ...partial,
        content: [
          { type: 'text', text: 'whole message' },
          { type: 'thinking', thinking: 'reasoning snapshot' },
          // pi-durable builds live tool-call arguments from `toolcall_delta` text, so a call starts empty.
          { type: 'toolCall', id: 'snapshot-call', name: 'fixture', arguments: {} },
        ],
      };
      stream.push({ type: 'toolcall_start', contentIndex: 2, partial: aggregate });
      await vi.waitFor(() =>
        expect(
          events.some(
            (event) =>
              event.type === 'message_update' &&
              JSON.stringify(event.message.content) === JSON.stringify(aggregate.content),
          ),
        ).toBe(true),
      );
      expect(
        frames.some(
          (frame) =>
            frame.type === 'message_update' &&
            JSON.stringify((frame.message as AssistantMessage).content) === JSON.stringify(aggregate.content),
        ),
      ).toBe(true);
      stream.push({ type: 'done', reason: 'stop', message: partial });
      await active.settled;
    } finally {
      await runtime.dispose();
    }
  });
  it('forwards committed model entries and usage before turn end with ancestry', async () => {
    const { runtime } = await setup(
      {
        tools: [
          { name: 'fixture', description: 'test', parameters: Type.Object({}), execute: async () => ({ content: [] }) },
        ],
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'first' }]),
        response([{ type: 'text', text: 'second' }]),
      ],
    );
    const events: HarnessEvent[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    try {
      await runtime.prompt('question');
      await runtime.prompt('another question');
      const entries = (await runtime.readEntries()).entries;
      const added = events.filter((event) => event.type === 'entry_appended');
      for (const entry of entries.filter((entry) => entry.type === 'message')) {
        const matching = added.filter((event) => event.entry.id === entry.id);
        expect(matching).toHaveLength(1);
        expect(matching[0]?.entry).toMatchObject(entry);
      }
      expect(events.filter((event) => event.type === 'usage')).toHaveLength(3);
      const turns = events.filter((event) => event.type === 'turn_end');
      expect(turns).toHaveLength(3);
      expect(turns[0]?.toolResults).toHaveLength(1);
      for (const turn of turns) {
        const preceding = events.slice(0, events.indexOf(turn)).filter((event) => event.type === 'entry_appended');
        expect(
          preceding.findLast((event) => event.entry.type === 'message' && event.entry.message.role === 'assistant')
            ?.entry,
        ).toMatchObject({ message: turn.message });
        for (const result of turn.toolResults) {
          expect(
            preceding.findLast((event) => event.entry.type === 'message' && event.entry.message.role === 'toolResult')
              ?.entry,
          ).toMatchObject({ message: result });
        }
      }
      // Clients read a result's images back from its saved entry, so its start and its tool's end both name it.
      const saved = entries.find((entry) => entry.type === 'message' && entry.message.role === 'toolResult');
      expect(saved).toBeDefined();
      expect(events.find((event) => event.type === 'tool_execution_end')).toMatchObject({ entryId: saved!.id });
      expect(
        events.find((event) => event.type === 'message_start' && event.message.role === 'toolResult'),
      ).toMatchObject({ entryId: saved!.id });
    } finally {
      await runtime.dispose();
    }
  });
  it('verifies producers across a same-commit run handoff without claiming unknown tasks', async () => {
    const { openConversationTransport } =
      await vi.importActual<typeof import('@agimon-ai/po-agent')>('@agimon-ai/po-agent');
    const before = {
      entries: [],
      docs: {
        'pi.live': {
          run: { runId: 'run-a', taskId: 10, inputs: [1], turns: 0 },
          tools: [{ taskId: 11, callId: 'old', name: 'fixture', status: 'running' }],
        },
      },
    } as unknown as ConversationView;
    const entries = [
      { id: 21, kind: 'fixture', byTaskId: 10 },
      { id: 22, kind: 'fixture', byTaskId: 11 },
      { id: 23, kind: 'fixture', byTaskId: 12 },
      { id: 24, kind: 'fixture', byTaskId: 999 },
      { id: 25, kind: 'fixture' },
    ] as unknown as ConversationView['entries'];
    const after = {
      entries,
      docs: { 'pi.live': { run: { runId: 'run-b', taskId: 12, inputs: [2], turns: 0 } } },
    } as unknown as ConversationView;
    let observer!: Parameters<Harness['observeConversation']>[1];
    const harness = {
      observeConversation: async (_id: unknown, next: typeof observer) => {
        observer = next;
        return { value: before, detach() {} };
      },
    } as unknown as Harness;
    const events: ConversationEvent[] = [];
    const report = vi.fn();
    const transport = await openConversationTransport(harness, 0 as ConversationId, BACKGROUND_CONTEXT);
    const stopControl = transport.subscribeControl(async (batch) => {
      events.push(...batch.events);
    }, report);
    const stream = { stop: () => stopControl().then(() => transport.close()) };
    observer.advance(
      { kind: 'value', value: after, ops: [['p', ['entries'], 0, 0, entries]] as unknown as Op[], retired: false },
      BACKGROUND_CONTEXT,
    );
    const ambiguous = [{ id: 26, kind: 'fixture', byTaskId: 12 }] as unknown as ConversationView['entries'];
    observer.advance(
      {
        kind: 'value',
        value: {
          ...after,
          entries: [...entries, ...ambiguous],
          docs: { 'pi.live': { run: { runId: 'ambiguous', taskId: 12, inputs: [3], turns: 0 } } },
        } as unknown as ConversationView,
        ops: [['p', ['entries'], entries.length, 0, ambiguous]] as unknown as Op[],
        retired: false,
      },
      BACKGROUND_CONTEXT,
    );
    await stream.stop();
    expect(report).not.toHaveBeenCalled();
    expect(events.flatMap((event) => (event.type === 'entry_appended' ? [event.turnId] : []))).toEqual([
      'run-a',
      'run-a',
      'run-b',
      undefined,
      undefined,
      undefined,
    ]);
  });
  it('publishes every canonical id from a multi-message durable record without inventing ownership', async () => {
    const { runtime } = await setup();
    const frames: Record<string, unknown>[] = [];
    runtime.onPresentationFrame((frame) => {
      frames.push(frame);
    });
    try {
      const submission = await runtime.lane.submit(
        {
          type: 'write',
          entry: {
            kind: 'fixture',
            model: [
              { role: 'user', content: 'first', timestamp: 1 },
              { role: 'user', content: 'second', timestamp: 1 },
            ],
          },
        },
        BACKGROUND_CONTEXT,
      );
      await submission.wait(BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'entry_appended')).toHaveLength(2));
      const entries = (await runtime.readEntries()).entries.filter((entry) => entry.type === 'message');
      const appended = frames.filter((frame) => frame.type === 'entry_appended').map((frame) => frame.entry);
      expect(appended).toEqual(entries);
      expect(entries[1]!.id).toBe(`${entries[0]!.id}:1`);
    } finally {
      await runtime.dispose();
    }
  });
  it('persists exact turn members including steering, excluding unrelated writes and legacy entries', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { runtime } = await setup(
      {
        resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
        tools: [
          {
            name: 'fixture',
            description: 'test',
            parameters: Type.Object({}),
            execute: async () => {
              started();
              await gate;
              return { content: [] };
            },
          },
        ],
      },
      [
        response([{ type: 'toolCall', id: 'owned-call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'answer after steering' }]),
        response([{ type: 'text', text: 'successor answer' }]),
      ],
    );
    const ends: HarnessEvent[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'run_end') ends.push(event);
    });
    const frames: Record<string, unknown>[] = [];
    runtime.onPresentationFrame((frame) => {
      frames.push(frame);
    });
    try {
      await runtime.appendCustomEntry('legacy', { timestamp: Date.now() });
      const first = await runtime.submitPrompt('first input', undefined, undefined, undefined, { kind: 'host' });
      await toolStarted;
      await runtime.appendCustomEntry('unrelated', { timestamp: Date.now() });
      const steer = await runtime.submitInternalMessage('steering input', 'steer');
      release();
      await first.settled;
      await steer.settled;
      await runtime.prompt('successor input');
      expect(ends).toHaveLength(2);
      expect(ends[0]).not.toHaveProperty('personRequestId');
      const entries = (await runtime.readEntries()).entries;
      const settlements = entries
        .filter((entry) => entry.type === 'custom')
        .filter((entry) => entry.customType === 'po.agent-settled');
      expect(settlements).toHaveLength(2);
      const messages = entries.filter((entry) => entry.type === 'message');
      const firstMessages = messages.slice(0, -2);
      const data = settlements[0]!.data as { runId: string; entryIds: string[] };
      expect(new Set(data.entryIds)).toEqual(new Set(firstMessages.map((entry) => entry.id)));
      expect(data.entryIds.every((id) => typeof id === 'string')).toBe(true);
      expect(settlements[1]!.data).toMatchObject({
        entryIds: expect.arrayContaining(messages.slice(-2).map((entry) => entry.id)),
      });
      const appended = frames
        .filter((frame) => frame.type === 'entry_appended')
        .map((frame) => frame.entry as { id: string; turnId?: string });
      for (const entry of firstMessages.filter(
        (entry) => entry.message.role !== 'user' && entry.message.role !== 'custom',
      )) {
        expect(appended.find((frame) => frame.id === entry.id)).toMatchObject({ turnId: data.runId });
      }
      for (const entry of entries.filter(
        (entry) => entry.type === 'custom' && ['legacy', 'unrelated'].includes(entry.customType),
      )) {
        expect(appended.find((frame) => frame.id === entry.id)).not.toHaveProperty('turnId');
        expect(data.entryIds).not.toContain(entry.id);
      }
      // Legacy persisted messages are not assigned an owner by transcript position on replay.
      expect(messages.every((entry) => !('turnId' in entry))).toBe(true);
    } finally {
      release();
      await runtime.dispose();
    }
  });
  it.each([false, true])('checks placed authority again after a steer joins the run (detached: %s)', async (tagged) => {
    const ada = { kind: 'member', issuer: 'https://po.test', subject: 'ada' } as const;
    const bob = { ...ada, subject: 'bob' };
    const active = createAssistantMessageEventStream();
    const check = vi.fn<NonNullable<DirectHarnessRuntimeOptions['operationModelPrompt']>>(async (actors) => {
      if (actors.length > 1) throw new Error('Steering member revoked');
      return { version: 1, content: 'Pinned persona' };
    });
    const { runtime, streamSimple } = await setup(
      {
        operationModelPrompt: check,
        resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
        tools: [
          { name: 'fixture', description: 'test', parameters: Type.Object({}), execute: async () => ({ content: [] }) },
        ],
      },
      [active],
    );
    try {
      const detached = vi.fn(async () => ({ version: 7, content: 'Named persona' }));
      const first = tagged
        ? await runtime.submitWorkflowPrompt('Start', ada, 'named-steer', undefined, detached)
        : await runtime.submitPrompt('Start', undefined, undefined, undefined, ada);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const steer = await runtime.submitPrompt('Steer', undefined, 'steer', undefined, bob);
      const failed = Promise.all([expect(first.settled).rejects.toThrow(), expect(steer.settled).rejects.toThrow()]);
      const reply = await response(
        [{ type: 'toolCall', id: 'step', name: 'fixture', arguments: {} }],
        'toolUse',
      ).result();
      active.push({ type: 'done', reason: 'toolUse', message: reply });
      active.end();
      await failed;
      expect(check.mock.calls.map(([actors]) => actors)).toEqual(tagged ? [] : [[ada], [ada, bob]]);
      expect(detached).toHaveBeenCalledTimes(tagged ? 2 : 0);
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      active.end();
      await runtime.dispose();
    }
  });

  it('retains writer closure failure across idempotent disposal', async () => {
    const { runtime } = await setup();
    const failure = new Error('writer closure failed');
    vi.spyOn(runtime.harness, 'close').mockRejectedValue(failure);
    // An unconfirmed writer closure must remain a failed, idempotent disposal.
    await expect(runtime.dispose()).rejects.toMatchObject({ errors: [failure] });
    await expect(runtime.exited).resolves.toBe(1);
    await expect(runtime.dispose()).rejects.toMatchObject({ errors: [failure] });
  });
  it('holds a prompt open across turns that intercom delivery starts on an idle lane', async () => {
    const { runtime, streamSimple } = await setup({}, [
      response([{ type: 'text', text: 'first' }]),
      response([{ type: 'text', text: 'second' }]),
    ]);
    const hold = vi.fn(async () => {
      if (hold.mock.calls.length > 1) return false;
      // Admission only, like intercom steer: the turn it starts must be drained by the caller.
      await runtime.submitInternalMessage('reply arrived', 'steer');
      return true;
    });
    try {
      expect(await promptForAssistantText(runtime, 'question', hold)).toBe('second');
      expect(hold).toHaveBeenCalledTimes(2);
      expect(streamSimple).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });
  it('rejects a restored prompt whose run was stopped instead of reading it as answered', async () => {
    const stream = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup({}, [stream]);
    try {
      const admitted = await runtime.submitInternalMessage('question', 'steer', 'child-input');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      await runtime.abort();
      stream.push({ type: 'done', reason: 'stop', message: await response([{ type: 'text', text: 'late' }]).result() });
      stream.end();
      await admitted.settled;
      await expect(promptForAssistantText(runtime, 'question', undefined, 'child-input')).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });
  it('submits through durable Harness and projects string protocol IDs', async () => {
    const { runtime, streamSimple } = await setup();
    try {
      expect(await promptForAssistantText(runtime, 'question')).toBe('answer');
      const entries = (await runtime.readEntries()).entries;
      expect(entries.filter((e) => e.type === 'message').map((e) => e.message.role)).toEqual([
        'user',
        'system',
        'assistant',
      ]);
      expect(entries.every((e) => typeof e.id === 'string')).toBe(true);
      expect(streamSimple).toHaveBeenCalledOnce();
      expect((await runtime.readState()).isStreaming).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
  it('publishes a rename immediately after committing it', async () => {
    const { runtime } = await setup({ sessionName: 'worktree/child' });
    try {
      const frames: unknown[] = [];
      runtime.onPresentationFrame((frame) => frames.push(frame));
      await runtime.setName('Renamed child');
      expect(await runtime.readState()).toMatchObject({ sessionName: 'Renamed child' });
      expect(frames).toContainEqual({ type: 'session_info_changed', name: 'Renamed child' });
    } finally {
      await runtime.dispose();
    }
  });
  it('recovers 66 keyed custom entries across SQLite reopen without replaying model inputs or scanning history', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-custom-retry-'));
    const onFullHistoryRead = vi.fn();
    const options = {
      platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
      durableStorage: undefined,
      sessionId: 'custom-retry',
      cwd: root,
      onFullHistoryRead,
    };
    const notices = Array.from({ length: 66 }, (_, i) => ({ content: 'Completed ' + i }));
    let opened = await setup(
      options,
      notices.map(() => response([{ type: 'text', text: 'ok' }])),
    );
    try {
      for (const { content } of notices) await (await opened.runtime.submitInternalMessage(content, 'steer')).settled;
      expect(opened.streamSimple).toHaveBeenCalledTimes(notices.length);
      const original = opened.runtime.conversationId;
      const write = (i: number) =>
        opened.runtime.appendCustomEntryOnce('task-notice', notices[i], 'task:' + i, original);
      const [id, overlap] = await Promise.all([write(0), write(0)]);
      expect(overlap).toBe(id);
      await opened.runtime.dispose();
      opened = await setup(options);
      // Simulate loss of the caller's acknowledgement after the SQLite commit.
      expect(await write(0)).toBe(id);
      for (let i = 1; i < notices.length; i++) await write(i);
      await expect(opened.runtime.appendCustomEntryOnce('other', notices[0], 'task:0')).rejects.toThrow('conflict');
      await expect(opened.runtime.appendCustomEntryOnce('task-notice', null, 'task:0')).rejects.toThrow('conflict');
      expect(onFullHistoryRead).not.toHaveBeenCalled();
      expect(opened.streamSimple).not.toHaveBeenCalled();
      await opened.runtime.dispose();
      opened = await setup(options);
      const { entries } = await opened.runtime.readEntries();
      expect(
        entries.flatMap((entry) => (entry.type === 'custom' && entry.customType === 'task-notice' ? [entry.data] : [])),
      ).toEqual(notices);
      const inputs = (await opened.runtime.getContextMessages()).filter((message) => message.role !== 'assistant');
      expect(inputs).toHaveLength(notices.length);
      for (const [i, notice] of notices.entries())
        expect(JSON.stringify(inputs[i])).toContain(JSON.stringify(notice.content));
      expect(opened.streamSimple).not.toHaveBeenCalled();
    } finally {
      await opened.runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
  it('keeps a keyed custom write independent of the same-key input while its turn is busy', async () => {
    const pending = createAssistantMessageEventStream();
    const { runtime, streamSimple } = await setup({}, [pending]);
    try {
      const receipt = await runtime.submitInternalMessage('wake', 'followUp', 'notice');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const write = () => runtime.appendCustomEntryOnce('fixture', { content: 'copy' }, 'notice');
      const id = await write();
      expect(await write()).toBe(id);
      pending.push({ type: 'done', reason: 'stop', message: await response([]).result() });
      pending.end();
      await receipt.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
      const { entries } = await runtime.readEntries();
      expect(entries.filter((entry) => entry.type === 'custom' && entry.customType === 'fixture')).toHaveLength(1);
      const context = JSON.stringify(await runtime.getContextMessages());
      expect(context).toContain('wake');
      expect(context).not.toContain('copy');
    } finally {
      pending.end();
      await runtime.dispose();
    }
  });
  it('pins delayed keyed custom writes to the original main branch after navigation and reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-custom-branch-'));
    const options = {
      platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
      durableStorage: undefined,
      sessionId: 'custom-branch',
      cwd: root,
    };
    let { runtime } = await setup(options);
    try {
      const original = runtime.conversationId;
      const write = (key: string) => runtime.appendCustomEntryOnce('fixture', { content: key }, key, original);
      const id = await write('committed');
      await runtime.navigateTree(id);
      expect(runtime.conversationId).not.toBe(original);
      await runtime.dispose();
      ({ runtime } = await setup(options));
      expect(await write('committed')).toBe(id);
      const delayed = await write('delayed');
      expect(await write('delayed')).toBe(delayed);
      const old = (await runtime.harness.conversation(Number(original) as ConversationId, BACKGROUND_CONTEXT))!;
      const records = (await old.entries({}, 20, undefined, BACKGROUND_CONTEXT)).items;
      expect(records.filter((entry) => entry.kind === 'fixture').map((entry) => String(entry.id))).toEqual([
        delayed,
        id,
      ]);
      const current = (await runtime.readEntries()).entries;
      expect(current.filter((entry) => entry.type === 'custom' && entry.customType === 'fixture')).toEqual([
        expect.objectContaining({ id }),
      ]);
      const other = await runtime.harness.commit(
        (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const conversation = (await runtime.harness.conversation(other.id, BACKGROUND_CONTEXT))!;
      const child = await runtime.openLane(conversation, { sessionId: 'child', cwd: root, model });
      try {
        await expect(runtime.appendCustomEntryOnce('fixture', {}, 'other', child.conversationId)).rejects.toThrow(
          'former main',
        );
        await expect(child.appendCustomEntryOnce('fixture', {}, 'other', original)).rejects.toThrow('former main');
        await expect(runtime.appendCustomEntryOnce('fixture', {}, 'other', '999999')).rejects.toThrow('former main');
      } finally {
        await child.dispose();
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('projects keyed custom writes once per conversation and leaves unkeyed appends independent', async () => {
    const project = vi.fn(() => [{ role: 'user' as const, content: 'projected', timestamp: 1 }]);
    const { runtime, streamSimple } = await setup({ entryProjectors: { fixture: project } });
    try {
      const write = () => runtime.appendCustomEntryOnce('fixture', { count: 1 }, 'notice');
      const first = await write();
      expect(await write()).toBe(first);
      expect(project).toHaveBeenCalledOnce();
      expect((await runtime.lane.context(BACKGROUND_CONTEXT)).messages).toHaveLength(1);
      const old = runtime.lane.id;
      await runtime.navigateTree(null);
      expect(runtime.lane.id).not.toBe(old);
      const second = await write();
      expect(second).not.toBe(first);
      expect(await runtime.appendCustomEntry('fixture', { count: 1 })).not.toBe(second);
      expect(project).toHaveBeenCalledTimes(3);
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('keeps a passive keyed message across SQLite reopen without starting a turn or appending it twice', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-passive-retry-'));
    const options = {
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      durableStorage: undefined,
      sessionId: 'passive-retry',
      cwd: root,
    };
    const message = {
      role: 'custom' as const,
      customType: 'calendar-outcome',
      content: 'Calendar event finished.',
      display: true,
      timestamp: 1,
    };
    let opened = await setup(options);
    try {
      const id = await opened.runtime.appendMessage(message, 'calendar:run-id:outcome');
      expect(opened.streamSimple).not.toHaveBeenCalled();
      await opened.runtime.dispose();
      opened = await setup(options);
      // The sender lost its acknowledgement before saving delivered and retries with the same key.
      expect(await opened.runtime.appendMessage({ ...message, timestamp: 2 }, 'calendar:run-id:outcome')).toBe(id);
      const entries = (await opened.runtime.readEntries()).entries;
      expect(entries.filter((entry) => entry.type === 'message').map((entry) => entry.message)).toEqual([message]);
      expect(await opened.runtime.getContextMessages()).toContainEqual(message);
      expect(opened.streamSimple).not.toHaveBeenCalled();
    } finally {
      await opened.runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('keeps the creation name of a session whose journal the storage stamped, and keeps it on reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-name-'));
    const options = {
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      durableStorage: undefined,
      sessionId: 'named-session',
      sessionName: 'host-one',
      cwd: path.join(root, 'repo'),
    };
    let { runtime } = await setup(options);
    try {
      expect(await runtime.readState()).toMatchObject({ sessionName: 'host-one' });
      await runtime.dispose();
      // A resume from history without a name passes a placeholder; the stored name stays.
      ({ runtime } = await setup({ ...options, sessionName: 'untitled' }));
      expect(await runtime.readState()).toMatchObject({ sessionName: 'host-one' });
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('retains a rename when reopened with the nested worktree creation name', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-rename-'));
    const options = {
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      durableStorage: undefined,
      sessionId: 'nested-worktree',
      parentSessionId: 'parent-worktree',
      sessionName: 'worktree/child',
      cwd: path.join(root, 'parent', 'child'),
    };
    let { runtime } = await setup(options);
    try {
      await runtime.setName('Renamed child');
      expect(await runtime.readState()).toMatchObject({ sessionName: 'Renamed child' });
      await runtime.dispose();
      ({ runtime } = await setup(options));
      expect(await runtime.readState()).toMatchObject({ sessionName: 'Renamed child' });
      await runtime.setName('');
      await runtime.dispose();
      ({ runtime } = await setup(options));
      expect(await runtime.readState()).toMatchObject({ sessionName: '' });
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('returns wire-safe state before the first prompt and after settling', async () => {
    const { runtime } = await setup();
    try {
      const initial = await runtime.readState();
      expect(initial).toMatchObject({ model: { provider: model.provider, id: model.id }, fastMode: false });
      expect(JSON.parse(JSON.stringify(initial))).toEqual(initial);
      await runtime.setName('wire-safe');
      await promptForAssistantText(runtime, 'question');
      const settled = await runtime.readState();
      expect(settled).toMatchObject({ sessionName: 'wire-safe', isStreaming: false, pendingMessageCount: 0 });
      expect(JSON.parse(JSON.stringify(settled))).toEqual(settled);
    } finally {
      await runtime.dispose();
    }
  });
  it('reads canonical retained context after actual compaction and native edits, without invoking package hooks', async () => {
    const transformContext = vi.fn<NonNullable<DirectHarnessRuntimeOptions['transformContext']>>(({ messages }) => ({
      messages,
    }));
    const { runtime } = await setup({
      transformContext,
      compaction: { enabled: false, keepRecentTokens: 0 },
      beforeCompaction: () => ({ compaction: { summary: 'SUMMARY', tokensBefore: 0, retainedTail: [] } }),
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'DROPPED_PREFIX', timestamp: 1 });
      await runtime.appendMessage({ role: 'user', content: 'KEPT_TAIL', timestamp: 2 });
      await runtime.compact();
      const projected = (await runtime.readEntries()).entries.findLast((entry) => entry.type === 'compaction');
      expect(projected).toMatchObject({ type: 'compaction', retainedTail: [] });
      const marker = {
        role: 'custom' as const,
        customType: 'checkpoint',
        content: 'UNCHANGED',
        display: false,
        details: { checkpoint: { id: 'c1' } },
        timestamp: 3,
      };
      await runtime.appendMessage(marker);
      const replaced = await runtime.appendMessage({ ...marker, content: 'REPLACED' });
      const omitted = await runtime.appendMessage({ ...marker, content: 'OMITTED' });
      // Write real Durable edits, not compatibility transcript entries.
      await (
        await runtime.lane.submit(
          {
            type: 'write',
            entry: {
              kind: 'fixture.edits',
              edits: [
                {
                  target: Number(replaced) as import('@agimon-ai/po-agent').EntryId,
                  action: 'replace',
                  messages: [{ role: 'user', content: 'EDITED', timestamp: 4 }],
                },
                { target: Number(omitted) as import('@agimon-ai/po-agent').EntryId, action: 'omit' },
              ],
            },
          },
          BACKGROUND_CONTEXT,
        )
      ).wait(BACKGROUND_CONTEXT);
      const native = await runtime.lane.context(BACKGROUND_CONTEXT);
      const snapshot = await runtime.getContextMessages();
      const expected = native.messages.map((message) =>
        JSON.stringify(message).includes('UNCHANGED') ? marker : message,
      );
      expect(snapshot).toEqual(expected);
      expect(JSON.stringify(snapshot)).toContain('SUMMARY');
      expect(JSON.stringify(snapshot)).toContain('KEPT_TAIL');
      for (const dropped of ['DROPPED_PREFIX', 'REPLACED', 'OMITTED'])
        expect(JSON.stringify(snapshot)).not.toContain(dropped);
      expect(JSON.stringify(snapshot)).toContain('EDITED');
      expect(transformContext).not.toHaveBeenCalled();
      const custom = snapshot.find((message) => message.role === 'custom');
      if (custom?.role !== 'custom') throw new Error('Missing custom marker');
      (custom.details as { checkpoint: { id: string } }).checkpoint.id = 'mutated';
      expect(await runtime.getContextMessages()).toEqual(expected);
    } finally {
      await runtime.dispose();
    }
    await expect(runtime.getContextMessages()).rejects.toThrow('context is unavailable');
  });

  it('preserves canonical error exclusions and tool-result ordering/synthesis in readonly context', async () => {
    const { runtime } = await setup();
    try {
      const assistant = await response(
        [
          { type: 'toolCall', id: 'first', name: 'fixture', arguments: {} },
          { type: 'toolCall', id: 'missing', name: 'fixture', arguments: {} },
        ],
        'toolUse',
      ).result();
      for (const stopReason of ['error', 'aborted', 'deferred'] as const) {
        await runtime.appendMessage({ ...assistant, content: [{ type: 'text', text: stopReason }], stopReason });
      }
      await runtime.appendMessage(assistant);
      await runtime.appendMessage({ role: 'user', content: 'later user', timestamp: 2 });
      await runtime.appendMessage({
        role: 'toolResult',
        toolCallId: 'orphan',
        toolName: 'fixture',
        content: [],
        isError: false,
        timestamp: 3,
      });
      await runtime.appendMessage({
        role: 'toolResult',
        toolCallId: 'first',
        toolName: 'fixture',
        content: [{ type: 'text', text: 'result' }],
        isError: false,
        timestamp: 4,
      });
      const native = await runtime.lane.context(BACKGROUND_CONTEXT);
      expect(await runtime.getContextMessages()).toEqual(native.messages);
      expect(native.messages.map((message) => message.role)).toEqual(['assistant', 'toolResult', 'toolResult', 'user']);
      expect(native.messages[1]).toMatchObject({ toolCallId: 'first' });
      expect(native.messages[2]).toMatchObject({
        toolCallId: 'missing',
        isError: true,
        details: { reason: 'missing_result' },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps latest edits from dropped older head markers in the canonical snapshot', async () => {
    const { runtime } = await setup();
    try {
      const retained = Number(
        await runtime.appendMessage({ role: 'user', content: 'original', timestamp: 1 }),
      ) as import('@agimon-ai/po-agent').EntryId;
      const write = async (entry: SubmissionDraft & { type: 'write' }) =>
        (await runtime.lane.submit(entry, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      await write({
        type: 'write',
        entry: {
          kind: 'fixture.older-head',
          head: retained,
          edits: [
            { target: retained, action: 'replace', messages: [{ role: 'user', content: 'older edit', timestamp: 2 }] },
          ],
        },
      });
      await write({
        type: 'write',
        entry: {
          kind: 'fixture.latest-head',
          head: retained,
          model: [{ role: 'user', content: 'summary', timestamp: 3 }],
        },
      });
      const native = await runtime.lane.context(BACKGROUND_CONTEXT);
      expect(native.entries.some((entry) => entry.kind === 'fixture.older-head')).toBe(false);
      expect(await runtime.getContextMessages()).toEqual(native.messages);
      expect(JSON.stringify(native.messages)).toContain('older edit');
      await write({
        type: 'write',
        entry: {
          kind: 'fixture.latest-edit',
          edits: [
            { target: retained, action: 'replace', messages: [{ role: 'user', content: 'latest edit', timestamp: 4 }] },
          ],
        },
      });
      expect(await runtime.getContextMessages()).toEqual((await runtime.lane.context(BACKGROUND_CONTEXT)).messages);
      expect(JSON.stringify(await runtime.getContextMessages())).toContain('latest edit');
      expect(JSON.stringify(await runtime.getContextMessages())).not.toContain('older edit');
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses canonical context after the storage owner is quarantined', async () => {
    const { runtime } = await setup();
    try {
      vi.spyOn(runtime.lane, 'submit').mockRejectedValueOnce(Object.assign(new Error('disk failure'), { code: 'EIO' }));
      await expect(runtime.appendMessage({ role: 'user', content: 'write', timestamp: 1 })).rejects.toThrow(
        'disk failure',
      );
      expect(runtime.storageQuarantined).toBe(true);
      await expect(runtime.getContextMessages()).rejects.toThrow('context is unavailable');
    } finally {
      await expect(runtime.dispose()).rejects.toThrow('Direct harness cleanup failed');
    }
  });

  it.each(['disposed', 'quarantined'] as const)(
    'rejects a %s lifecycle race during canonical context capture',
    async (state) => {
      const { runtime } = await setup();
      await runtime.appendMessage({ role: 'user', content: 'before race', timestamp: 1 });
      const capture = runtime.lane.context.bind(runtime.lane);
      vi.spyOn(runtime.lane, 'context').mockImplementationOnce(async (ctx) => {
        const view = await capture(ctx);
        if (state === 'disposed') await runtime.dispose();
        else {
          vi.spyOn(runtime.lane, 'submit').mockRejectedValueOnce(
            Object.assign(new Error('disk failure'), { code: 'EIO' }),
          );
          await expect(runtime.appendMessage({ role: 'user', content: 'write', timestamp: 2 })).rejects.toThrow(
            'disk failure',
          );
        }
        return view;
      });
      try {
        await expect(runtime.getContextMessages()).rejects.toThrow('context is unavailable');
      } finally {
        if (state === 'quarantined') await expect(runtime.dispose()).rejects.toThrow('Direct harness cleanup failed');
        else await runtime.dispose();
      }
    },
  );

  it('reads stats, state, context and usage without scanning history', async () => {
    const onStatsScan = vi.fn(() => {
      throw new Error('unexpected stats scan');
    });
    const onFullHistoryRead = vi.fn();
    const { runtime, models, storage } = await setup({ onStatsScan, onFullHistoryRead });
    try {
      await runtime.appendMessage({ role: 'user', content: 'kept', timestamp: 1 });
      await runtime.appendMessage(await response([]).result());
      const expected = await statsFromHistory(runtime, models);
      onFullHistoryRead.mockClear();
      const scan = vi.spyOn(runtime.lane, 'entries').mockRejectedValue(new Error('history unavailable'));
      const storageScan = vi.spyOn(storage, 'scanEntries');
      for (let index = 0; index < 2; index++) {
        expect(await runtime.getSessionStats()).toEqual(expected);
        expect(await runtime.readState()).toMatchObject({ messageCount: expected.messageCount });
        expect(await runtime.getContextUsage()).toEqual(expected.contextUsage);
        expect(await runtime.getSessionUsage!()).toEqual({ toolCount: 0 });
      }
      expect(scan).not.toHaveBeenCalled();
      expect(storageScan).not.toHaveBeenCalled();
      expect(onStatsScan).not.toHaveBeenCalled();
      expect(onFullHistoryRead).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('reads detached null and validated custom snapshots without history reconstruction', async () => {
    const { runtime } = await setup();
    const validator = { schemaId: 'fixture.v1', accepts: (data: unknown) => data === null };
    try {
      expect(await runtime.customSnapshot('fixture', validator)).toEqual({ available: true });
      const id = await runtime.appendCustomEntry('fixture', null);
      await runtime.appendCustomEntry('fixture', { rejected: true });
      const scan = vi.spyOn(runtime.lane, 'entries');
      const accepted = await runtime.customSnapshot('fixture', validator);
      expect(accepted).toMatchObject({ available: true, entry: { id, data: null } });
      accepted.entry!.data = 'mutated';
      expect(await runtime.customSnapshot('fixture', validator)).toMatchObject({ entry: { id, data: null } });
      const latest = await runtime.readCustomSnapshots();
      expect(latest).toEqual([expect.objectContaining({ customType: 'fixture', data: { rejected: true } })]);
      latest[0]!.data = null;
      expect(await runtime.readCustomSnapshots()).toEqual([
        expect.objectContaining({ customType: 'fixture', data: { rejected: true } }),
      ]);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('commits auxiliary usage entries and the native ledger atomically', async () => {
    const { runtime, storage } = await setup();
    try {
      const commit = vi.spyOn(storage, 'commit');
      const id = await runtime.recordUsage(usage);
      // One commit call stores all its batches or none, so its writes count as one atomic batch.
      const batches = commit.mock.calls.map(([writes]) => writes.flat());
      const entryBatch = batches.filter((writes) =>
        writes.some(
          (write) => write.type === 'entry' && String(write.value.id) === id && write.value.kind === 'po.usage',
        ),
      );
      expect(entryBatch).toHaveLength(1);
      const changedKinds = await Promise.all(
        entryBatch[0]!.map(async (write) => {
          if (write.type === 'document.create') return write.record.kind;
          if (write.type === 'document.change')
            return (await storage.document(write.id, 'current', BACKGROUND_CONTEXT))?.record.kind;
          return undefined;
        }),
      );
      expect(changedKinds).toContain(UsageDoc.definition.kind);
      expect(await runtime.harness.snapshot(UsageDoc, runtime.lane.id, BACKGROUND_CONTEXT)).toMatchObject({
        models: { 'po/auxiliary': usage },
      });
      expect(await runtime.getSessionUsage!()).toEqual({
        toolCount: 0,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
        costUsd: 0,
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('reports exclusive durable usage without double counting reads, tool ids or child lanes', async () => {
    const { runtime } = await setup();
    try {
      expect(await runtime.getSessionUsage!()).toEqual({ toolCount: 0 });
      const assistant = await response(
        [{ type: 'toolCall', id: 'same-call', name: 'fixture', arguments: {} }],
        'toolUse',
      ).result();
      await runtime.appendMessage(assistant);
      await runtime.appendMessage(assistant);
      await runtime.recordUsage({ ...usage, input: 7, totalTokens: 8, cost: { ...usage.cost, total: 0.25 } });
      await runtime.harness.commit(async (tx) => {
        const child = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        (await tx.doc(SubagentsDoc)).retired.push(child.id);
        const ledger = await tx.doc(UsageDoc, child.id);
        ledger.models.fixture = { ...usage, input: 999, totalTokens: 1000 };
      }, BACKGROUND_CONTEXT);
      const expected = {
        tokens: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, total: 8 },
        costUsd: 0.25,
        toolCount: 1,
      };
      expect(await runtime.getSessionUsage!()).toEqual(expected);
      expect(await runtime.getSessionUsage!()).toEqual(expected);
      expect(await runtime.getSessionStats()).toMatchObject({ toolCalls: 2 });
      expect(await runtime.getSessionUsage!()).toEqual(expected);
      const snapshot = vi.spyOn(runtime.harness, 'snapshot');
      snapshot.mockResolvedValueOnce({
        ...UsageDoc.definition.initial(),
        models: { fixture: { ...usage, cost: null } },
      });
      expect(await runtime.getSessionUsage!()).toEqual({
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
        toolCount: 1,
      });
      snapshot.mockRestore();
    } finally {
      await runtime.dispose();
    }
  });

  it('reports latest context occupancy with durable stats, without counting output or older turns', async () => {
    const { runtime, models } = await setup();
    try {
      expect(await runtime.getSessionStats()).toMatchObject({
        contextUsage: { tokens: null, contextWindow: model.contextWindow, percent: null },
      });
      for (const input of [50_000, 100]) {
        await runtime.appendMessage({
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: 'stop',
          usage: { ...usage, input, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: input + 60 },
        });
      }
      expect(await runtime.getSessionStats()).toMatchObject({
        contextUsage: { tokens: 140, contextWindow: model.contextWindow, percent: 0 },
      });
      await runtime.harness.commit(
        (tx) =>
          tx.appendEntry(runtime.lane.id, {
            kind: 'po.entry',
            data: { type: 'message', message: { role: 'assistant', content: [], timestamp: 3 } },
          }),
        BACKGROUND_CONTEXT,
      );
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      expect((await runtime.getSessionStats()).contextUsage?.tokens).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });

  it('uses the active bridge window for both usage and statistics, isolated by lane and model', async () => {
    const { runtime, models } = await setup();
    const selected = { ...model, provider: 'antigravity-bridge', contextWindow: 200_000 };
    const lookup = vi.spyOn(models, 'getModel').mockReturnValue(selected);
    const other = await setup();
    vi.spyOn(other.models, 'getModel').mockReturnValue(selected);
    try {
      const reported = { ...usage, totalTokens: 148_044, contextWindow: 512_000 };
      await runtime.appendMessage({
        ...(await response([]).result()),
        provider: selected.provider,
        model: selected.id,
        usage: reported,
      });
      const expected = { tokens: 148_044, contextWindow: 512_000, contextWindowSource: 'runtime', percent: 29 };
      expect(await runtime.getContextUsage()).toEqual(expected);
      expect((await runtime.getSessionStats()).contextUsage).toEqual({
        tokens: 148_044,
        contextWindow: 512_000,
        percent: 29,
      });
      expect((await other.runtime.getContextUsage())?.contextWindow).toBe(200_000);
      lookup.mockReturnValue({ ...selected, id: 'other' });
      expect((await runtime.getContextUsage())?.contextWindow).toBe(200_000);
    } finally {
      await Promise.all([runtime.dispose(), other.runtime.dispose()]);
    }
  });

  it('reports Antigravity occupancy independently of billed usage', async () => {
    const { runtime, models } = await setup();
    vi.spyOn(models, 'getModel').mockReturnValue({ ...model, contextWindow: 200_000 });
    const assistant = { ...(await response([]).result()), provider: 'antigravity-bridge' };
    const empty = { ...usage, input: 0, output: 0, totalTokens: 0 };
    const billed = {
      ...usage,
      input: 180_000,
      cacheRead: 300_000,
      totalTokens: 130_000,
      cost: { ...usage.cost, total: 2 },
    };
    try {
      for (const [stopReason, reported, tokens, percent] of [
        ['toolUse', { ...empty, totalTokens: 120_000 }, 120_000, 60],
        ['stop', billed, 130_000, 65],
        ['stop', empty, null, null],
        ['stop', { ...empty, input: -1, totalTokens: -1 }, null, null],
      ] as const) {
        await runtime.appendMessage({ ...assistant, stopReason, usage: reported });
        // Imported messages do not write the ledger; seed the billed response separately.
        if (reported === billed) {
          await runtime.harness.commit(async (tx) => {
            (await tx.doc(UsageDoc, runtime.lane.id)).models['antigravity-bridge/default'] = billed;
          }, BACKGROUND_CONTEXT);
        }
        const expected = { tokens, contextWindow: 200_000, percent };
        expect(await runtime.getContextUsage()).toEqual(expected);
        expect(await runtime.getSessionStats()).toMatchObject({
          contextUsage: expected,
          cost: tokens === 120_000 ? 0 : 2,
        });
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('matches full-history stats across paged appends, composite IDs, images and compaction', async () => {
    const { runtime, models } = await setup({
      beforeCompaction: () => ({ compaction: { summary: 'stats summary', tokensBefore: 0, retainedTail: [] } }),
    });
    const scan = vi.spyOn(runtime.lane, 'entries');
    try {
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      const assistant = await response(
        [{ type: 'toolCall', id: 'stats-call', name: 'fixture', arguments: {} }],
        'toolUse',
      ).result();
      await runtime.harness.commit(
        (tx) =>
          tx.appendEntry(runtime.lane.id, {
            kind: 'fixture.stats',
            model: [
              { role: 'user', content: 'first', timestamp: 1 },
              assistant,
              { ...assistant, content: [{ type: 'toolCall', id: 'stats-call-two', name: 'fixture', arguments: {} }] },
            ],
          }),
        BACKGROUND_CONTEXT,
      );
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      scan.mockClear();
      const unchanged = await runtime.getSessionStats();
      expect(unchanged).toMatchObject({ messageCount: 3, assistantMessages: 2, toolCalls: 2 });
      expect(scan).not.toHaveBeenCalled();
      unchanged.messageCount = -1;
      unchanged.contextUsage!.tokens = -1;
      await runtime.harness.commit(async (tx) => {
        for (let index = 0; index < 257; index++)
          await tx.appendEntry(runtime.lane.id, { kind: 'fixture.metadata', data: { index } });
      }, BACKGROUND_CONTEXT);
      const image = {
        type: 'image' as const,
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
        mimeType: 'image/png',
      };
      await runtime.appendMessage({ role: 'user', content: [image], timestamp: 2 });
      await runtime.appendMessage({
        role: 'custom',
        customType: 'stats',
        content: [image],
        display: false,
        timestamp: 3,
      });
      await runtime.appendMessage({
        role: 'toolResult',
        toolCallId: 'stats-call',
        toolName: 'fixture',
        content: [image],
        isError: false,
        timestamp: 4,
      });
      const expected = await statsFromHistory(runtime, models);
      scan.mockClear();
      expect(await runtime.getSessionStats()).toEqual(expected);
      expect(scan).not.toHaveBeenCalled();
      await runtime.compact();
      expect((await runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(true);
      expect((await runtime.getContextUsage())?.tokens).toBeNull();
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      // Neither ledgers nor model windows are cached, even without another transcript append.
      await runtime.harness.commit(async (tx) => {
        (await tx.doc(UsageDoc, runtime.lane.id)).models['fixture/auxiliary'] = {
          ...usage,
          cost: { ...usage.cost, total: 2 },
        };
      }, BACKGROUND_CONTEXT);
      const getModel = vi.spyOn(models, 'getModel').mockReturnValue({ ...model, contextWindow: 1_000 });
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      getModel.mockReturnValue(undefined);
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      expect((await runtime.readState()).messageCount).toBe((await statsFromHistory(runtime, models)).messageCount);
      getModel.mockRestore();
    } finally {
      await runtime.dispose();
    }
  });

  it('rebuilds full-history stats after fork navigation, empty navigation and reload', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    let { runtime, models } = await setup({ durableStorage: storage });
    try {
      const target = await runtime.appendMessage({ role: 'user', content: 'kept', timestamp: 1 });
      await runtime.appendMessage(await response([]).result());
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      await runtime.navigateTree(target, { summary: 'branch summary' });
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      expect((await runtime.getSessionStats()).assistantMessages).toBe(0);
      await runtime.navigateTree(null);
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      expect((await runtime.getSessionStats()).messageCount).toBe(0);
      await runtime.appendMessage({ role: 'user', content: 'reloaded', timestamp: 2 });
      await runtime.appendMessage(await response([]).result());
      expect(await runtime.getSessionStats()).toEqual(await statsFromHistory(runtime, models));
      await runtime.dispose();
      ({ runtime, models } = await setup({ durableStorage: storage }));
      const scan = vi.spyOn(runtime.lane, 'entries');
      const expected = await statsFromHistory(runtime, models);
      scan.mockClear();
      expect(await runtime.getSessionStats()).toEqual(expected);
      expect(scan).not.toHaveBeenCalled();
      expect((await runtime.getSessionStats()).messageCount).toBe(2);
    } finally {
      await runtime.dispose();
      close.mockRestore();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });

  it.each(['content', 'usage'] as const)(
    'keeps malformed assistant %s durable but exposes incomplete counters',
    async (malformed) => {
      const { runtime } = await setup();
      try {
        await runtime.recordUsage({ ...usage, input: 7, totalTokens: 8 });
        const message = {
          role: 'assistant',
          content: null,
          timestamp: 2,
          ...(malformed === 'usage' ? { usage: null } : {}),
        };
        await runtime.harness.commit(
          (tx) =>
            tx.appendEntry(runtime.lane.id, {
              kind: 'po.entry',
              data: { type: 'message', message },
            }),
          BACKGROUND_CONTEXT,
        );
        expect((await runtime.readEntries()).entries).toContainEqual(expect.objectContaining({ message }));
        const scan = vi.spyOn(runtime.lane, 'entries');
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(runtime.getSessionStats()).rejects.toThrow(/unavailable/);
          expect(await runtime.readState()).not.toHaveProperty('messageCount');
          expect(await runtime.getSessionUsage!()).toEqual({
            tokens: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, total: 8 },
            costUsd: 0,
          });
          expect(await runtime.getContextUsage()).toEqual({
            tokens: null,
            contextWindow: model.contextWindow,
            percent: null,
          });
        }
        expect(scan).not.toHaveBeenCalled();
        expect(runtime.storageQuarantined).toBe(false);
        await runtime.appendCustomEntry('still-writable', {});
      } finally {
        await runtime.dispose();
      }
    },
  );

  it.each(['append', 'navigation'] as const)(
    'keeps newer stats intact when an overlapping read finishes after %s',
    async (change) => {
      const { runtime, models } = await setup();
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const captured = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let late: ReturnType<typeof runtime.getSessionStats> | undefined;
      try {
        const target = await runtime.appendMessage({ role: 'user', content: 'kept', timestamp: 1 });
        await runtime.getSessionStats();
        await runtime.appendMessage(await response([]).result());
        const readAgent = runtime.lane.agent.bind(runtime.lane);
        vi.spyOn(runtime.lane, 'agent').mockImplementationOnce(async (...args) => {
          const page = await readAgent(...args);
          entered();
          await gate;
          return page;
        });
        late = runtime.getSessionStats();
        await captured;
        if (change === 'navigation') {
          await runtime.navigateTree(target);
          await runtime.lane.configure(
            { model: { provider: model.provider, modelId: 'unavailable-after-navigation' } },
            BACKGROUND_CONTEXT,
          );
        }
        await runtime.appendMessage({ role: 'user', content: 'new tail', timestamp: 2 });
        const expected = await statsFromHistory(runtime, models);
        expect(await runtime.getSessionStats()).toEqual(expected);
        release();
        const completed = await late;
        expect(completed).toMatchObject({ messageCount: 2, assistantMessages: 1 });
        expect(completed.contextUsage).toMatchObject({ tokens: 1 });
        const currentScan = vi.spyOn(runtime.lane, 'entries');
        currentScan.mockClear();
        expect(await runtime.getSessionStats()).toEqual(expected);
        expect(currentScan).not.toHaveBeenCalled();
      } finally {
        release();
        try {
          await late;
        } finally {
          await runtime.dispose();
        }
      }
    },
  );

  it.each(['missing', 'declined', 'undefined'] as const)(
    'fails switch compaction without fallback for a %s hook',
    async (mode) => {
      const { runtime, models } = await setup({
        beforeCompaction: mode === 'missing' ? undefined : () => (mode === 'declined' ? { decline: true } : undefined),
      });
      const fallback = vi.fn();
      Object.assign(models, { completeSimple: fallback });
      try {
        await runtime.appendMessage({ role: 'user', content: 'only', timestamp: 1 });
        runtime.reserveSettingsSwitch!('first');
        const empty = await runtime.admitCompact('[po-settings-switch]', { switchOperationId: 'first' });
        if (empty.status !== 'accepted') throw new Error('Expected native cut selection');
        await expect(empty.settled).resolves.toEqual({ status: 'nothing_to_compact' });
        await runtime.appendMessage({ role: 'user', content: 'latest', timestamp: 2 });
        const attempted = await runtime.admitCompact('[po-settings-switch]', { switchOperationId: 'first' });
        if (attempted.status !== 'accepted') throw new Error('Expected switch task');
        await expect(attempted.settled).resolves.toMatchObject({ status: 'failed' });
        expect(fallback).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    },
  );

  it.each(['completed', 'cancelled', 'superseded'] as const)(
    'resumes the same prompt after a %s switch at the first finished tool round',
    async (outcome) => {
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish!: () => void;
      const work = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const execute = vi.fn(async () => {
        await work;
        return { content: [{ type: 'text' as const, text: 'saved result' }] };
      });
      const { runtime, streamSimple } = await setup(
        {
          tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }],
          beforeCompaction: async (_event, ctx) => {
            started();
            if (outcome === 'cancelled') {
              await new Promise<void>((resolve) =>
                ctx?.abortSignal?.addEventListener('abort', () => resolve(), { once: true }),
              );
              return undefined;
            }
            return { compaction: { summary: 'switch checkpoint', tokensBefore: 10, retainedTail: [] } };
          },
        },
        [response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'), response([])],
      );
      try {
        await runtime.appendMessage({ role: 'user', content: 'prior context', timestamp: 1 });
        const run = runtime.prompt('tools');
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        const reservation = runtime.reserveSettingsSwitch!('mid-run');
        const waiting = reservation.waitForIdle(AbortSignal.timeout(3000));
        finish();
        await waiting;
        expect(streamSimple).toHaveBeenCalledOnce();
        const admission = await runtime.admitCompact('[po-settings-switch]', {
          switchOperationId: 'mid-run',
          beginSummaryCommit: () => outcome !== 'superseded',
        });
        if (admission.status !== 'accepted') throw new Error('Expected a switch task');
        await entered;
        if (outcome === 'cancelled') await runtime.abort(admission.taskId);
        await expect(admission.settled).resolves.toMatchObject({
          status: outcome === 'superseded' ? 'cancelled' : outcome,
        });
        expect(streamSimple).toHaveBeenCalledOnce();
        if (outcome === 'completed') await runtime.setThinkingLevel('low');
        reservation.release(outcome === 'completed');
        await run;
        expect(execute).toHaveBeenCalledOnce();
        expect(streamSimple).toHaveBeenCalledTimes(2);
        const next = JSON.stringify(streamSimple.mock.calls[1]![1]);
        expect(next.includes('switch checkpoint')).toBe(outcome === 'completed');
        expect(next).toContain('saved result');
      } finally {
        finish();
        await runtime.dispose();
      }
    },
  );

  it('rejects late switch summaries at placement, even on a repeated target', async () => {
    const { runtime } = await setup({
      beforeCompaction: () => ({ compaction: { summary: 'late checkpoint', tokensBefore: 10, retainedTail: [] } }),
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'old', timestamp: 1 });
      await runtime.appendMessage({ role: 'user', content: 'latest', timestamp: 2 });
      const reservation = runtime.reserveSettingsSwitch!('first');
      await reservation.waitForIdle(new AbortController().signal);
      for (const current of [false, true]) {
        const beginSummaryCommit = vi.fn(() => current);
        const admission = await runtime.admitCompact('[po-settings-switch]', {
          switchOperationId: 'first',
          beginSummaryCommit,
          summaryAttempt: String(current),
        });
        if (admission.status !== 'accepted') throw new Error('Expected switch task');
        const result = await admission.settled;
        expect(beginSummaryCommit).toHaveBeenCalledOnce();
        expect(await runtime.switchCheckpoint!('false')).toBeUndefined();
        if (result.status === 'completed') expect(await runtime.switchCheckpoint!('true')).toBe(result.entryId);
        expect(result.status === 'completed').toBe(current);
        expect(JSON.stringify((await runtime.readEntries()).entries).includes('late checkpoint')).toBe(current);
      }
      reservation.release(true);
    } finally {
      await runtime.dispose();
    }
  });

  it('holds queued prompts past checkpoint placement and failure until a successful settings switch', async () => {
    const { runtime, streamSimple } = await setup({
      beforeCompaction: () => ({ compaction: { summary: 'checkpoint', tokensBefore: 10, retainedTail: [] } }),
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'old', timestamp: 1 });
      await runtime.appendMessage({ role: 'user', content: 'latest', timestamp: 2 });
      const reservation = runtime.reserveSettingsSwitch!('first');
      expect(() => runtime.reserveSettingsSwitch!('other')).toThrow();
      await expect(runtime.admitCompact('[po-settings-switch]', { commandId: 'first' })).rejects.toThrow('Reserved');
      await expect(runtime.compact('[po-settings-switch]')).rejects.toThrow('Reserved');
      await runtime.followUp('held');
      await reservation.waitForIdle(new AbortController().signal);
      await expect(runtime.admitCompact()).rejects.toThrow(/already running/);
      const admission = await runtime.admitCompact('[po-settings-switch]', { switchOperationId: 'first' });
      if (admission.status !== 'accepted') throw new Error('Expected switch task');
      await expect(admission.settled).resolves.toMatchObject({ status: 'completed' });
      reservation.release(false);
      await runtime.resumeQueue();
      const retry = runtime.reserveSettingsSwitch!('retry');
      await retry.waitForIdle(new AbortController().signal);
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ text: 'held' }]);
      expect(streamSimple).not.toHaveBeenCalled();
      retry.release(true);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    } finally {
      await runtime.dispose();
    }
  });

  it('fences a staged checkpoint through switch handoff and failure', async () => {
    const { runtime, streamSimple } = await setup();
    const registration = runtime.registerCheckpointBoundary!(async () => {});
    try {
      const staged = { role: 'user' as const, content: 'staged checkpoint', timestamp: 1 };
      const first = runtime.reserveSettingsSwitch!('first');
      expect(await registration.appendMessage(staged)).toBeUndefined();
      const prompt = await runtime.submitPrompt('waiting');
      const next = first.handoff!('next');
      first.release(true);
      await next.waitForIdle(new AbortController().signal);
      expect((await runtime.readLifecycle()).holdReason).toBe('switch_pending');
      next.release(false);
      expect(await registration.appendMessage(staged)).toBeUndefined();
      expect(streamSimple).not.toHaveBeenCalled();
      runtime.reserveSettingsSwitch!('retry').release(true);
      await prompt.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('holds a phone send between laptop picks and rejects confirmation after switching back', async () => {
    const { runtime, models, streamSimple } = await setup();
    const other = { ...model, id: 'other' };
    const catalog = [model, other];
    Object.assign(models, {
      getModels: () => catalog,
      getAvailable: async () => catalog,
      getModel: (provider: string, id: string) => catalog.find((m) => m.provider === provider && m.id === id),
    });
    const coordinator = createSessionSwitch({
      session: 'demo',
      source: async () => ({ branch: 'main', revision: 1, settings: 'test' }),
      reserve: (id) => runtime.reserveSettingsSwitch!(id),
      compact: async () => undefined,
      checkpointCurrent: async () => true,
      save: async () => {},
      applying: async (_id, apply) => apply(),
      applicationId: () => undefined,
      report: (error) => {
        throw error;
      },
    });
    runtime.settingsSwitch = coordinator.service;
    const server = createPoProtocolServer<{ id: string }>({ name: 'test' });
    const clear = serveAgentSessions(server, {
      resolve: (sessionId) => ({
        generation: 1,
        permitted: () => true,
        options: { runtime, sessionId, sessionName: 'test', cwd: '/tmp' },
      }),
    });
    const device = (id: string) =>
      createPoProtocolClient({
        openLink: async () => {
          const [down, up] = memoryLinkPair();
          server.accept(down, { id });
          return up;
        },
      });
    const a = device('phone');
    const b = device('laptop');
    try {
      await Promise.all([a.connect(), b.connect()]);
      const params = { sessionId: 'demo' };
      const phone = await a.get(PoSessionSwitchContract, params);
      const laptop = await b.get(PoSessionSwitchContract, params);
      const pick = async (id: string) => {
        await laptop.setModelSettings({ model: { provider: model.provider, id }, requestId: id });
        await vi.waitFor(async () => {
          expect(coordinator.service.current()?.phase).toBe('complete');
          expect((await runtime.readAgentSelection()).model?.id).toBe(id);
        });
      };
      const original = await phone.revisions();
      await pick(other.id);
      await phone.prompt({ text: 'between picks', waitFor: 'accepted', displayedRevisions: original });
      const { queue } = await runtime.readLifecycle();
      expect(queue).toMatchObject([{ text: 'between picks', settingsMismatch: true, displayedRevisions: original }]);
      const id = queue[0]!.id;
      const first = await phone.revisions();
      await pick(model.id);
      await expect(phone.confirmQueued({ id, displayedRevisions: first })).rejects.toThrow('Settings changed again');
      expect((await runtime.readLifecycle()).queue).toMatchObject([{ id, settingsMismatch: true }]);
      expect(streamSimple).not.toHaveBeenCalled();
      await phone.confirmQueued({ id, displayedRevisions: await phone.revisions() });
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    } finally {
      a.dispose();
      b.dispose();
      clear();
      await server.close();
      await coordinator.close();
      await runtime.dispose();
    }
  });

  it('holds stale idle sends, rechecks confirmation on dispatch and rejects stale promotion', async () => {
    const { runtime, streamSimple } = await setup();
    let revision = 1;
    runtime.settingsSwitch = { cancel: vi.fn(), revisions: () => ({ model: revision }) } as unknown as NonNullable<
      typeof runtime.settingsSwitch
    >;
    try {
      const prompt = await runtime.submitPrompt('stale', undefined, undefined, undefined, undefined, {});
      const { queue } = await runtime.readLifecycle();
      expect(queue).toMatchObject([{ text: 'stale', settingsMismatch: true, displayedRevisions: {} }]);
      const id = queue[0]!.id;
      expect(await runtime.promoteQueued(id, undefined, { model: 1 })).toBe('target_changed');
      const switchGate = runtime.reserveSettingsSwitch!('second');
      await runtime.confirmQueued!(id, { model: 1 });
      revision++;
      switchGate.release(true);
      await runtime.recover();
      expect((await runtime.readLifecycle()).queue).toMatchObject([
        { settingsMismatch: true, displayedRevisions: { model: 1 } },
      ]);
      await expect(runtime.confirmQueued!(id, { model: 1 })).rejects.toThrow();
      expect(streamSimple).not.toHaveBeenCalled();
      await runtime.confirmQueued!(id, { model: 2 });
      await prompt.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['steer', 'followUp'] as const)(
    'parks native %s through a tool-boundary handoff and rechecks the display before placement',
    async (delivery) => {
      let finish!: () => void;
      const work = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const execute = vi.fn(async () => {
        await work;
        return { content: [{ type: 'text' as const, text: 'done' }] };
      });
      const { runtime, streamSimple } = await setup(
        {
          resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
          tools: [{ name: 'fixture', description: 'fixture', parameters: Type.Object({}), execute }],
        },
        [
          response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'),
          response([]),
          response([]),
        ],
      );
      let revision = 1;
      runtime.settingsSwitch = { cancel: vi.fn(), revisions: () => ({ model: revision }) } as unknown as NonNullable<
        typeof runtime.settingsSwitch
      >;
      try {
        const run = runtime.prompt('tools');
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        const actor = { kind: 'host' } as const;
        const prompt =
          delivery === 'steer'
            ? await runtime.submitPrompt('native follow-up', undefined, 'steer', undefined, actor, { model: 1 })
            : await runtime.followUp('native follow-up', undefined, actor, { model: 1 });
        const first = runtime.reserveSettingsSwitch!('first');
        finish();
        await first.waitForIdle(AbortSignal.timeout(3000));
        const second = first.handoff!('next');
        first.release(true);
        await second.waitForIdle(AbortSignal.timeout(3000));
        expect(streamSimple).toHaveBeenCalledOnce();
        revision++;
        second.release(true);
        await run;
        expect(JSON.stringify(streamSimple.mock.calls[1]![1])).not.toContain('native follow-up');
        const { queue } = await runtime.readLifecycle();
        expect(queue).toMatchObject([{ text: 'native follow-up', settingsMismatch: true }]);
        await runtime.confirmQueued!(queue[0]!.id, { model: 2 });
        await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(3));
        if ('settled' in prompt) await prompt.settled;
        expect(JSON.stringify(streamSimple.mock.calls[2]![1])).toContain('[author: u-111111111111]');
        expect(JSON.stringify(streamSimple.mock.calls[2]![1])).toContain('native follow-up');
      } finally {
        finish();
        await runtime.dispose();
      }
    },
  );

  it('recovers the displayed revisions and allows a later matching message while a stale one waits', async () => {
    const storage = new MemoryStorage();
    const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const options = { durableStorage: storage, sessionId: 'display-restart' };
    let current = await setup(options);
    try {
      const gate = current.runtime.reserveSettingsSwitch!('before-restart');
      const { id } = await current.runtime.enqueueAutomatic('keep waiting', undefined, undefined, { model: 1 });
      gate.release(false);
      await current.runtime.dispose();
      current = await setup(options);
      const { runtime, streamSimple } = current;
      runtime.settingsSwitch = {
        cancel: vi.fn(),
        revisions: () => ({ model: 1, 'mode:plan': 1 }),
      } as unknown as NonNullable<typeof runtime.settingsSwitch>;
      await runtime.recover();
      await runtime.resumeQueue();
      await runtime.enqueueAutomatic('current', undefined, undefined, { 'mode:plan': 1, model: 1 });
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).not.toContain('keep waiting');
      expect((await runtime.readLifecycle()).queue).toMatchObject([
        { id, displayedRevisions: { model: 1 }, settingsMismatch: true },
      ]);
      expect(await runtime.removeQueued(id)).toBe('removed');
    } finally {
      close.mockRestore();
      await current.runtime.dispose();
    }
  });

  it('shows an acknowledged prompt through a failed switch and delivers it once after retry', async () => {
    const { runtime, streamSimple } = await setup();
    try {
      const reservation = runtime.reserveSettingsSwitch!('help-off');
      const prompt = await runtime.submitPrompt('waiting for Help off', undefined, 'steer');
      const { queue } = await runtime.readLifecycle();
      expect(queue).toMatchObject([{ text: 'waiting for Help off', disposition: 'pending' }]);
      reservation.release(false);
      expect((await runtime.readLifecycle()).queue).toEqual(queue);
      expect(streamSimple).not.toHaveBeenCalled();
      runtime.reserveSettingsSwitch!('retry').release(true);
      await prompt.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('waits for busy tools, allows cancellation and keeps prompts held through retry', async () => {
    const { runtime, streamSimple } = await setup();
    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      const running = runtime.runExternalOperation(() => work);
      await vi.waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('navigation'));
      const reservation = runtime.reserveSettingsSwitch!('busy');
      const abort = new AbortController();
      const waiting = reservation.waitForIdle(abort.signal);
      await runtime.enqueueAutomatic('later');
      abort.abort();
      await expect(waiting).rejects.toThrow();
      reservation.release(false);
      finish();
      await running;
      const retry = runtime.reserveSettingsSwitch!('retry');
      await retry.waitForIdle(new AbortController().signal);
      expect(streamSimple).not.toHaveBeenCalled();
      retry.release(true);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    } finally {
      finish();
      await runtime.dispose();
    }
  });

  it('cancels a blocked switch task by id without permanently pausing later inputs', async () => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { runtime, streamSimple } = await setup({
      beforeCompaction: async (_event, ctx) => {
        started();
        await new Promise<void>((resolve) =>
          ctx?.abortSignal?.addEventListener('abort', () => resolve(), { once: true }),
        );
        return undefined;
      },
    });
    try {
      await runtime.appendMessage({ role: 'user', content: 'old', timestamp: 1 });
      await runtime.appendMessage({ role: 'user', content: 'latest', timestamp: 2 });
      const reservation = runtime.reserveSettingsSwitch!('first');
      const admission = await runtime.admitCompact('[po-settings-switch]', { switchOperationId: 'first' });
      if (admission.status !== 'accepted') throw new Error('Expected switch task');
      await entered;
      await runtime.enqueueAutomatic('later');
      expect(streamSimple).not.toHaveBeenCalled();
      await runtime.abort(admission.taskId);
      await expect(admission.settled).resolves.toEqual({ status: 'cancelled' });
      reservation.release(false);
      expect((await runtime.readLifecycle()).paused).toBe(false);
      expect(streamSimple).not.toHaveBeenCalled();
      runtime.reserveSettingsSwitch!('retry').release(true);
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    } finally {
      await runtime.dispose();
    }
  });

  it('durably admits internal Goal kickoff before settings application returns without dispatching', async () => {
    const { runtime, streamSimple } = await setup();
    try {
      const reservation = runtime.reserveSettingsSwitch!('apply');
      await reservation.waitForIdle(new AbortController().signal);
      const kickoff = await runtime.submitInternalMessage('start Goal', 'steer', 'goal-kickoff');
      await kickoff.admitted;
      const receipt = await runtime.harness.commit(
        (tx) => tx.submissionByRequest(runtime.lane.id, 'goal-kickoff'),
        BACKGROUND_CONTEXT,
      );
      expect(receipt?.status).toBe('queued');
      expect(streamSimple).not.toHaveBeenCalled();
      reservation.release(true);
      await kickoff.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('admits Goal kickoff during application and cancels a pending switch on Stop', async () => {
    const { runtime, streamSimple } = await setup();
    const cancel = vi.fn();
    runtime.settingsSwitch = { cancel } as unknown as NonNullable<typeof runtime.settingsSwitch>;
    try {
      const reservation = runtime.reserveSettingsSwitch!('switch');
      await runtime.abort();
      expect(cancel).toHaveBeenCalledOnce();
      const kickoff = await runtime.admitMessage({ role: 'user', content: 'start', timestamp: 1 });
      expect(streamSimple).not.toHaveBeenCalled();
      reservation.release(true);
      await kickoff.settled;
      expect(streamSimple).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['failed', 'faulted', 'declined'] as const)(
    'does not report an older compaction as completed when the next compaction is %s',
    async (outcome) => {
      let first = true;
      const { runtime, models } = await setup({
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
        beforeCompaction: () => {
          if (first) return { compaction: { summary: 'older summary', tokensBefore: 10, retainedTail: [] } };
          if (outcome === 'declined') return { decline: true };
          return undefined;
        },
      });
      const completeSimple = vi.fn<Models['completeSimple']>(async () => {
        if (outcome === 'faulted') throw new Error('summary provider fault');
        return {
          ...(await response([]).result()),
          stopReason: 'error',
          errorMessage: 'prompt is too long',
        };
      });
      Object.assign(models, { completeSimple });
      const events: HarnessEvent[] = [];
      runtime.onEvent((event) => {
        events.push(event);
      });
      try {
        await runtime.appendMessage({ role: 'user', content: 'old context', timestamp: 1 });
        await runtime.appendMessage({ role: 'user', content: 'retained context', timestamp: 2 });
        await runtime.compact();
        const older = (await runtime.readEntries()).entries.findLast((entry) => entry.type === 'compaction');
        expect(older).toBeDefined();
        await vi.waitFor(() => expect(events.filter((event) => event.type === 'compaction_end')).toHaveLength(1));
        expect(events.find((event) => event.type === 'compaction_end')).toMatchObject({
          status: 'completed',
          entryId: older!.id,
        });
        first = false;
        await runtime.appendMessage({ role: 'user', content: 'new context', timestamp: 3 });
        if (outcome === 'declined') await runtime.compact();
        else {
          const reason = outcome === 'faulted' ? 'summary provider fault' : 'Summarization failed: prompt is too long';
          await expect(runtime.compact()).rejects.toMatchObject({
            message: `Compaction failed: ${reason}`,
            cause: { status: outcome, error: { message: reason } },
          });
        }
        await vi.waitFor(() => expect(events.filter((event) => event.type === 'compaction_end')).toHaveLength(2));
        const ends = events.filter((event) => event.type === 'compaction_end');
        expect((await runtime.readEntries()).entries.filter((entry) => entry.type === 'compaction')).toEqual([older]);
        expect.soft(ends[1]).toMatchObject({ status: outcome === 'declined' ? 'aborted' : 'failed', reason: 'manual' });
        expect.soft(ends[1]?.entryId).toBeUndefined();
        expect.soft(ends[0]?.error).toBeUndefined();
        if (outcome === 'declined') {
          expect(ends[1]?.error).toBeUndefined();
          expect(completeSimple).not.toHaveBeenCalled();
        } else {
          expect(ends[1]?.error).toBeInstanceOf(Error);
          expect(completeSimple).toHaveBeenCalledOnce();
        }
        first = true;
        await expect(runtime.compact()).resolves.toBeUndefined();
        expect((await runtime.readEntries()).entries.filter((entry) => entry.type === 'compaction')).toHaveLength(2);
      } finally {
        await runtime.dispose();
      }
    },
  );

  it.each(['Compaction task cannot resume after restart', ''])(
    'reports an orphaned compaction with reason %j and releases admission',
    async (reason) => {
      const { runtime } = await setup({
        beforeCompaction: () => ({ compaction: { summary: 'summary', tokensBefore: 10, retainedTail: [] } }),
      });
      const waitForTask = runtime.harness.waitForTask.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'waitForTask').mockImplementationOnce(async (...args) => {
        const receipt = await waitForTask(...args);
        return { ...receipt, memos: undefined, state: { status: 'terminal', outcome: { status: 'orphaned', reason } } };
      });
      try {
        await runtime.appendMessage({ role: 'user', content: 'old context', timestamp: 1 });
        await expect(runtime.compact()).rejects.toMatchObject({
          message: `Compaction failed: ${reason || 'orphaned'}`,
          cause: { status: 'orphaned', reason },
        });
        await runtime.appendMessage({ role: 'user', content: 'new context', timestamp: 2 });
        await expect(runtime.compact()).resolves.toBeUndefined();
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('reports empty compaction as aborted without an entry or error', async () => {
    const { runtime } = await setup();
    const events: HarnessEvent[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    try {
      await runtime.compact();
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'compaction_end')).toHaveLength(1));
      const ends = events.filter((event) => event.type === 'compaction_end');
      expect(ends[0]).toMatchObject({ status: 'aborted', reason: 'manual' });
      expect(ends[0]?.entryId).toBeUndefined();
      expect(ends[0]?.error).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it('prepares only restored manual prefix messages at the native cut', async () => {
    const checkpoint = {
      role: 'custom' as const,
      customType: 'fixture.checkpoint',
      content: 'checkpoint',
      display: false,
      timestamp: 1,
    };
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(() => ({
      compaction: { summary: 'summary', tokensBefore: 10, retainedTail: [] },
    }));
    const { runtime } = await setup({
      systemPrompt: 'private instructions',
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Human' }),
      beforeCompaction,
    });
    try {
      await runtime.appendMessage(checkpoint);
      await (
        await runtime.submitPrompt('question', undefined, undefined, undefined, { kind: 'host' })
      ).settled;
      const records = (await runtime.lane.entries({}, 256, undefined, BACKGROUND_CONTEXT)).items;
      expect(records.some((record) => record.kind === 'pi.system')).toBe(true);
      const answer = records.find((record) => record.model?.some((message) => message.role === 'assistant'))!;
      await runtime.compact();
      const { preparation } = beforeCompaction.mock.calls[0]![0];
      expect(preparation.firstKeptEntryId).toBe(String(answer.id));
      for (const messages of [preparation.messages, preparation.messagesToSummarize]) {
        expect
          .soft(messages)
          .toMatchObject([checkpoint, { role: 'user', content: '[author: u-111111111111]\nquestion' }]);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['completed', 'storage ahead', 'multiple', 'stale', 'withdrawn', 'dispose', 'replace watcher'] as const)(
    'defers background compaction until the queued summary settles: %s',
    async (scenario) => {
      const pending = createAssistantMessageEventStream();
      const { runtime, streamSimple } = await setup(
        {
          compaction: { enabled: false, keepRecentTokens: 0 },
          beforeCompaction: ({ taskId }) => ({
            compaction: {
              summary: `summary ${taskId}`,
              tokensBefore: 42,
              retainedTail: [],
              model: 'fixture/test',
              details: { taskId: taskId ?? null },
            },
          }),
        },
        [pending],
      );
      const events: HarnessEvent[] = [];
      runtime.onEvent((event) => {
        events.push(event);
      });
      const ends = () => events.filter((event) => event.type === 'compaction_end');
      const lane = runtime.lane;
      const listener = eventListeners.at(-1)!;
      const ctx = BACKGROUND_CONTEXT;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await runtime.appendMessage({ role: 'user', content: 'old context', timestamp: 1 });
        const run = runtime.prompt('busy').catch((error: unknown) => error);
        await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
        if (scenario === 'storage ahead') {
          await expect(runtime.admitCompact()).rejects.toMatchObject({ code: 'busy' });
          holdCompaction.mockReturnValueOnce(gate);
        }
        if (scenario === 'stale') await lane.submit({ type: 'write', entry: { kind: 'reset', head: 'self' } }, ctx);
        const queued = [];
        for (let i = 0; i < (scenario === 'multiple' ? 2 : 1); i++) {
          const task = await runtime.harness.commit(async (tx) => {
            // Register live status just as the threshold scheduler does, so transport emits compaction_end.
            const taskId = await tx.createTask(
              CompactionTask,
              { reason: 'threshold' },
              {
                ownership: { kind: 'conversation' },
                conversationId: lane.id,
                background: true,
              },
            );
            const live = await tx.doc(LiveDoc, lane.id);
            live.compactions ??= [];
            live.compactions.push({ taskId, trigger: 'threshold', blocking: false, attempt: 1 });
            return taskId;
          }, ctx);
          runtime.harness.resume();
          const { outcome } = (await runtime.harness.waitForTask(task, ctx)).state;
          if (outcome.status !== 'completed' || !outcome.result.submissionId) throw new Error(JSON.stringify(outcome));
          const submission = (await runtime.harness.submission(outcome.result.submissionId, ctx))!;
          expect(await submission.status(ctx)).toMatchObject({ status: 'queued' });
          queued.push({ taskId: String(task), submission });
        }
        if (scenario !== 'storage ahead') {
          const count = queued.length + Number(scenario === 'stale');
          await vi.waitFor(() =>
            expect(events.some((event) => event.type === 'queue_update' && event.queues.length === count)).toBe(true),
          );
          expect.soft(ends()).toEqual([]);
        }
        const first = queued[0]!;
        if (scenario === 'dispose' || scenario === 'replace watcher') {
          if (scenario === 'dispose') await runtime.dispose();
          else await runtime.abort();
          await run;
          if (scenario === 'replace watcher') {
            await vi.waitFor(() => runtime.navigateTree(null));
            expect(eventListeners.at(-1)).not.toBe(listener);
            await listener([{ type: 'inbox_update', items: [] }], ctx);
          }
          expect(ends()).toEqual([]);
          return;
        }
        if (scenario === 'withdrawn') {
          expect(await first.submission.abort(ctx)).toBe('aborted');
          await vi.waitFor(() => expect(ends()).toHaveLength(1));
        }
        pending.push({ type: 'done', reason: 'stop', message: await response([]).result() });
        pending.end();
        if (scenario === 'storage ahead') {
          await vi.waitFor(async () => expect(await first.submission.status(ctx)).toMatchObject({ status: 'done' }));
          expect(holdCompaction).toHaveBeenCalledOnce();
          expect(ends()).toEqual([]);
          release();
        }
        expect(await run).toBeUndefined();
        await vi.waitFor(() => expect(events.some((event) => event.type === 'run_end')).toBe(true));
        expect(ends()).toHaveLength(queued.length);
        for (const [index, { taskId, submission }] of queued.entries()) {
          const end = ends()[index]!;
          const record = await submission.status(ctx);
          // Both summaries were computed before the boundary. The first marker invalidates the second sourceTail.
          const stale = scenario === 'stale' || (scenario === 'multiple' && index > 0);
          const aborted = scenario === 'withdrawn' || stale;
          expect(end).toMatchObject({
            taskId,
            reason: 'threshold',
            status: aborted ? 'aborted' : 'completed',
            fromHook: true,
            summarySource: 'po_autocompact',
            summaryModel: 'fixture/test',
            tokensBefore: 42,
            details: { taskId },
          });
          if (aborted) {
            expect(record).toMatchObject({ status: 'unanswered', reason: stale ? 'stale' : 'aborted' });
            expect(end.entryId).toBeUndefined();
          } else {
            expect(record).toMatchObject({ status: 'done', entry: Number(end.entryId) });
            expect(events.slice(events.indexOf(end) - 2, events.indexOf(end))).toMatchObject([
              { type: 'entry_appended', entry: { id: end.entryId, type: 'compaction' } },
              { type: 'message_end', entryId: end.entryId },
            ]);
          }
          for (const type of ['turn_end', 'run_end'])
            expect(events.findIndex((event) => event.type === type)).toBeGreaterThan(events.indexOf(end));
        }
      } finally {
        release();
        holdCompaction.mockReset();
        await runtime.dispose();
      }
    },
  );

  it('manual compaction summarizes recent history that the default policy would keep', async () => {
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(async () => ({
      compaction: { summary: 'summary', tokensBefore: 0, retainedTail: [] },
    }));
    const { runtime } = await setup({ compaction: undefined, beforeCompaction });
    try {
      await runtime.prompt('short');
      await runtime.compact();
      const [input] = beforeCompaction.mock.calls[0]!;
      expect(input.preparation.settings.keepRecentTokens).toBe(20000);
      expect(input.preparation.messagesToSummarize.length).toBeGreaterThan(0);
      expect((await runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(true);
      // Pin the cut actually used, not the reported policy: the summary keeps only the newest entry.
      const records = (await runtime.lane.entries({}, 256, undefined, BACKGROUND_CONTEXT)).items;
      const summary = records.find((record) => record.kind === 'pi.compaction');
      expect(String(summary?.head)).toBe(input.preparation.firstKeptEntryId);
      const answer = records.find((record) => JSON.stringify(record.model ?? null).includes('"answer"'));
      expect(summary?.head).toBe(answer?.id);
    } finally {
      await runtime.dispose();
    }
  });
  it('declines threshold compaction of another conversation while a manual compaction keeps nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(async (input) => {
      if (input.reason === 'manual') await gate;
      return { compaction: { summary: 'summary', tokensBefore: 0, retainedTail: [] } };
    });
    const { runtime } = await setup({ compaction: undefined, beforeCompaction });
    try {
      await runtime.prompt('short');
      const leaf = Number((await runtime.readEntries()).leafId) as EntryId;
      const fork = await runtime.harness.commit(
        (tx) => tx.forkConversation(runtime.lane.id, leaf, { ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const manual = runtime.compact();
      await vi.waitFor(() => expect(beforeCompaction).toHaveBeenCalledOnce());
      const threshold = await runtime.harness.commit(
        (tx) =>
          tx.createTask(
            CompactionTask,
            { reason: 'threshold' },
            { ownership: { kind: 'conversation' }, conversationId: fork.id, background: true },
          ),
        BACKGROUND_CONTEXT,
      );
      runtime.harness.resume();
      const receipt = await runtime.harness.waitForTask(threshold, BACKGROUND_CONTEXT);
      expect(receipt.state.outcome).toEqual({ status: 'completed', result: {} });
      expect(beforeCompaction).toHaveBeenCalledOnce();
      const forked = (await runtime.harness.conversation(fork.id, BACKGROUND_CONTEXT))!;
      const records = (await forked.entries({}, 256, undefined, BACKGROUND_CONTEXT)).items;
      expect(records.some((record) => record.kind === 'pi.compaction')).toBe(false);
      release();
      await manual;
    } finally {
      release();
      await runtime.dispose();
    }
  });
  it('binds the exact lane before legacy model dispatch and retires it without retiring its owner', async () => {
    const admissions = new Map<string, { cwd: string; token: object }>();
    const bindProviderSession: NonNullable<DirectHarnessRuntimeOptions['bindProviderSession']> = (id, files, token) => {
      admissions.set(id, { cwd: files.cwd, token });
      return async () => {
        admissions.delete(id);
      };
    };
    const { runtime, streamSimple, models } = await setup(
      { sessionId: 'main-admitted', cwd: '/tmp/main', bindProviderSession },
      [response([{ type: 'text', text: 'child reply' }]), response([{ type: 'text', text: 'main reply' }])],
    );
    const completeSimple = vi.fn<Models['completeSimple']>(() =>
      response([{ type: 'text', text: 'summary' }]).result(),
    );
    Object.assign(models, { completeSimple });
    try {
      const created = await runtime.harness.commit(
        (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const conversation = (await runtime.harness.conversation(created.id, BACKGROUND_CONTEXT))!;
      await runtime.harness.commit((tx) => tx.retireDoc(ProviderDoc, created.id), BACKGROUND_CONTEXT);
      expect(await runtime.harness.snapshot(ProviderDoc, created.id, BACKGROUND_CONTEXT)).toBeUndefined();
      const options = { sessionId: 'child-run', cwd: '/tmp/child', model };
      const child = await runtime.openLane(conversation, options);
      const id = (await runtime.harness.snapshot(ProviderDoc, created.id, BACKGROUND_CONTEXT))!.sessionId;
      const childAdmission = admissions.get(id);
      expect(childAdmission?.cwd).toBe('/tmp/child');
      await child.prompt('child prompt');
      expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ sessionId: id });
      expect(Reflect.get(streamSimple.mock.calls[0]![2]!, 'poProviderSessionToken')).toBe(childAdmission?.token);
      await child.dispose();
      expect([...admissions.keys()]).toEqual(['main-admitted']);
      const reopened = await runtime.openLane(conversation, options);
      expect(admissions.get(id)?.token).not.toBe(childAdmission?.token);
      await runtime.prompt('main prompt');
      expect(streamSimple.mock.calls[1]?.[2]).toMatchObject({ sessionId: 'main-admitted' });
      await runtime.compact();
      expect(completeSimple).toHaveBeenCalledOnce();
      expect(completeSimple.mock.calls[0]?.[2]).toMatchObject({ sessionId: 'main-admitted' });
      expect(Reflect.get(completeSimple.mock.calls[0]![2]!, 'poProviderSessionToken')).toBe(
        admissions.get('main-admitted')?.token,
      );
      // Even direct harness owners that do not explicitly close their children's handles release their provider leases.
      await runtime.dispose();
      await reopened.dispose();
      expect(admissions.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects manual compaction on a lane, whose settings the Harness never reads', async () => {
    const { runtime } = await setup();
    try {
      const created = await runtime.harness.commit(
        (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const conversation = (await runtime.harness.conversation(created.id, BACKGROUND_CONTEXT))!;
      const lane = await runtime.openLane(conversation, { sessionId: 'lane', cwd: '/tmp' });
      try {
        await expect(lane.compact()).rejects.toThrow('Manual compaction runs on the main lane only.');
      } finally {
        await lane.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });
  it('admitCompact returns accepted immediately while summarizer is blocked and settles on completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(async () => {
      await gate;
      return {
        source: 'po_autocompact',
        compaction: {
          summary: 'admitted summary',
          tokensBefore: 1234,
          retainedTail: [],
          model: 'openai/gpt-5',
          source: 'po_autocompact',
        },
      };
    });
    const { runtime } = await setup({ compaction: undefined, beforeCompaction });
    const events: HarnessEvent[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    try {
      await runtime.prompt('first turn');
      const admitted = await runtime.admitCompact('focus on decisions', { commandId: 'cmd-1' });
      expect(admitted.status).toBe('accepted');
      if (admitted.status !== 'accepted') throw new Error('expected accepted');
      expect(admitted.taskId).toBeTruthy();
      await vi.waitFor(() => expect(beforeCompaction).toHaveBeenCalledOnce());
      // A second compaction while the first is in flight is refused.
      await expect(runtime.admitCompact()).rejects.toMatchObject({
        code: 'busy',
        message: 'An operation is already running. Wait for it to finish, then try again.',
      });
      release();
      const outcome = await admitted.settled;
      expect(outcome).toMatchObject({ status: 'completed' });
      expect(events.findLast((event) => event.type === 'compaction_end')).toMatchObject({
        type: 'compaction_end',
        summarySource: 'po_autocompact',
        summaryModel: 'openai/gpt-5',
        fromHook: true,
        tokensBefore: 1234,
      });
    } finally {
      release();
      await runtime.dispose();
    }
  });
  it('admitCompact forwards abort signal and cancels cleanly without native fallback', async () => {
    let seenSignal: AbortSignal | undefined;
    let hookEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      hookEntered = resolve;
    });
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(
      async (_input, ctx) => {
        seenSignal = ctx?.abortSignal;
        hookEntered();
        await new Promise<void>((_resolve, reject) => {
          if (ctx?.abortSignal?.aborted) {
            reject(ctx.abortSignal.reason ?? new Error('aborted'));
            return;
          }
          ctx?.abortSignal?.addEventListener('abort', () => reject(ctx.abortSignal?.reason ?? new Error('aborted')), {
            once: true,
          });
        });
        return { compaction: { summary: 'unreachable', tokensBefore: 1, retainedTail: [] } };
      },
    );
    const { runtime } = await setup({ compaction: undefined, beforeCompaction });
    try {
      await runtime.prompt('cancel me');
      const admitted = await runtime.admitCompact();
      expect(admitted.status).toBe('accepted');
      if (admitted.status !== 'accepted') throw new Error('expected accepted');
      await entered;
      expect(seenSignal).toBeDefined();
      await runtime.abort();
      const outcome = await admitted.settled;
      expect(outcome).toEqual({ status: 'cancelled' });
      expect(seenSignal?.aborted).toBe(true);
      expect((await runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
  it('admitCompact short-circuits unchanged history including hidden runtime-state churn until a new turn arrives', async () => {
    const beforeCompaction = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeCompaction']>>(async () => ({
      compaction: { summary: 'compacted once', tokensBefore: 500, retainedTail: [] },
    }));
    const { runtime } = await setup({ compaction: undefined, beforeCompaction }, [
      response([{ type: 'text', text: 'answer 1' }]),
      response([{ type: 'text', text: 'answer 2' }]),
    ]);
    try {
      await runtime.prompt('turn one');
      const first = await runtime.admitCompact();
      expect(first.status).toBe('accepted');
      if (first.status !== 'accepted') throw new Error('expected accepted');
      expect(await first.settled).toMatchObject({ status: 'completed' });
      expect(beforeCompaction).toHaveBeenCalledTimes(1);

      // Hidden runtime-state churn must not make unchanged history eligible for repeat compaction.
      await runtime.appendMessage({
        role: 'custom',
        customType: 'po-autocompact-runtime-state',
        content: '{"pass":1}',
        display: false,
        timestamp: Date.now(),
      });
      const repeat = await runtime.admitCompact('different instructions');
      expect(repeat).toEqual({ status: 'noop', reason: 'nothing_to_compact' });
      expect(beforeCompaction).toHaveBeenCalledTimes(1);

      // A new user+assistant turn makes compaction eligible again.
      await runtime.prompt('turn two');
      const second = await runtime.admitCompact();
      expect(second.status).toBe('accepted');
      if (second.status !== 'accepted') throw new Error('expected accepted');
      expect(await second.settled).toMatchObject({ status: 'completed' });
      expect(beforeCompaction).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });
  it('passive writes publish assistant usage without waking the model', async () => {
    const { runtime, streamSimple } = await setup();
    const events: HarnessEvent[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    try {
      await runtime.appendCustomEntry('fixture', { a: 1 });
      await runtime.appendMessage({ role: 'user', content: 'passive', timestamp: Date.now() });
      await runtime.appendMessage(await response([{ type: 'text', text: 'passive assistant' }]).result());
      expect(events.filter((event) => event.type === 'usage')).toEqual([
        { type: 'usage', row: { id: expect.any(String), usage } },
      ]);
      expect(streamSimple).not.toHaveBeenCalled();
      expect((await runtime.readEntries()).entries.some((e) => e.type === 'custom' && e.customType === 'fixture')).toBe(
        true,
      );
    } finally {
      await runtime.dispose();
    }
  });
  it('keeps bookkeeping payloads out of model context', async () => {
    // patches/@earendil-works__pi-durable@1.10.0.patch: a kept context range held every custom payload in memory.
    const { runtime } = await setup();
    try {
      const id = await runtime.appendCustomEntry('fixture', { payload: 'bookkeeping only' });
      await runtime.appendMessage({ role: 'user', content: 'still in context', timestamp: Date.now() });
      const view = await runtime.lane.context(BACKGROUND_CONTEXT);
      const custom = view.entries.find((entry) => String(entry.id) === id);
      expect(custom).toMatchObject({ kind: 'fixture' });
      expect(custom).not.toHaveProperty('data');
      expect(JSON.stringify(view.messages)).toContain('still in context');
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('bookkeeping only');
    } finally {
      await runtime.dispose();
    }
  });
  it('refuses a custom entry over the byte cap instead of storing or truncating it', async () => {
    const { runtime } = await setup();
    try {
      // Multi-byte text under the code-unit limit still exceeds the UTF-8 byte limit.
      await expect(runtime.appendCustomEntry('fixture', { text: '\u00e9'.repeat(600_000) })).rejects.toThrow(
        "Custom entry 'fixture' is",
      );
      await expect(runtime.appendCustomEntry('fixture', { text: 'x'.repeat(2_000_000) })).rejects.toThrow(
        'over the 1048576-byte limit',
      );
      await runtime.appendCustomEntry('fixture', { text: 'x'.repeat(1000) });
      const stored = (await runtime.readEntries()).entries.filter(
        (entry) => entry.type === 'custom' && entry.customType === 'fixture',
      );
      expect(stored).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });
  it('records identity changes in the identity history doc, skipping repeats', async () => {
    const { runtime } = await setup();
    try {
      await runtime.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, { profile: 'a' });
      await runtime.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, { profile: 'a' });
      await runtime.appendCustomEntry('fixture', { a: 1 });
      await runtime.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, { profile: 'b' });
      const written = (await runtime.readEntries()).entries.filter(
        (entry) => entry.type === 'custom' && entry.customType === PO_PROFILE_IDENTITY_ENTRY_TYPE,
      );
      expect(written).toHaveLength(3);
      expect((await runtime.readIdentities(BACKGROUND_CONTEXT))?.items).toEqual([
        { seq: written[0]!.seq, data: { profile: 'a' } },
        { seq: written[2]!.seq, data: { profile: 'b' } },
      ]);
    } finally {
      await runtime.dispose();
    }
  });
  it('registered commands do not admit model work', async () => {
    const dispatchCommand = vi.fn(async (text: string) => text === '/fixture');
    const { runtime, streamSimple } = await setup({ dispatchCommand });
    try {
      const result = await runtime.submitPrompt('/fixture');
      await result.settled;
      expect(result.handledCommand).toBe(true);
      expect((await runtime.submitUserPrompt('/fixture')).handledCommand).toBe(true);
      await runtime.steer('/fixture');
      expect(dispatchCommand).toHaveBeenCalledTimes(3);
      await expect(runtime.steer('')).rejects.toThrow('User input must contain text or an image');
      expect((await runtime.readLifecycle()).queue).toEqual([]);
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['context', 'turn', 'request', 'system'] as const)(
    'fails closed when %s preparation throws despite durable hooks swallowing errors',
    async (phase) => {
      let blocked = true;
      const fail = () => {
        if (blocked) throw new Error('denied');
      };
      const { runtime, streamSimple } = await setup({
        transformContext:
          phase === 'context'
            ? () => {
                fail();
                return undefined;
              }
            : undefined,
        beforeModelRequest:
          phase === 'turn' || phase === 'request'
            ? (event) => {
                if (event.phase === phase) fail();
              }
            : undefined,
        systemPrompt:
          phase === 'system'
            ? () => {
                fail();
                return 'safe';
              }
            : undefined,
      });
      try {
        await expect(runtime.prompt('blocked')).rejects.toThrow();
        expect(streamSimple).not.toHaveBeenCalled();
        blocked = false;
        await runtime.prompt('allowed');
        expect(streamSimple).toHaveBeenCalledOnce();
      } finally {
        await runtime.dispose();
      }
    },
  );
  it.each(['idle', 'busy'] as const)(
    'preserves checkpoint metadata for %s context projection before provider conversion',
    async (state) => {
      const pending = createAssistantMessageEventStream();
      const details = { requestId: 'checkpoint', retainedMessages: [] };
      const checkpoint = {
        role: 'custom' as const,
        customType: 'fixture.checkpoint',
        content: 'CHECKPOINT_SUMMARY',
        display: false,
        details,
        timestamp: 123,
      };
      let projected = false;
      const { runtime, streamSimple } = await setup(
        {
          transformContext: ({ messages }) => {
            const index = messages.findIndex(
              (message) => message.role === 'custom' && message.customType === checkpoint.customType,
            );
            if (index === -1) return { messages };
            expect(messages[index]).toEqual(checkpoint);
            projected = true;
            return {
              messages: [
                {
                  role: 'compactionSummary',
                  summary: checkpoint.content,
                  tokensBefore: 1000,
                  timestamp: checkpoint.timestamp,
                },
                ...messages.slice(index + 1),
              ],
            };
          },
        },
        state === 'busy' ? [pending, response([{ type: 'text', text: 'compacted answer' }])] : undefined,
      );
      try {
        if (state === 'busy') {
          await runtime.submitPrompt('OLD_CONTEXT');
          await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
          const resumed = await runtime.submitInternalMessage(checkpoint);
          pending.push({
            type: 'done',
            reason: 'stop',
            message: await response([{ type: 'text', text: 'old answer' }]).result(),
          });
          await resumed.settled;
        } else {
          await runtime.appendMessage({ role: 'user', content: 'OLD_CONTEXT', timestamp: 1 });
          await runtime.appendMessage(checkpoint);
          await (
            await runtime.submitInternalMessage('resume')
          ).settled;
        }
        expect(projected).toBe(true);
        const input = JSON.stringify(streamSimple.mock.calls.at(-1)![1]);
        expect(input).not.toContain('OLD_CONTEXT');
        expect(input.split('CHECKPOINT_SUMMARY')).toHaveLength(2);
        expect(input).not.toContain('compactionSummary');
        expect((await runtime.readLifecycle()).queue).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it.each(['omit', 'replace'] as const)(
    'does not restore custom metadata over a native %s context edit',
    async (action) => {
      const transformContext = vi.fn<NonNullable<DirectHarnessRuntimeOptions['transformContext']>>(({ messages }) => ({
        messages,
      }));
      const { runtime, streamSimple } = await setup({ transformContext });
      try {
        await runtime.appendMessage({
          role: 'custom',
          customType: 'fixture.checkpoint',
          content: 'original marker',
          display: false,
          timestamp: 123,
        });
        const target = (await runtime.lane.context(BACKGROUND_CONTEXT)).entries.find(
          (entry) => entry.kind === 'po.entry',
        )!.id;
        const edit =
          action === 'omit'
            ? { target, action }
            : { target, action, messages: [{ role: 'user' as const, content: 'edited marker', timestamp: 123 }] };
        await (
          await runtime.lane.submit(
            { type: 'write', entry: { kind: 'fixture.edit', edits: [edit] } },
            BACKGROUND_CONTEXT,
          )
        ).wait(BACKGROUND_CONTEXT);
        await runtime.prompt('resume');
        expect(
          transformContext.mock.calls[0]![0].messages.some((message: { role: string }) => message.role === 'custom'),
        ).toBe(false);
        const input = JSON.stringify(streamSimple.mock.calls[0]![1]);
        expect(input).not.toContain('original marker');
        if (action === 'replace') expect(input).toContain('edited marker');
      } finally {
        await runtime.dispose();
      }
    },
  );
  it('preserves occurrence-specific custom metadata when native contributions are identical', async () => {
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'same' }], timestamp: 123 };
    const first = {
      role: 'custom' as const,
      content: 'same',
      customType: 'first',
      details: { id: 1 },
      display: false,
      timestamp: 123,
    };
    const second = { ...first, customType: 'second', details: { id: 2 } };
    const transformContext = vi.fn<NonNullable<DirectHarnessRuntimeOptions['transformContext']>>(({ messages }) => ({
      messages,
    }));
    const { runtime } = await setup({ transformContext });
    try {
      for (const message of [user, first, second]) await runtime.appendMessage(message);
      expect((await runtime.getContextMessages()).slice(0, 3)).toEqual([user, first, second]);
      await runtime.prompt('resume');
      expect(transformContext.mock.calls[0]![0].messages.slice(0, 3)).toEqual([user, first, second]);
    } finally {
      await runtime.dispose();
    }
  });
  it('recovers internal custom metadata and settles a duplicate receipt after reopening', async () => {
    const message = {
      role: 'custom' as const,
      customType: 'fixture.checkpoint',
      content: 'checkpoint',
      details: { requestId: 'persisted' },
      display: false,
      timestamp: 123,
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-context-'));
    const transformContext = vi.fn<NonNullable<DirectHarnessRuntimeOptions['transformContext']>>(({ messages }) => ({
      messages,
    }));
    const open = () =>
      setup({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'context',
        durableStorage: undefined,
        transformContext,
      });
    let { runtime } = await open();
    try {
      await (
        await runtime.submitInternalMessage(message, 'followUp', 'persisted-completion')
      ).settled;
      await runtime.dispose();
      ({ runtime } = await open());
      let retrySettled = false;
      const retry = await runtime.submitInternalMessage(message, 'followUp', 'persisted-completion');
      void retry.settled.then(() => {
        retrySettled = true;
      });
      await vi.waitFor(() => expect(retrySettled).toBe(true), { timeout: 1_000 });
      transformContext.mockClear();
      expect(await runtime.getContextMessages()).toContainEqual(message);
      expect(transformContext).not.toHaveBeenCalled();
      await runtime.prompt('resume');
      expect(transformContext.mock.calls.at(-1)![0].messages).toContainEqual(message);
      expect((await runtime.readLifecycle()).queue).toEqual([]);
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('revalidates model admission before calling provider', async () => {
    const { runtime, streamSimple } = await setup({
      guardModelRequest: () => {
        throw new Error('capability unavailable');
      },
    });
    try {
      await expect(runtime.prompt('blocked')).rejects.toThrow();
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it('binds sequence policy to the executing native lane and skips raw array envelopes', async () => {
    let retained: PoHeadlessToolContinuation | undefined;
    const beforeTool = vi.fn(async (event) => {
      expect(typeof event.args.command).toBe('string');
      return { args: { command: 'echo admitted' } };
    });
    const afterTool = vi.fn(async (event) => {
      expect(typeof event.args.command).toBe('string');
      return { content: [{ type: 'text' as const, text: 'guarded' }], details: { tail: 'guarded' } };
    });
    const tool = toolAdapter(
      {
        name: 'bash',
        description: 'test sequence',
        parameters: Type.Object({ command: Type.Union([Type.String(), Type.Array(Type.String())]) }),
        async execute(_id, _params, _signal, _update, execution) {
          retained = execution.toolContinuation;
          expect(retained).toBeDefined();
          const args = await retained!.admit({
            toolName: 'bash',
            toolCallId: 'sequence-stage',
            args: { command: 'pwd' },
          });
          expect(args.command).toBe('echo admitted');
          return retained!.finalize({
            toolName: 'bash',
            toolCallId: 'sequence-final',
            args,
            result: { content: [{ type: 'text', text: 'secret' }], details: { tail: 'secret' } },
          });
        },
      },
      () => ({}) as never,
      new Set(),
    );
    const { runtime } = await setup({ tools: [tool], beforeTool, afterTool }, [
      response([{ type: 'toolCall', id: 'sequence', name: 'bash', arguments: { command: ['pwd'] } }], 'toolUse'),
      response([{ type: 'text', text: 'done' }]),
    ]);
    try {
      await runtime.prompt('sequence');
      expect(beforeTool).toHaveBeenCalledOnce();
      expect(afterTool).toHaveBeenCalledOnce();
      const entries = JSON.stringify((await runtime.readEntries()).entries);
      expect(entries).toContain('guarded');
      expect(entries).not.toContain('secret');
      await expect(
        retained!.admit({ toolName: 'bash', toolCallId: 'later', args: { command: 'pwd' } }),
      ).resolves.toEqual({ command: 'echo admitted' });
    } finally {
      await runtime.dispose();
    }
    await expect(retained!.admit({ toolName: 'bash', toolCallId: 'closed', args: { command: 'pwd' } })).rejects.toThrow(
      'no longer active',
    );
  });

  it('binds borrowed Bash array stages and final results to child policy, not parent policy', async () => {
    let retained: PoHeadlessToolContinuation | undefined;
    const parentBefore = vi.fn();
    const parentAfter = vi.fn();
    const childBefore = vi.fn<NonNullable<DirectHarnessRuntimeOptions['beforeTool']>>(async (event) => {
      expect(typeof event.args.command).toBe('string');
      if (event.args.command === 'denied') return { block: { reason: 'child stage denied' } };
      return { args: { command: 'echo child-admitted' } };
    });
    const childAfter = vi.fn<NonNullable<DirectHarnessRuntimeOptions['afterTool']>>(async (event) => {
      expect(event.args).toEqual({ command: 'echo child-admitted' });
      expect(event.content).toEqual([{ type: 'text', text: 'child-secret' }]);
      return { content: [{ type: 'text', text: 'child-redacted' }], details: { tail: 'child-redacted' } };
    });
    const tool = toolAdapter(
      {
        name: 'bash',
        description: 'borrowed sequence fixture',
        parameters: Type.Object({ command: Type.Union([Type.String(), Type.Array(Type.String())]) }),
        async execute(_id, _params, _signal, _update, execution) {
          retained = execution.toolContinuation;
          expect(retained).toBeDefined();
          const args = await retained!.admit({
            toolName: 'bash',
            toolCallId: 'child-stage-1',
            args: { command: 'pwd' },
          });
          expect(args).toEqual({ command: 'echo child-admitted' });
          await expect(
            retained!.admit({
              toolName: 'bash',
              toolCallId: 'child-stage-2',
              args: { command: 'denied' },
            }),
          ).rejects.toThrow('child stage denied');
          return retained!.finalize({
            toolName: 'bash',
            toolCallId: 'child-final',
            args,
            result: { content: [{ type: 'text', text: 'child-secret' }], details: { tail: 'child-secret' } },
          });
        },
      },
      () => ({ sessionId: 'parent' }) as never,
      new Set(),
    );
    const { runtime } = await setup({ tools: [tool], beforeTool: parentBefore, afterTool: parentAfter }, [
      response(
        [{ type: 'toolCall', id: 'child-sequence', name: 'bash', arguments: { command: ['pwd', 'denied'] } }],
        'toolUse',
      ),
      response([{ type: 'text', text: 'done' }]),
    ]);
    try {
      const created = await runtime.harness.commit(
        (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const conversation = (await runtime.harness.conversation(created.id, BACKGROUND_CONTEXT))!;
      const child = await runtime.openLane(conversation, {
        sessionId: 'child-sequence-policy',
        cwd: '/tmp',
        model: { provider: model.provider, id: model.id },
        tools: [tool],
        beforeTool: childBefore,
        afterTool: childAfter,
      });
      try {
        await child.prompt('run borrowed sequence');
        expect(childBefore.mock.calls.map(([event]) => [event.toolCallId, event.args])).toEqual([
          ['child-stage-1', { command: 'pwd' }],
          ['child-stage-2', { command: 'denied' }],
        ]);
        expect(childAfter).toHaveBeenCalledOnce();
        expect(childAfter.mock.calls[0]![0].toolCallId).toBe('child-final');
        expect(parentBefore).not.toHaveBeenCalled();
        expect(parentAfter).not.toHaveBeenCalled();
        const entries = JSON.stringify((await child.readEntries()).entries);
        expect(entries).toContain('child-redacted');
        expect(entries).not.toContain('child-secret');
        expect((await runtime.readEntries()).entries).toEqual([]);

        // The parent still owns this declaration, but the executing child has withdrawn it.
        await child.replaceTools([]);
        await expect(
          retained!.admit({
            toolName: 'bash',
            toolCallId: 'child-revoked',
            args: { command: 'pwd' },
          }),
        ).rejects.toThrow('no longer active');
        await expect(
          retained!.finalize({
            toolName: 'bash',
            toolCallId: 'child-revoked-final',
            args: { command: 'pwd' },
            result: { content: [{ type: 'text', text: 'child-secret' }] },
          }),
        ).rejects.toThrow('no longer active');
        expect(childBefore).toHaveBeenCalledTimes(2);
        expect(childAfter).toHaveBeenCalledOnce();
      } finally {
        await child.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('executes hooks and tools through durable task APIs', async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => ({
      content: [{ type: 'text' as const, text: 'tool result' }],
    }));
    const beforeTool = vi.fn(async () => ({ args: { value: 'patched' } }));
    const afterTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'hook result' }] }));
    const { runtime } = await setup(
      {
        tools: [{ name: 'fixture', description: 'test', parameters: Type.Object({ value: Type.String() }), execute }],
        beforeTool,
        afterTool,
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: { value: 'original' } }], 'toolUse'),
        response([{ type: 'text', text: 'done' }]),
      ],
    );
    try {
      await runtime.prompt('test');
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[1]).toEqual({ value: 'patched' });
      expect(beforeTool).toHaveBeenCalledOnce();
      expect(afterTool).toHaveBeenCalledOnce();
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('hook result');
    } finally {
      await runtime.dispose();
    }
  });
  it('gives a thrown tool failure a fixed category for after-tool hooks, never its message', async () => {
    const execute = vi.fn(async () => {
      throw Object.assign(new Error('SECRET_SENTINEL /Users/me/file'), { code: 'ENOENT' });
    });
    const afterTool = vi.fn<NonNullable<DirectHarnessRuntimeOptions['afterTool']>>(async () => undefined);
    const { runtime } = await setup(
      {
        tools: [{ name: 'fixture', description: 'test', parameters: Type.Object({}), execute }],
        beforeTool: async () => undefined,
        afterTool,
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'done' }]),
      ],
    );
    try {
      await runtime.prompt('test');
      expect(afterTool).toHaveBeenCalledOnce();
      const event = afterTool.mock.calls[0]![0];
      expect(event.isError).toBe(true);
      expect(event.details).toMatchObject({ failure: { kind: 'not_found', reason: 'ENOENT' } });
      expect(JSON.stringify(event.details)).not.toContain('SECRET_SENTINEL');
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['thrown', 'returned'] as const)('continues after a %s recoverable tool failure', async (kind) => {
    const execute = vi.fn(async () => {
      if (kind === 'thrown') throw new Error('NOT_FOUND: missing resource');
      return { content: [{ type: 'text' as const, text: 'NOT_FOUND: missing resource' }], isError: true };
    });
    const { runtime, streamSimple } = await setup(
      { tools: [{ name: 'fixture', description: 'test', parameters: Type.Object({}), execute }] },
      [
        response([{ type: 'toolCall', id: 'failed-call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'Finished after the expected failure' }]),
      ],
    );
    try {
      await runtime.prompt('test');
      expect(execute).toHaveBeenCalledOnce();
      expect(streamSimple).toHaveBeenCalledTimes(2);
      const entries = (await runtime.readEntries()).entries;
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'message',
          message: expect.objectContaining({ role: 'toolResult', toolCallId: 'failed-call', isError: true }),
        }),
      );
      expect(JSON.stringify(entries)).toContain('NOT_FOUND');
      expect(JSON.stringify(entries)).toContain('Finished after the expected failure');
      expect((await runtime.readLifecycle()).operation).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });
  it('denied tools never execute', async () => {
    const execute = vi.fn(async () => ({ content: [] }));
    const { runtime } = await setup(
      {
        tools: [{ name: 'fixture', description: 'test', parameters: Type.Object({}), execute }],
        beforeTool: () => ({ block: { reason: 'security denial' } }),
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: {} }], 'toolUse'),
        response([{ type: 'text', text: 'denied' }]),
      ],
    );
    try {
      await runtime.prompt('test');
      expect(execute).not.toHaveBeenCalled();
      expect(JSON.stringify((await runtime.readEntries()).entries)).toContain('security denial');
    } finally {
      await runtime.dispose();
    }
  });
  it('fork navigation retains the abandoned tail and selected configuration', async () => {
    const { runtime } = await setup({}, [
      response([{ type: 'text', text: 'first' }]),
      response([{ type: 'text', text: 'second' }]),
      response([{ type: 'text', text: 'branch' }]),
    ]);
    try {
      await runtime.prompt('one');
      const target = (await runtime.readEntries()).leafId!;
      await runtime.prompt('two');
      const old = runtime.lane;
      await runtime.navigateTree(target, { summary: 'summary' });
      expect(runtime.lane.id).not.toBe(old.id);
      await runtime.prompt('branch');
      expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('second');
      expect(JSON.stringify((await old.context(BACKGROUND_CONTEXT)).messages)).toContain('second');
      expect((await runtime.lane.agent(BACKGROUND_CONTEXT)).model?.modelId).toBe(model.id);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['navigation', 'disposal'] as const)(
    'refuses a checkpoint write when %s intervenes during the history lease',
    async (kind) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-checkpoint-lease-'));
      let gateNext = false;
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { runtime } = await setup({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership({
            assertQuiescent: async () => {
              if (!gateNext) return;
              gateNext = false;
              entered();
              await released;
            },
          }),
        }),
        durableStorage: undefined,
        cwd: root,
      });
      const registration = runtime.registerCheckpointBoundary!(async () => {});
      try {
        await runtime.prompt('one');
        const old = runtime.lane;
        const target = (await runtime.readEntries()).leafId!;
        gateNext = true;
        const write = registration.appendMessage({
          role: 'custom',
          customType: 'checkpoint-negative',
          content: 'forbidden checkpoint',
          display: false,
          timestamp: 1,
        });
        await enteredPromise;
        if (kind === 'navigation') await runtime.navigateTree(target);
        else await runtime.dispose();
        release();
        expect(await write).toBeUndefined();
        if (kind === 'navigation') {
          expect(runtime.lane.id).not.toBe(old.id);
          expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('forbidden checkpoint');
          expect(JSON.stringify((await old.context(BACKGROUND_CONTEXT)).messages)).not.toContain(
            'forbidden checkpoint',
          );
        }
      } finally {
        release();
        registration.dispose();
        await runtime.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it.each(['message', 'custom'] as const)(
    'keeps a lease-delayed %s append on its captured branch during navigation',
    async (kind) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-append-lane-'));
      let gateNext = false;
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { runtime } = await setup({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership({
            assertQuiescent: async () => {
              if (!gateNext) return;
              gateNext = false;
              entered();
              await released;
            },
          }),
        }),
        durableStorage: undefined,
        cwd: root,
      });
      try {
        await runtime.prompt('one');
        const target = (await runtime.readEntries()).leafId!;
        const original = runtime.lane;
        gateNext = true;
        const write =
          kind === 'message'
            ? runtime.appendMessage({
                role: 'custom',
                customType: 'lane-marker',
                content: 'old branch only',
                display: false,
                timestamp: Date.now(),
              })
            : runtime.appendCustomEntry('lane-marker', { value: 'old branch only' });
        await enteredPromise;
        await runtime.navigateTree(target);
        expect(runtime.lane.id).not.toBe(original.id);
        release();
        const id = await write;
        await runtime.setLabel(id, 'captured-lane');
        const oldContext = await original.context(BACKGROUND_CONTEXT);
        expect(oldContext.entries.map((entry) => String(entry.id))).toContain(id);
        // Model context leaves out the data of entries without model messages, so read the stored branch.
        const oldBranch = await original.entries({ order: 'descending' }, 100, undefined, BACKGROUND_CONTEXT);
        expect(JSON.stringify(oldBranch.items)).toContain('old branch only');
        expect(JSON.stringify((await runtime.readEntries()).entries)).not.toContain('old branch only');
        const labels = await runtime.harness.snapshot(
          defineDoc({
            kind: 'po.labels',
            checkpointWhen: () => false,
            version: 1,
            scope: 'session',
            initial: () => ({ labels: {} as Record<string, string> }),
          }),
          BACKGROUND_CONTEXT,
        );
        expect(labels?.labels[id]).toBe('captured-lane');
      } finally {
        release();
        await runtime.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('empty navigation configures a new conversation before follow-up', async () => {
    const { runtime } = await setup({}, [
      response([{ type: 'text', text: 'first' }]),
      response([{ type: 'text', text: 'fresh' }]),
    ]);
    try {
      await runtime.prompt('one');
      await runtime.navigateTree(null);
      await runtime.prompt('new');
      const entries = (await runtime.readEntries()).entries;
      expect(JSON.stringify(entries)).toContain('fresh');
      expect(JSON.stringify(entries)).not.toContain('first');
      expect((await runtime.lane.agent(BACKGROUND_CONTEXT)).model?.modelId).toBe(model.id);
    } finally {
      await runtime.dispose();
    }
  });
  it('rejects stale or malformed external navigation IDs', async () => {
    const { runtime } = await setup();
    try {
      await expect(runtime.navigateTree('wrong')).rejects.toThrow('Invalid durable identifier');
      await expect(runtime.navigateTree('99999')).rejects.toThrow();
    } finally {
      await runtime.dispose();
    }
  });
  it('automatically starts queued input on an idle agent', async () => {
    const { runtime, streamSimple } = await setup();
    try {
      await runtime.nextRun('queued');
      await vi.waitFor(async () => {
        expect(streamSimple).toHaveBeenCalledOnce();
        expect((await runtime.readLifecycle()).queue).toEqual([]);
        expect((await runtime.readLifecycle()).operation).toBeNull();
      });
      expect(JSON.stringify(streamSimple.mock.calls[0]![1])).toContain('queued');
    } finally {
      await runtime.dispose();
    }
  });
  it('removes pending input without delivering it', async () => {
    const pending = createAssistantMessageEventStream();
    const answer = await response([{ type: 'text', text: 'active answer' }]).result();
    const { runtime, streamSimple } = await setup({}, [pending]);
    const active = await runtime.submitPrompt('active');
    try {
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      await runtime.enqueueAutomatic('queued');
      const id = (await runtime.readLifecycle()).queue[0]!.id;
      expect(await runtime.removeQueued(id)).toBe('removed');
      expect(streamSimple).toHaveBeenCalledOnce();
      expect(await runtime.removeQueued(id)).toBe('not_found');
    } finally {
      pending.push({ type: 'done', reason: 'stop', message: answer });
      try {
        await expect(active.settled).resolves.toBeUndefined();
      } finally {
        await runtime.dispose();
      }
    }
  });
  it('reports durable usage and idempotently disposes', async () => {
    const { runtime } = await setup();
    await runtime.prompt('question');
    const stats = await runtime.getSessionStats();
    expect(stats.usage.totalTokens).toBe(2);
    await runtime.dispose();
    await runtime.dispose();
    expect(await runtime.exited).toBe(0);
  });
  it('does not retry an authorized Codex payload inside the provider transport', async () => {
    const codexModel: Model<'openai-codex-responses'> = {
      ...model,
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      id: 'gpt-5.4',
    };
    const token = `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64')}.signature`;
    const send = vi.fn(
      async () => new Response('fixture transient failure', { status: 503, headers: { 'Retry-After': '0' } }),
    );
    const socket = vi.fn(function () {
      throw new Error('Unexpected WebSocket transport');
    });
    const registry = {
      getModels: () => [codexModel],
      getAvailable: async () => [codexModel],
      getModel: () => codexModel,
      streamSimple: (
        requested: Model<Api>,
        request: Parameters<typeof codexStreamSimple>[1],
        options: Parameters<Models['streamSimple']>[2],
      ) =>
        codexStreamSimple(requested as Model<'openai-codex-responses'>, request, {
          ...options,
          apiKey: token,
          fetch: send,
        }),
      getAuth: vi.fn(),
    } as unknown as Models;
    const check = vi.fn(async () => ({ version: 1, content: 'Pinned persona' }));
    const { runtime } = await setup({
      models: registry,
      model: codexModel,
      operationModelPrompt: check,
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Verified' }),
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
    });
    vi.stubGlobal('WebSocket', socket);
    try {
      const actor = { kind: 'member', issuer: 'https://po.test', subject: 'actor' } as const;
      const { settled } = await runtime.submitPrompt('Fail once', undefined, undefined, undefined, actor);
      await expect(settled).rejects.toThrow();
      expect(check).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledOnce();
      expect(socket).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await runtime.dispose();
    }
  });
  it.each([
    [undefined, 'short'],
    [false, 'short'],
    [true, 'short'],
    [false, 'none'],
  ] as const)(
    'Fast uses real Codex payloads with inherited intent %s and retention %s',
    async (initialFastMode, cacheRetention) => {
      const codexModel = {
        ...model,
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        id: 'gpt-5.4',
      } as Model<'openai-codex-responses'>;
      const payloads: Record<string, unknown>[] = [];
      const headers: Headers[] = [];
      const token = `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64')}.signature`;
      const registry = {
        getModels: () => [codexModel],
        getAvailable: async () => [codexModel],
        getModel: () => codexModel,
        streamSimple: (
          requested: Model<Api>,
          request: Parameters<typeof codexStreamSimple>[1],
          streamOptions: Parameters<Models['streamSimple']>[2],
        ) =>
          codexStreamSimple(requested as Model<'openai-codex-responses'>, request, {
            ...streamOptions,
            apiKey: token,
            transport: 'sse',
            fetch: async (_url, init) => {
              const body = Buffer.from(await new Response(init?.body).arrayBuffer());
              const decoded =
                new Headers(init?.headers).get('content-encoding') === 'gzip'
                  ? gunzipSync(body).toString()
                  : new Headers(init?.headers).get('content-encoding') === 'zstd'
                    ? zstdDecompressSync(body).toString()
                    : body.toString();
              headers.push(new Headers(init?.headers));
              payloads.push(JSON.parse(decoded) as Record<string, unknown>);
              return new Response('fixture capture', { status: 400 });
            },
          }),
        getAuth: vi.fn(),
      } as unknown as Models;
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: '/tmp',
        durableStorage: new MemoryStorage(),
        models: registry,
        model: codexModel,
        sessionId: 'native-owner',
        streamOptions: { cacheRetention },
        ...(initialFastMode === undefined ? {} : { initialFastMode }),
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
        compaction: { enabled: false },
        beforePayload: (event) => ({ payload: { ...(event.payload as object), fixture: true } }),
      });
      try {
        expect((await runtime.readState()).fastMode).toBe(initialFastMode ?? false);
        await expect(runtime.prompt('default')).rejects.toThrow('Agent submission failed: model_error');
        expect(payloads[0]).toMatchObject({ fixture: true });
        expect(payloads[0]).not.toHaveProperty('api');
        expect(payloads[0]).not.toHaveProperty('sessionId');
        if (cacheRetention === 'none') {
          expect(payloads[0]).not.toHaveProperty('prompt_cache_key');
          expect(headers[0]!.get('session-id')).toBeNull();
        } else {
          expect(payloads[0]).toHaveProperty('prompt_cache_key', 'native-owner');
          expect(headers[0]!.get('session-id')).toBe('native-owner');
        }
        if (initialFastMode) expect(payloads[0]).toHaveProperty('service_tier', 'priority');
        else expect(payloads[0]).not.toHaveProperty('service_tier');
        await runtime.setFastMode(true);
        await expect(runtime.prompt('priority')).rejects.toThrow('Agent submission failed: model_error');
        expect(payloads[1]).toMatchObject({ fixture: true, service_tier: 'priority' });
        await runtime.setFastMode(false);
        await expect(runtime.prompt('disabled')).rejects.toThrow('Agent submission failed: model_error');
        expect(payloads[2]).not.toHaveProperty('service_tier');
      } finally {
        await runtime.dispose();
      }
    },
  );
  it('rejects Fast enable on non-Codex but always permits disabling', async () => {
    const { runtime } = await setup();
    try {
      await expect(runtime.setFastMode(true)).rejects.toThrow('Codex');
      await runtime.setFastMode(false);
      expect((await runtime.readState()).fastMode).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
  it('retains inherited Fast intent for non-Codex children without changing their payloads', async () => {
    const { runtime, models } = await setup({ initialFastMode: true, sessionId: 'child' });
    const complete = vi.spyOn(models, 'complete').mockImplementation(async (requested, _request, options) => {
      expect(await options?.onPayload?.({ messages: [] }, requested)).toEqual({ messages: [] });
      return response([]).result();
    });
    try {
      expect((await runtime.readState()).fastMode).toBe(true);
      expect((await runtime.readEntries()).entries).toContainEqual(
        expect.objectContaining({
          customType: 'po.fast-mode',
          data: { version: 1, enabled: true, sessionId: 'child' },
        }),
      );
      await runtime.completeModel!(model, { messages: [] });
      expect(complete).toHaveBeenCalledOnce();
      await runtime.setFastMode(false);
      expect((await runtime.readState()).fastMode).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects invalid inherited Fast intent before opening storage', async () => {
    await expect(setup({ initialFastMode: 'true' as unknown as boolean })).rejects.toThrow('Initial Fast mode');
  });

  describe('bounded remote admission', () => {
    const waitMs = 30_000;
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    it('waits for a native run to settle, preserving immediate nonwaiting busy errors', async () => {
      const pending = createAssistantMessageEventStream();
      const { runtime } = await setup({}, [pending]);
      vi.useFakeTimers();
      const work = vi.fn(async () => 'remote');
      try {
        const active = await runtime.submitPrompt('native');
        await vi.advanceTimersByTimeAsync(0);
        await expect(runtime.runExternalOperation(work)).rejects.toBeInstanceOf(PoHeadlessToolBusyError);
        await expect(runtime.runExternalOperation(work)).rejects.toThrow('An operation is already running');
        const remote = runtime.runExternalOperation(work, { waitMs });
        await vi.advanceTimersByTimeAsync(100);
        expect(work).not.toHaveBeenCalled();
        pending.push({ type: 'done', reason: 'stop', message: await response([]).result() });
        await active.settled;
        await vi.advanceTimersByTimeAsync(100);
        await expect(remote).resolves.toBe('remote');
        await vi.advanceTimersByTimeAsync(waitMs);
        expect(work).toHaveBeenCalledOnce();
      } finally {
        await runtime.dispose();
        vi.useRealTimers();
      }
    });

    it.each(['timeout', 'pre-abort', 'abort', 'dispose'] as const)(
      '%s stops a busy waiter without executing it later',
      async (kind) => {
        const { runtime } = await setup();
        const hold = deferred<void>();
        const started = deferred<void>();
        const owner = runtime.runExternalOperation(async () => {
          started.resolve();
          await hold.promise;
        });
        await started.promise;
        vi.useFakeTimers();
        const controller = new AbortController();
        const reason = new Error('cancel admission');
        const work = vi.fn(async () => 'must not execute');
        try {
          if (kind === 'pre-abort') controller.abort(reason);
          const remote = runtime.runExternalOperation(work, { signal: controller.signal, waitMs });
          const rejected = expect(remote).rejects;
          const assertion =
            kind === 'timeout'
              ? rejected.toBeInstanceOf(PoHeadlessToolBusyError)
              : kind === 'dispose'
                ? rejected.toThrow('disposed')
                : rejected.toThrow();
          await vi.advanceTimersByTimeAsync(0);
          if (kind === 'timeout') {
            await vi.advanceTimersByTimeAsync(waitMs - 1);
            expect(work).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
          } else if (kind === 'abort') {
            await vi.advanceTimersByTimeAsync(100);
            controller.abort(reason);
          } else if (kind === 'dispose') {
            const disposal = runtime.dispose();
            hold.resolve();
            await owner;
            await disposal;
            await vi.advanceTimersByTimeAsync(100);
          }
          await assertion;
          hold.resolve();
          await owner;
          await vi.advanceTimersByTimeAsync(waitMs);
          expect(work).not.toHaveBeenCalled();
        } finally {
          hold.resolve();
          await owner;
          await runtime.dispose();
          vi.useRealTimers();
        }
      },
    );

    it.each(['submitPrompt', 'submitUserPrompt'] as const)(
      '%s rejects a remote claim made during command dispatch without retaining the prompt',
      async (method) => {
        const dispatchEntered = deferred<void>();
        const dispatchRelease = deferred<void>();
        const { runtime, streamSimple } = await setup({
          dispatchCommand: async () => {
            dispatchEntered.resolve();
            await dispatchRelease.promise;
            return false;
          },
        });
        const hold = deferred<void>();
        const started = deferred<void>();
        let owner: Promise<void> | undefined;
        try {
          const user = runtime[method]('native');
          await dispatchEntered.promise;
          owner = runtime.runExternalOperation(
            async () => {
              started.resolve();
              await hold.promise;
            },
            { waitMs },
          );
          await started.promise;
          const rejected = expect(user).rejects.toThrow('An operation is already running');
          dispatchRelease.resolve();
          await rejected;
          expect((await runtime.readLifecycle()).queue).toEqual([]);
          expect(streamSimple).not.toHaveBeenCalled();
        } finally {
          dispatchRelease.resolve();
          hold.resolve();
          await owner;
          await runtime.dispose();
        }
      },
    );

    it('waits for user admission to end before claiming the lane', async () => {
      const { runtime } = await setup();
      const hold = deferred<void>();
      const entered = deferred<void>();
      const idle = vi.spyOn(runtime.lane, 'waitForIdle').mockImplementationOnce(async () => {
        entered.resolve();
        await hold.promise;
      });
      vi.useFakeTimers();
      const work = vi.fn(async () => 'remote');
      try {
        const user = runtime.submitUserPrompt('user');
        await entered.promise;
        expect((await runtime.readState()).isIdle).toBe(false);
        const remote = runtime.runExternalOperation(work, { waitMs });
        await vi.advanceTimersByTimeAsync(100);
        expect(work).not.toHaveBeenCalled();
        hold.resolve();
        const admitted = await user;
        // Drive the scheduled reservation as in the native-run case above.
        await vi.advanceTimersByTimeAsync(0);
        await admitted.settled;
        await vi.advanceTimersByTimeAsync(100);
        await expect(remote).resolves.toBe('remote');
        expect((await runtime.readState()).isIdle).toBe(true);
        expect(work).toHaveBeenCalledOnce();
      } finally {
        hold.resolve();
        idle.mockRestore();
        await runtime.dispose();
        vi.useRealTimers();
      }
    });

    it('serializes simultaneous remote operations without promising FIFO', async () => {
      const { runtime } = await setup();
      vi.useFakeTimers();
      const hold = deferred<void>();
      let active = 0;
      let maximum = 0;
      const work = vi.fn(async () => {
        maximum = Math.max(maximum, ++active);
        await hold.promise;
        active--;
        return 'done';
      });
      try {
        const first = runtime.runExternalOperation(work, { waitMs });
        const second = runtime.runExternalOperation(work, { waitMs });
        await vi.advanceTimersByTimeAsync(100);
        expect(work).toHaveBeenCalledOnce();
        hold.resolve();
        await vi.advanceTimersByTimeAsync(100);
        await expect(Promise.all([first, second])).resolves.toEqual(['done', 'done']);
        expect(work).toHaveBeenCalledTimes(2);
        expect(maximum).toBe(1);
      } finally {
        hold.resolve();
        await runtime.dispose();
        vi.useRealTimers();
      }
    });

    it('admits a waiting remote operation on release without waiting for a poll', async () => {
      const { runtime } = await setup();
      vi.useFakeTimers();
      const hold = deferred<void>();
      const first = runtime.runExternalOperation(() => hold.promise, { waitMs });
      const second = runtime.runExternalOperation(async () => 'second', { waitMs });
      try {
        await vi.advanceTimersByTimeAsync(0);
        hold.resolve();
        await first;
        // The clock never moves, so only the release publish can admit the waiter.
        await expect(second).resolves.toBe('second');
      } finally {
        hold.resolve();
        await runtime.dispose();
        vi.useRealTimers();
      }
    });

    it('rejects a waiting remote operation on dispose without waiting for a poll', async () => {
      const { runtime } = await setup();
      vi.useFakeTimers();
      const hold = deferred<void>();
      const first = runtime.runExternalOperation(() => hold.promise, { waitMs });
      const second = runtime.runExternalOperation(async () => 'second', { waitMs });
      const rejected = expect(second).rejects.toThrow('Direct harness is disposed');
      try {
        await vi.advanceTimersByTimeAsync(0);
        const disposed = runtime.dispose();
        // The clock never moves, so only the dispose wake can release the waiter.
        await rejected;
        hold.resolve();
        // The admitted operation was already running, so dispose lets it finish.
        await expect(first).resolves.toBeUndefined();
        await disposed;
      } finally {
        hold.resolve();
        vi.useRealTimers();
      }
    });

    it('gives pending follow-up work priority over a waiting remote operation', async () => {
      const firstStream = createAssistantMessageEventStream();
      const followStream = createAssistantMessageEventStream();
      const { runtime, streamSimple } = await setup({}, [firstStream, followStream]);
      vi.useFakeTimers();
      const work = vi.fn(async () => 'remote');
      try {
        const active = await runtime.submitPrompt('native');
        await vi.advanceTimersByTimeAsync(0);
        await runtime.followUp('follow-up');
        expect(await runtime.readState()).toMatchObject({ isIdle: false, pendingMessageCount: 1 });
        const remote = runtime.runExternalOperation(work, { waitMs });
        await vi.advanceTimersByTimeAsync(100);
        firstStream.push({ type: 'done', reason: 'stop', message: await response([]).result() });
        await vi.advanceTimersByTimeAsync(100);
        expect(streamSimple).toHaveBeenCalledTimes(2);
        expect(work).not.toHaveBeenCalled();
        followStream.push({ type: 'done', reason: 'stop', message: await response([]).result() });
        await active.settled;
        await vi.advanceTimersByTimeAsync(100);
        await expect(remote).resolves.toBe('remote');
        expect(work).toHaveBeenCalledOnce();
      } finally {
        await runtime.dispose();
        vi.useRealTimers();
      }
    });
  });

  describe('agent lock', () => {
    it('refuses every local turn while locked and still runs remote operations', async () => {
      const { runtime, streamSimple } = await setup({ initialAgentLocked: true });
      try {
        expect(runtime.agentLocked()).toBe(true);
        expect((await runtime.readState()).agentLocked).toBe(true);
        const locked = 'The local agent is locked';
        await expect(runtime.prompt('hi')).rejects.toThrow(locked);
        await expect(runtime.steer('hi')).rejects.toThrow(locked);
        await expect(runtime.followUp('hi')).rejects.toThrow(locked);
        await expect(runtime.nextRun('hi')).rejects.toThrow(locked);
        await expect(runtime.enqueueAutomatic('hi')).rejects.toThrow(locked);
        await expect(runtime.submitUserPrompt('hi')).rejects.toThrow(locked);
        await expect(runtime.runExternalOperation(async () => 'remote')).resolves.toBe('remote');
        expect(streamSimple).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    });

    it('records internal messages while locked without starting a turn', async () => {
      const { runtime, streamSimple } = await setup({ initialAgentLocked: true });
      try {
        await (
          await runtime.submitInternalMessage('runner finished', 'steer')
        ).settled;
        let release!: () => void;
        const external = runtime.runExternalOperation(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        await vi.waitFor(() => expect(release).toBeDefined());
        expect((await runtime.readState()).isIdle).toBe(false);
        await (
          await runtime.submitInternalMessage('during remote call', 'followUp')
        ).settled;
        release();
        await external;
        const text = JSON.stringify((await runtime.readEntries()).entries);
        expect(text).toContain('runner finished');
        expect(text).toContain('during remote call');
        expect(streamSimple).not.toHaveBeenCalled();
        expect((await runtime.readLifecycle()).operation).toBeNull();
      } finally {
        await runtime.dispose();
      }
    });

    it('aborts a running local turn on lock but never a remote operation', async () => {
      let started!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { runtime, streamSimple } = await setup(
        {
          tools: [
            {
              name: 'wait',
              description: 'test',
              parameters: Type.Object({}),
              execute: () =>
                new Promise(() => {
                  started();
                }),
            },
          ],
        },
        [
          response([{ type: 'toolCall', id: 'call', name: 'wait', arguments: {} }], 'toolUse'),
          response([{ type: 'text', text: 'must not run' }]),
        ],
      );
      try {
        const run = runtime.prompt('work');
        await toolStarted;
        await runtime.setAgentLock(true);
        await run;
        expect(streamSimple).toHaveBeenCalledOnce();

        let release!: () => void;
        const external = runtime.runExternalOperation(
          () =>
            new Promise<string>((resolve) => {
              release = () => resolve('remote');
            }),
        );
        await vi.waitFor(() => expect(release).toBeDefined());
        await runtime.setAgentLock(false);
        await runtime.setAgentLock(true);
        release();
        await expect(external).resolves.toBe('remote');
      } finally {
        await runtime.dispose();
      }
    });

    it('persists the lock on reopen and lets a stored unlock win over the creation default', async () => {
      const storage = new MemoryStorage();
      const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
      try {
        let { runtime } = await setup({ durableStorage: storage, initialAgentLocked: true });
        await runtime.dispose();
        ({ runtime } = await setup({ durableStorage: storage }));
        expect(runtime.agentLocked()).toBe(true);
        await runtime.setAgentLock(false);
        await runtime.dispose();
        ({ runtime } = await setup({ durableStorage: storage, initialAgentLocked: true }));
        expect(runtime.agentLocked()).toBe(false);
        await runtime.dispose();
      } finally {
        close.mockRestore();
        await storage.close(BACKGROUND_CONTEXT);
      }
    });

    it('rejects an invalid creation lock before opening storage', async () => {
      await expect(setup({ initialAgentLocked: 'yes' as unknown as boolean })).rejects.toThrow('Initial agent lock');
    });
  });

  it('chains existing payload callbacks and does not override independent non-Codex priority', async () => {
    const existing = vi.fn(async (payload: unknown) => ({
      ...(payload as object),
      original: true,
      service_tier: 'priority',
    }));
    let callback: ((payload: unknown, model: Model<Api>) => Promise<unknown>) | undefined;
    const complete = vi.fn<Models['complete']>(async (_model, _request, opts) => {
      callback = opts?.onPayload as typeof callback;
      return {
        api: model.api,
        provider: model.provider,
        model: model.id,
        role: 'assistant',
        content: [],
        timestamp: Date.now(),
        stopReason: 'stop',
        usage,
      };
    });
    const registry = {
      getModels: () => [model],
      getAvailable: async () => [model],
      getModel: () => model,
      complete,
      getAuth: vi.fn(),
    } as unknown as Models;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: new MemoryStorage(),
      models: registry,
      model,
      beforePayload: (event) => ({ payload: { ...(event.payload as object), host: true } }),
    });
    try {
      await runtime.completeModel!(model, { messages: [] }, { onPayload: existing });
      expect(await callback!({ base: true }, model)).toEqual({
        base: true,
        original: true,
        host: true,
        service_tier: 'priority',
      });
      expect(existing).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });
  it('summarizes a rewind through guarded Models and commits the summary to the selected fork', async () => {
    const { runtime, models, streamSimple } = await setup({}, [
      response([{ type: 'text', text: 'first' }]),
      response([{ type: 'text', text: 'abandoned' }]),
      response([{ type: 'text', text: 'continued' }]),
    ]);
    const complete = vi
      .spyOn(models, 'complete')
      .mockImplementation(async () => response([{ type: 'text', text: 'retained decisions' }]).result());
    try {
      await runtime.prompt('one');
      const target = (await runtime.readEntries()).leafId!;
      await runtime.prompt('two');
      await runtime.navigateTree(target, { summarize: true, customInstructions: 'Keep decisions' });
      const branch = await runtime.readEntries();
      expect(complete).toHaveBeenCalledOnce();
      expect(JSON.stringify(complete.mock.calls[0]?.[1])).toContain('Keep decisions');
      expect(
        branch.entries.some((entry) => entry.type === 'branch_summary' && entry.summary === 'retained decisions'),
      ).toBe(true);
      expect(JSON.stringify(branch.entries)).not.toContain('abandoned');
      await runtime.prompt('continue');
      expect(JSON.stringify(streamSimple.mock.calls[2]?.[1])).toContain('retained decisions');
    } finally {
      await runtime.dispose();
    }
  });
  it('cancels an asynchronous summary without switching the active conversation', async () => {
    const { runtime, models } = await setup();
    let finish!: (message: AssistantMessage) => void;
    const complete = vi.spyOn(models, 'complete').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      await runtime.prompt('one');
      const original = runtime.lane.id;
      const target = (await runtime.readEntries()).leafId!;
      const navigation = runtime.navigateTree(target, { summarize: true });
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect((await runtime.readState()).isIdle).toBe(false);
      await runtime.abort((await runtime.readLifecycle()).operation!.id);
      expect((await navigation).cancelled).toBe(true);
      expect(runtime.lane.id).toBe(original);
      finish(await response([{ type: 'text', text: 'late summary' }]).result());
    } finally {
      await runtime.dispose();
    }
  });
  it('releases real SQLite ownership when runtime startup fails and permits retry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-startup-'));
    const historyOwnership = createHistoryOwnership();
    const file = path.join(root, 'durable-v1', 'startup.sqlite');
    try {
      await expect(
        createDirectHarnessRuntime({
          platform: createNodePlatform({ sessionsRoot: root, historyOwnership }),
          cwd: root,
          sessionId: 'startup',
        }),
      ).rejects.toThrow('Models');
      expect(fs.existsSync(historyOwnershipLockPath(file))).toBe(false);
      const fixture = await setup();
      const { models } = fixture;
      await fixture.runtime.dispose();
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform({ sessionsRoot: root, historyOwnership }),
        cwd: root,
        sessionId: 'startup',
        models,
        model,
      });
      await runtime.dispose();
      expect(fs.existsSync(historyOwnershipLockPath(file))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('cleans up the execution environment when runtime startup fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-env-'));
    const platform = createNodePlatform({ sessionsRoot: root });
    const cleanup = vi.fn();
    const env = platform.env.bind(platform);
    platform.env = (cwd) => {
      const environment = env(cwd);
      const original = environment.cleanup.bind(environment);
      return Object.assign(environment, {
        cleanup: async (context: Parameters<typeof original>[0]) => {
          cleanup();
          await original(context);
        },
      });
    };
    try {
      await expect(createDirectHarnessRuntime({ platform, cwd: root, sessionId: 'startup-env' })).rejects.toThrow(
        'Models',
      );
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('persists inherited Fast independently on reopen and preserves thinking independence', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-fast-'));
    const codexModel = { ...model, provider: 'openai-codex', api: 'openai-codex-responses' } as Model<Api>;
    const registry = {
      getModels: () => [codexModel],
      getAvailable: async () => [codexModel],
      getModel: () => codexModel,
      getAuth: vi.fn(),
    } as unknown as Models;
    const open = (initialFastMode?: boolean) =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'fast',
        models: registry,
        model: codexModel,
        ...(initialFastMode === undefined ? {} : { initialFastMode }),
      });
    let runtime = await open(true);
    try {
      expect((await runtime.readState()).fastMode).toBe(true);
      await runtime.setThinkingLevel('high');
      await runtime.dispose();
      runtime = await open();
      expect(await runtime.readState()).toMatchObject({ fastMode: true, thinkingLevel: 'high' });
      expect(
        (await runtime.readEntries()).entries.findLast(
          (entry) => entry.type === 'custom' && entry.customType === 'po.fast-mode',
        ),
      ).toMatchObject({ data: { enabled: true, sessionId: 'fast' } });
      await runtime.setFastMode(false);
      await runtime.dispose();
      runtime = await open(true);
      expect((await runtime.readState()).fastMode).toBe(false);
      expect(
        (await runtime.readEntries()).entries.findLast(
          (entry) => entry.type === 'custom' && entry.customType === 'po.fast-mode',
        ),
      ).toMatchObject({ data: { enabled: false, sessionId: 'fast' } });
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('repairs arguments once before durable validation and tool hooks', async () => {
    const prepareArguments = vi.fn((args: unknown) => ({ value: String((args as { value: unknown }).value) }));
    const execute = vi.fn(async () => ({ content: [] }));
    const beforeTool = vi.fn();
    const { runtime } = await setup(
      {
        tools: [
          {
            name: 'fixture',
            description: 'test',
            parameters: Type.Object({ value: Type.String() }),
            prepareArguments,
            execute,
          },
        ],
        beforeTool,
      },
      [
        response([{ type: 'toolCall', id: 'call', name: 'fixture', arguments: { value: 12 } }], 'toolUse'),
        response([{ type: 'text', text: 'done' }]),
      ],
    );
    try {
      await runtime.prompt('repair');
      expect(prepareArguments).toHaveBeenCalledOnce();
      expect(beforeTool.mock.calls[0]?.[0].args).toEqual({ value: '12' });
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });
});

// Step 6 gate 1: a request-tail section must see the message that started its request, never a stale one.
describe('request-tail seed', () => {
  async function seeded(answers: ReturnType<typeof response>[]) {
    const seeds: string[] = [];
    let runtime: DirectHarnessRuntime | undefined;
    const setupResult = await setup(
      {
        isTailSection: (key) => key === 'tail',
        systemPrompt: async () => {
          for await (const entry of durableEntriesNewestFirst(runtime!.scanEntries.bind(runtime), BACKGROUND_CONTEXT)) {
            if (entry.type !== 'message' || entry.message.role !== 'user') continue;
            const { content } = entry.message;
            seeds.push(
              typeof content === 'string' ? content : content.map((part) => ('text' in part ? part.text : '')).join(''),
            );
            break;
          }
          return { po: 'base', tail: 'hint' };
        },
      },
      answers,
    );
    runtime = setupResult.runtime;
    return { ...setupResult, seeds };
  }

  it('sees the first request of a turn', async () => {
    const { runtime, seeds } = await seeded([response([])]);
    try {
      await runtime.prompt('first');
      expect(seeds.at(-1)).toContain('first');
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['steer', 'followUp'] as const)('sees a %s delivered during a run', async (delivery) => {
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple, seeds } = await seeded([active, response([])]);
    try {
      const run = await runtime.submitPrompt('active');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      if (delivery === 'steer') await runtime.steer('delivered', undefined, undefined, { kind: 'host' });
      else await runtime.followUp('delivered', undefined, { kind: 'host' });
      active.push({ type: 'done', reason: 'stop', message: await response([]).result() });
      await run.settled;
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(2));
      await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
      expect(seeds[0]).toContain('active');
      expect(seeds.at(-1)).toContain('delivered');
    } finally {
      await runtime.dispose();
    }
  });

  it('sees a held follow-up after resume', async () => {
    const active = createAssistantMessageEventStream();
    const { runtime, streamSimple, seeds } = await seeded([active, response([])]);
    try {
      const run = await runtime.submitPrompt('active');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      await runtime.followUp('held', undefined, { kind: 'host' });
      await runtime.abort((await runtime.readLifecycle()).operation?.id);
      active.push({ type: 'done', reason: 'stop', message: await response([]).result() });
      await expect(run.settled).resolves.toBeUndefined();
      await runtime.resumeQueue();
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(2));
      await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
      expect(seeds.at(-1)).toContain('held');
    } finally {
      await runtime.dispose();
    }
  });
});

describe('Step 5 compaction hook abort and provenance telemetry', () => {
  it('forwards harness abort signal into beforeCompaction and cancels without native fallback', async () => {
    let hookEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      hookEntered = resolve;
    });
    let observedAbort = false;
    const { runtime, streamSimple } = await setup(
      {
        beforeCompaction: async (_event, ctx) => {
          hookEntered();
          await new Promise<void>((_resolve, reject) => {
            if (ctx?.abortSignal?.aborted) {
              observedAbort = true;
              reject(new Error('aborted'));
              return;
            }
            ctx?.abortSignal?.addEventListener(
              'abort',
              () => {
                observedAbort = true;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          return undefined;
        },
      },
      [response([{ type: 'text', text: 'first reply' }])],
    );
    try {
      await runtime.prompt('first turn');
      expect(streamSimple).toHaveBeenCalledTimes(1);
      const admitted = await runtime.admitCompact();
      expect(admitted.status).toBe('accepted');
      await entered;
      await runtime.abort();
      if (admitted.status === 'accepted') expect(await admitted.settled).toEqual({ status: 'cancelled' });
      expect(observedAbort).toBe(true);
      // No native fallback provider call ran after the hook aborted.
      expect(streamSimple).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports real hook provenance, model, and tokensBefore on compaction_end', async () => {
    const compactionEndEvents: Record<string, unknown>[] = [];
    const { runtime } = await setup(
      {
        beforeCompaction: async () => ({
          compaction: {
            summary: '## Goal\nHook summary',
            tokensBefore: 4321,
            retainedTail: [],
            source: 'po_autocompact' as const,
            model: 'anthropic/claude-sonnet-4',
          },
          source: 'po_autocompact' as const,
        }),
      },
      [response([{ type: 'text', text: 'first reply' }])],
    );
    runtime.onEvent((event) => {
      if (event.type === 'compaction_end') compactionEndEvents.push(event as unknown as Record<string, unknown>);
    });
    try {
      await runtime.prompt('first turn');
      await runtime.compact();
      expect(compactionEndEvents).toContainEqual(
        expect.objectContaining({
          type: 'compaction_end',
          status: 'completed',
          fromHook: true,
          summarySource: 'po_autocompact',
          summaryModel: 'anthropic/claude-sonnet-4',
          tokensBefore: 4321,
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });
});
