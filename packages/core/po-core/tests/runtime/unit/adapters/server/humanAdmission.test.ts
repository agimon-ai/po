import { InboxDoc, LiveDoc, MemoryStorage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import type { HumanActor } from '../../../../../src/schemas/humanIdentity';
import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import { HeldQueueDoc } from '../../../../../src/services/durableQueue/docs';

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

function fixtures(signalAware = false) {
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
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getAvailable: async () => [model],
    streamSimple,
    getAuth: vi.fn(),
  } as unknown as Models;
  return { repository, streams, models, streamSimple };
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  await vi.waitFor(async () => expect(await condition()).toBe(true));
}

const alice = { kind: 'member' as const, issuer: 'issuer', subject: 'alice' };
const bob = { kind: 'member' as const, issuer: 'issuer', subject: 'bob' };

function identities() {
  return vi.fn(async (actor: HumanActor) => {
    const subject = actor.kind === 'member' ? actor.subject : (actor.person?.subject ?? 'owner');
    return { profileId: `u-${subject}`, name: subject };
  });
}

async function authors(runtime: Awaited<ReturnType<typeof createDirectHarnessRuntime>>) {
  return (await runtime.readEntries()).entries.filter((entry) => entry.type === 'message' && entry.humanAuthor);
}

describe('verified human admission', () => {
  it('tells observers what a verified person typed before a busy run takes it', async () => {
    const { repository, models, streams } = fixtures(true);
    const onPersonInput = vi.fn();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'typed',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: identities(),
      onPersonInput,
    });
    try {
      await runtime.submitPrompt('first', undefined, 'steer', undefined, alice);
      await waitFor(() => streams.length === 1);
      // The run is still answering here, so nothing has taken the second message.
      await runtime.submitPrompt('second', undefined, 'steer', undefined, alice);
      expect(streams).toHaveLength(1);
      expect(onPersonInput.mock.calls.map(([input]) => input.text)).toEqual(['first', 'second']);
      // A member of the session is not the owner of this host.
      expect(onPersonInput.mock.calls.map(([input]) => input.hostOwner)).toEqual([false, false]);
      await runtime.submitPrompt('mine', undefined, 'steer', undefined, { kind: 'host' });
      expect(onPersonInput).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'mine', hostOwner: true }));
      // Nobody verified who wrote this.
      await runtime.submitPrompt('forwarded', undefined, 'steer');
      expect(onPersonInput).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.dispose();
    }
  });

  it('checks the verified queue author and the placed run inputs, never the caller display name', async () => {
    const { repository, models, streams } = fixtures(true);
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'authority',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: identities(),
    });
    try {
      await runtime.harness.commit(async (tx) => {
        (await tx.doc(HeldQueueDoc)).json = JSON.stringify({ revision: 1, paused: true, held: [] });
      }, BACKGROUND_CONTEXT);
      const first = await runtime.enqueueAutomatic('alice', undefined, alice);
      const second = await runtime.enqueueAutomatic('bob', undefined, bob);
      expect(await runtime.ownsQueued?.(alice, first.id)).toBe(true);
      expect(await runtime.ownsQueued?.(bob, first.id)).toBe(false);
      await expect(runtime.resumeQueue(alice)).rejects.toThrow('Waiting message unavailable');
      expect((await runtime.readLifecycle()).paused).toBe(true);
      await runtime.removeQueued(second.id);
      expect(await runtime.ownsQueued?.(bob, second.id)).toBe(false);
      expect(await runtime.placedDeliveryEntry?.(first.id)).toBeUndefined();
      await runtime.resumeQueue(alice);
      await waitFor(() => streams.length === 1);
      const placed = await runtime.placedDeliveryEntry?.(first.id);
      expect(placed).toBeDefined();
      expect((await runtime.readEntries()).entries).toContainEqual(
        expect.objectContaining({ id: placed, type: 'message', humanAuthor: expect.anything() }),
      );
      expect(await runtime.placedDeliveryEntry?.(second.id)).toBeUndefined();
      const id = (await runtime.readLifecycle()).operation!.id;
      expect(await runtime.ownsOperation?.(alice, id)).toBe(true);
      expect(await runtime.ownsOperation?.(bob, id)).toBe(false);
      expect(await runtime.ownsOperation?.(alice, 'stale')).toBe(false);
      await runtime.setAgentLock(true);
      await waitFor(async () => !(await runtime.readLifecycle()).operation);
      expect(await runtime.ownsOperation?.(alice, id)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps held prompts paused across lock changes and refuses implicit reauthorization', async () => {
    const { repository, models, streamSimple } = fixtures(true);
    let state: 'on' | 'pending-off' | 'off' = 'on';
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'held',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: identities(),
      assistantParticipation: async () => state,
      canDispatchAssistantInput: async () => false,
    });
    try {
      await runtime.harness.commit(async (tx) => {
        (await tx.doc(HeldQueueDoc)).json = JSON.stringify({ revision: 1, paused: true, held: [] });
      }, BACKGROUND_CONTEXT);
      const item = await runtime.enqueueAutomatic('held', undefined, alice);
      for (state of ['pending-off', 'off'] as const) {
        expect(await runtime.assistantParticipation?.()).toBe(state);
        await runtime.setAgentLock(true);
        await runtime.setAgentLock(false);
        expect(runtime.agentLocked()).toBe(false);
        await expect(runtime.resumeQueue(alice)).rejects.toThrow(
          state === 'off' ? 'assistant_off' : 'assistant_turning_off',
        );
      }
      state = 'on';
      await expect(runtime.resumeQueue(alice)).rejects.toThrow('Waiting message unavailable');
      await expect(runtime.promoteQueued(item.id)).rejects.toThrow('Waiting message unavailable');
      expect((await runtime.readLifecycle()).paused).toBe(true);
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps two callers separate through prompt, busy steering and follow-up, including images', async () => {
    const { repository, streams, models } = fixtures(true);
    const resolveHumanIdentity = identities();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'thread',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity,
    });
    try {
      await runtime.submitPrompt('alice prompt', undefined, 'steer', undefined, alice);
      await waitFor(() => streams.length === 1);
      const images = [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }];
      await runtime.steer('bob steer', images, undefined, bob);
      await runtime.followUp('alice follow-up', undefined, alice);
      streams[0]!.push({ type: 'done', reason: 'stop', message: message('done') });
      await waitFor(async () => (await authors(runtime)).length === 3);
      expect((await authors(runtime)).map((entry) => entry.type === 'message' && entry.humanAuthor)).toEqual([
        { version: 1, profileId: 'u-alice', sessionId: 'thread' },
        { version: 1, profileId: 'u-bob', sessionId: 'thread' },
        { version: 1, profileId: 'u-alice', sessionId: 'thread' },
      ]);
      const entries = await authors(runtime);
      expect(entries[1]).toMatchObject({
        message: {
          role: 'custom',
          customType: 'po-input',
          content: [{ type: 'text', text: 'bob steer' }, ...images],
          details: { sender: { kind: 'human', id: 'u-bob', name: 'bob' } },
        },
      });
      expect(
        resolveHumanIdentity.mock.calls.map(([actor]) => (actor.kind === 'member' ? actor.subject : 'owner')),
      ).toEqual(['alice', 'bob', 'alice']);
    } finally {
      await runtime.dispose();
    }
  });

  it('held and removed inputs grant nothing, and replay preserves the original actor across restart', async () => {
    const { repository, models, streams } = fixtures(true);
    // Keep the in-memory repository open while replacing the session runtime.
    vi.spyOn(repository, 'close').mockResolvedValue(undefined);
    const resolveHumanIdentity = identities();
    const options = {
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'stable-thread',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity,
    };
    let runtime = await createDirectHarnessRuntime(options);
    try {
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        doc.json = JSON.stringify({ revision: 1, paused: true, held: [] });
      }, BACKGROUND_CONTEXT);
      const removed = await runtime.enqueueAutomatic('canceled', undefined, alice);
      await runtime.enqueueAutomatic('replay bob', undefined, bob);
      expect(await authors(runtime)).toEqual([]);
      await runtime.removeQueued(removed.id);
      await runtime.dispose();
      runtime = await createDirectHarnessRuntime(options);
      await runtime.resumeQueue();
      await waitFor(async () => (await authors(runtime)).length === 1);
      expect(await authors(runtime)).toMatchObject([
        {
          humanAuthor: {
            version: 1,
            profileId: 'u-bob',
            sessionId: 'stable-thread',
          },
        },
      ]);
      expect(resolveHumanIdentity).toHaveBeenCalledTimes(2);
      streams.at(-1)?.push({ type: 'done', reason: 'stop', message: message('done') });
    } finally {
      await runtime.dispose();
    }
  });

  it('never promotes internal display claims or legacy input into trusted authors', async () => {
    const { repository, models } = fixtures(true);
    const resolveHumanIdentity = identities();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity,
    });
    try {
      await runtime.submitInternalMessage(
        {
          role: 'custom',
          customType: 'po-input',
          content: 'pretender',
          display: true,
          details: {
            sender: { kind: 'human', id: 'u-bob', name: 'bob' },
            humanAuthor: { version: 1, profileId: 'u-bob' },
          },
          timestamp: Date.now(),
        },
        'nextTurn',
      );
      await runtime.submitPrompt('legacy or forwarded input');
      expect(await authors(runtime)).toEqual([]);
      expect(resolveHumanIdentity).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('rolls back an ordinary prompt and receipt when the host generation expires during admission', async () => {
    const { repository, models, streams } = fixtures();
    let current = true;
    const resolve = identities();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: async (actor) => {
        current = false;
        return resolve(actor);
      },
    });
    try {
      const actorKey = JSON.stringify({ ...alice, orgIncarnation: 1 });
      await expect(
        runtime.submitPrompt('stale', undefined, 'steer', undefined, alice, undefined, undefined, undefined, {
          clientRequestId: 'first',
          actorKey,
          permitted: () => current,
        }),
      ).rejects.toThrow('Prompt authority changed');
      expect(await runtime.lookupPromptReceipt!('first', actorKey)).toBeUndefined();
      expect(await authors(runtime)).toEqual([]);
      expect(streams).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses unresolved trusted identities without committing authorship', async () => {
    const { repository, models } = fixtures();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: async () => {
        throw new Error('identity unavailable');
      },
    });
    try {
      await expect(runtime.submitPrompt('failed', undefined, 'steer', undefined, alice)).rejects.toThrow(
        'identity unavailable',
      );
      expect(await authors(runtime)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});

