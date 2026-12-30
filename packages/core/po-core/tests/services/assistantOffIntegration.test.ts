import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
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
import { createDirectHarnessRuntime } from '../../src/server/directHarnessRuntime';
import { assistantPayloadDigest, durableCollaboration } from '../../src/server/durableCollaboration';
import { peoplePayloadDigest } from '../../src/services/peopleOnlyJournal';
import { sha256 } from '../../src/services/runtimeIdentity';

it.each([false, true])(
  'drains a running SQLite session and fences admission across restart (collaboration: %s)',
  async (collaborating) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-off-'));
    const sessionId = 'assistant_off';
    const actor = { kind: 'member', issuer: 'test', subject: 'owner' } as const;
    const call = {
      principal: { sessionId, humanActor: actor, canHostOwner: false, canOwnSession: true },
      signal: new AbortController().signal,
    };
    const streamSimple = vi.fn<Models['streamSimple']>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message('pending') });
      options?.signal?.addEventListener(
        'abort',
        () =>
          stream.push({ type: 'error', reason: 'aborted', error: { ...message('aborted'), stopReason: 'aborted' } }),
        { once: true },
      );
      return stream;
    });
    const complete = vi.fn();
    const models = {
      getModels: () => [model],
      getModel: () => model,
      getAvailable: async () => [model],
      streamSimple,
      complete,
      getAuth: vi.fn(),
    } as unknown as Models;
    const options = {
      cwd: root,
      platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
      sessionId,
      model,
      models,
      resolveHumanIdentity: async () => ({ profileId: 'u-111111111111', name: 'Owner' }),
    };
    try {
      for (const resume of [false, true]) {
        const runtime = await createDirectHarnessRuntime({ ...options, resume });
        try {
          const route = { actor, current: () => true, owner: async () => true };
          const { room, delivery } = durableCollaboration(runtime, route)!;
          const key = (suffix: number) => ({
            clientRequestId: '00000000-0000-7000-8000-00000000000' + suffix,
            expiresAt: Date.now() + 60000,
            audienceRevision: 0,
            participationRevision: 0,
            payloadDigest: '',
          });
          const input = { ...key(1), intent: 'next_run' as const, message: 'later', stagedIds: [], quotes: [] };
          input.payloadDigest = assistantPayloadDigest(sessionId, input);
          if (!resume) {
            const run = runtime.prompt('work');
            await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
            if (collaborating) {
              const targetOperationId = (await runtime.readLifecycle()).operation!.id;
              const steer = {
                ...input,
                ...key(2),
                intent: 'steer' as const,
                targetOperationId: 'stale',
                message: 'adjust',
              };
              steer.payloadDigest = assistantPayloadDigest(sessionId, steer);
              await expect(delivery!.submitArbitrated(steer, call)).rejects.toThrow();
              expect(await delivery!.lookupReceipt(steer, call)).toEqual({ status: 'not_seen' });
              steer.targetOperationId = targetOperationId;
              steer.payloadDigest = assistantPayloadDigest(sessionId, steer);
              const admitted = await delivery!.submitArbitrated(steer, call);
              expect(await delivery!.submitArbitrated(steer, call)).toEqual(admitted);
              // Steering interrupts the first stream and starts its replacement before shutdown.
              await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(2));
              await expect(delivery!.submitArbitrated({ ...input, message: 'tampered' }, call)).rejects.toThrow();
              const [next, retry] = await Promise.all([
                delivery!.submitArbitrated(input, call),
                delivery!.submitArbitrated(input, call),
              ]);
              expect(next).toEqual(retry);
              const changed = { ...input, message: 'changed' };
              changed.payloadDigest = assistantPayloadDigest(sessionId, changed);
              await expect(delivery!.submitArbitrated(changed, call)).rejects.toThrow();
              expect((await runtime.readLifecycle()).queue.filter((item) => item.id === next.eventId)).toHaveLength(1);
              expect(await delivery!.lookupReceipt(input, call)).toEqual(next);
              await expect(
                room!.lookupMessageWindow({ journal: 'assistant', eventId: next.eventId, limit: 1 }, call),
              ).rejects.toThrow('This collaboration operation is unavailable.');
              const post = { ...input, ...key(3), message: 'private note' };
              post.payloadDigest = peoplePayloadDigest(sessionId, post);
              const source = await delivery!.postHumanMessage(post, call);
              const share = { ...key(4), sourceEventId: source.eventId, excerptDigest: sha256(post.message) };
              share.payloadDigest = peoplePayloadDigest(sessionId, share);
              const other = durableCollaboration(runtime, { ...route, actor: { ...actor, subject: 'other' } })!;
              await expect(other.delivery!.shareHumanMessageWithAssistant(share, call)).rejects.toThrow();
              expect(await other.delivery!.lookupReceipt(input, call)).toEqual({ status: 'not_seen' });
              const shared = await delivery!.shareHumanMessageWithAssistant(share, call);
              expect(await delivery!.lookupReceipt(share, call)).toEqual(shared);
              const collision = { ...post, clientRequestId: input.clientRequestId };
              collision.payloadDigest = peoplePayloadDigest(sessionId, collision);
              await expect(delivery!.postHumanMessage(collision, call)).rejects.toThrow();
            }
            await expect(
              room!.setAssistantParticipation({ state: 'off', expectedRevision: 0 }, call),
            ).resolves.toMatchObject({ state: 'pending-off' });
            await expect(runtime.navigateTree(null, { summarize: true })).rejects.toThrow(
              'An operation is already running',
            );
            await runtime.setAgentLock(true);
            await run;
            await vi.waitFor(async () => expect(await runtime.assistantParticipation?.()).toBe('off'));
            await runtime.setAgentLock(false);
          }
          if (collaborating) expect(await delivery!.lookupReceipt(input, call)).toMatchObject({ status: 'admitted' });
          await expect(delivery!.submitArbitrated(input, call)).rejects.toThrow();
          expect(runtime.agentLocked()).toBe(false);
          await expect(runtime.submitPrompt('blocked')).rejects.toThrow('assistant_off');
          await expect(runtime.submitInternalMessage('background')).rejects.toThrow('assistant_off');
          await expect(runtime.navigateTree(null, { summarize: true })).rejects.toThrow('assistant_off');
          // Only the two next-run messages should survive shutdown and restart.
          expect((await runtime.readLifecycle()).queue.map(({ text }) => text)).toEqual(
            collaborating ? ['later', 'private note'] : [],
          );
          await expect(runtime.navigateTree(null, { summarize: false })).resolves.toMatchObject({ cancelled: false });
          expect(streamSimple).toHaveBeenCalledTimes(collaborating ? 2 : 1);
          expect(complete).not.toHaveBeenCalled();
        } finally {
          await runtime.dispose();
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