it('expires targeted Steers instead of recovering them as ordinary held queue items', async () => {
  const { repository, models } = fixtures();
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    sessionId: 'park',
    durableStorage: repository,
    models,
    model,
  });
  try {
    const conversationId = runtime.lane.id;
    const target = await runtime.harness.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversationId);
      const queue = await tx.doc(HeldQueueDoc);
      const queued = await tx.createSubmission({ conversationId, requestId: 'queue', type: 'input', status: 'queued' });
      const steer = await tx.createSubmission({ conversationId, requestId: 'steer', type: 'input', status: 'queued' });
      inbox.items.push(
        { id: queued.id, mode: 'followUp', content: 'later' },
        { id: steer.id, mode: 'steer', content: 'only now', expectedRunId: 'ended' },
      );
      queue.json = JSON.stringify({
        revision: 1,
        paused: true,
        held: [],
        inboxRevisions: { [steer.id]: { model: 1 } },
      });
      return steer.id;
    }, BACKGROUND_CONTEXT);
    expect(await runtime.parkAssistantInputs!()).toHaveLength(1);
    const submission = await runtime.harness.submission(target, BACKGROUND_CONTEXT);
    expect(await submission?.status(BACKGROUND_CONTEXT)).toMatchObject({
      status: 'unanswered',
      reason: 'target_ended',
    });
    expect((await runtime.readLifecycle()).queue.map((item) => item.text)).toEqual(['later']);
    expect((await runtime.harness.snapshot(HeldQueueDoc, BACKGROUND_CONTEXT))?.json).not.toContain('model');
  } finally {
    await runtime.dispose();
    await repository.close(BACKGROUND_CONTEXT);
  }
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Hold a completed live read while the original run ends and its replacement starts.
it.each(['collaboration steer', 'interactive steer', 'stale stop'] as const)(
  '%s cannot affect a replacement run',
  async (action) => {
    const { repository, models, streams, streamSimple } = fixtures(true);
    const abortRun = vi.fn();
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: '/tmp',
      sessionId: 'race',
      durableStorage: repository,
      models,
      model,
      resolveHumanIdentity: identities(),
      bindProviderSession: () => async () => {},
      providerLifecycle: { abortRun, turnStart: vi.fn() },
    });
    const release = barrier();
    try {
      const first = await runtime.submitPrompt('first', undefined, 'steer', undefined, alice);
      await waitFor(() => streams.length === 1);
      const target = (await runtime.readLifecycle()).operation!.id;
      let stop: ReturnType<typeof runtime.abort> | undefined;
      if (action === 'collaboration steer') {
        const expiresAt = Date.now() + 60000;
        const submit = () =>
          runtime.submitArbitrated!(
            {
              clientRequestId: 'targeted',
              expiresAt,
              message: 'only-first',
              payloadDigest: 'a'.repeat(64),
              targetOperationId: target,
            },
            'collaboration:bob',
            bob,
            async () => {},
          );
        const receipt = await submit();
        expect(receipt.status).toBe('admitted');
        await waitFor(() => streams.length === 2);
        expect(await submit()).toEqual(receipt);
        expect(streamSimple.mock.calls[1]![2]?.signal?.aborted).toBe(false);
      } else if (action === 'interactive steer') {
        const actorKey = JSON.stringify({ ...bob, orgIncarnation: 1 });
        const submit = (expectedRunId: string, actor = bob, revisions?: Record<string, number>) =>
          runtime.submitPrompt('only-first', undefined, 'steer', undefined, actor, revisions, undefined, undefined, {
            clientRequestId: 'interactive',
            actorKey,
            expectedRunId,
          });
        await expect(submit('stale')).rejects.toThrow('target_ended');
        await expect(submit(target, bob, { model: 42 })).rejects.toThrow('target_ended');
        expect(streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(false);
        expect((await runtime.readLifecycle()).queue).toEqual([]);
        const accepted = await submit(target);
        expect(await runtime.lookupPromptReceipt!('interactive', actorKey)).toEqual(accepted.ordinaryReceipt);
        await waitFor(() => streams.length === 2);
        await expect(submit(target)).rejects.toThrow('already admitted');
        expect(streamSimple.mock.calls[1]![2]?.signal?.aborted).toBe(false);
      } else {
        const read = barrier();
        const snapshot = runtime.harness.snapshot;
        runtime.harness.snapshot = new Proxy(snapshot, {
          async apply(fn, self, args) {
            const value = await Reflect.apply(fn, self, args);
            if (args[0] === LiveDoc) {
              runtime.harness.snapshot = snapshot;
              read.resolve();
              await release.promise;
            }
            return value;
          },
        });
        stop = runtime.abort(target);
        await read.promise;
      }
      if (stop) streams[0]!.push({ type: 'done', reason: 'stop', message: message('won') });
      else {
        await waitFor(() => streams.length === 2);
        expect(streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
        expect((await runtime.readLifecycle()).operation?.id).toBe(target);
        expect(JSON.stringify(streamSimple.mock.calls[0]![1])).not.toContain('only-first');
        expect(JSON.stringify(streamSimple.mock.calls[1]![1])).toContain('only-first');
        streams[1]!.push({ type: 'done', reason: 'stop', message: message('continued') });
      }
      await first.settled;
      await runtime.submitPrompt('replacement', undefined, 'steer', undefined, alice);
      await waitFor(() => streams.length === (stop ? 2 : 3));
      const successor = (await runtime.readLifecycle()).operation!.id;
      expect(successor).not.toBe(target);
      if (stop) {
        expect(abortRun).not.toHaveBeenCalled();
        release.resolve();
        await stop;
        expect(abortRun).not.toHaveBeenCalled();
        expect((await runtime.readLifecycle()).operation?.id).toBe(successor);
      }
      streams.at(-1)!.push({ type: 'done', reason: 'stop', message: message('done') });
    } finally {
      release.resolve();
      for (const stream of streams) stream.push({ type: 'done', reason: 'stop', message: message('cleanup') });
      await runtime.dispose();
      await repository.close(BACKGROUND_CONTEXT);
    }
  },
);
