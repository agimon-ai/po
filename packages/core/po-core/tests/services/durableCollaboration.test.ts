import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, DURABLE_BACKGROUND_CONTEXT, openSqliteSessionStorage } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { durableCollaboration } from '../../src/server/durableCollaboration';
import { remoteSessionChat } from '../../src/server/headlessCollaboration';
import { prepareSessionParticipation } from '../../src/server/sessionParticipation';
import { peoplePayloadDigest } from '../../src/services/peopleOnlyJournal';
import type { DirectHarnessRuntime } from '../../src/types/server/directHarnessRuntime';

it('isolates people posts from the harness, retains off and scopes receipts after SQLite reopen', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-people-'));
  const sessionId = 'room';
  const key = { clientRequestId: '00000000-0000-7000-8000-000000000001', expiresAt: Date.now() + 60000 };
  const input = {
    ...key,
    participationRevision: 1,
    audienceRevision: 0,
    message: 'people-only-sentinel',
    stagedIds: [],
    quotes: [],
    payloadDigest: '',
  };
  input.payloadDigest = peoplePayloadDigest(sessionId, input);
  try {
    for (const reopen of [false, true]) {
      const db = await openSqliteSessionStorage(
        { sessionsRoot, sessionId, historyOwnership: createHistoryOwnership() },
        DURABLE_BACKGROUND_CONTEXT,
      );
      try {
        const binding = await prepareSessionParticipation(
          { storage: db.storage, assertWritable: () => {}, release: async () => {} },
          sessionId,
        );
        expect(binding).toBeDefined();
        const runtime = {
          readLifecycle: vi.fn(async () => ({ operation: null, queue: [{ id: 'held' }] })),
          ownsQueued: async (actor: { subject: string }, id: string) => actor.subject === 'bob' && id === 'held',
          parkAssistantInputs: vi.fn(async () => ['internal']),
          submitPrompt: vi.fn(),
          lookupDeliveryReceipt: async () => ({ status: 'not_seen' }),
          abort: vi.fn(),
          ownsOperation: async (actor: { subject: string }) => actor.subject === 'bob',
        } as unknown as DirectHarnessRuntime;
        binding!.attach(runtime);
        const notifyAttention = vi.fn(async () => {
          throw new Error('transport offline');
        });
        const viewer = (subject: string, current = () => true) => {
          const actor = { kind: 'member' as const, issuer: 'test', subject };
          const owner = subject === 'alice';
          const handlers = durableCollaboration(runtime, {
            actor,
            current,
            notifyAttention,
            owner: async () => owner,
            audience: async () => ({ hostMode: 'team', grantActorIds: [JSON.stringify(['test', 'bob'])] }),
            validateRecipients: async (_, ids) => ids.every((id) => id === JSON.stringify(['test', 'bob'])),
          })!;
          const call = {
            principal: { sessionId, humanActor: actor, canHostOwner: false, canOwnSession: owner },
            signal: new AbortController().signal,
          };
          return {
            summary: handlers.summary!,
            addressed: handlers.addressed!,
            data: handlers.data!,
            room: handlers.room!,
            delivery: handlers.delivery!,
            call,
          };
        };
        const alice = viewer('alice');
        const bob = viewer('bob');
        const bobId = JSON.stringify(['test', 'bob']);
        expect(await bob.summary.readSummary({}, bob.call)).not.toHaveProperty('grantActorIds');
        const before = Date.now();
        const lease = await bob.room.heartbeatPresenceLease({ leaseId: 'foreground' }, bob.call);
        expect(lease.expiresAt).toBeGreaterThanOrEqual(before + 30000);
        expect(lease.expiresAt).toBeLessThanOrEqual(Date.now() + 30000);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(lease.expiresAt - 1000);
        try {
          let connected = true;
          const second = viewer('bob', () => connected);
          await second.room.heartbeatPresenceLease({ leaseId: 'tablet' }, second.call);
          const present = async () => (await alice.summary.readSummary({}, alice.call)).presentActorIds;
          expect(await present()).toEqual([bobId]);
          clock.mockReturnValue(lease.expiresAt);
          expect(await present()).toEqual([bobId]);
          connected = false;
          expect(await present()).toEqual([]);
        } finally {
          clock.mockRestore();
        }
        await bob.room.heartbeatPresenceLease({ leaseId: 'foreground' }, bob.call);
        expect(await alice.summary.readSummary({}, alice.call)).toMatchObject({
          grantActorIds: [bobId],
          presentActorIds: [bobId],
        });
        const invalid = { ...input, recipientIds: ['missing'] };
        invalid.payloadDigest = peoplePayloadDigest(sessionId, invalid);
        expect(invalid.payloadDigest).not.toBe(input.payloadDigest);
        await expect(alice.addressed.postHumanMessage(invalid, alice.call)).rejects.toThrow();
        const upload = { fileName: 'private.txt', mediaType: 'text/plain', base64: 'c2VudGluZWw=' };
        const state = await alice.data.readRoom({}, alice.call);
        expect(state).toMatchObject({ state: reopen ? 'off' : 'on', canOwnSession: true, canInteract: true });
        await expect(bob.data.readRoom({}, bob.call)).resolves.toMatchObject({ canOwnSession: false });
        await expect(
          alice.data.stageHumanAttachment({ ...upload, fileName: '../escape' }, alice.call),
        ).rejects.toThrow();
        const stage = await alice.data.stageHumanAttachment(upload, alice.call);
        await expect(bob.data.cancelHumanAttachment({ stagedId: stage.stagedId }, bob.call)).rejects.toThrow();
        await expect(bob.data.readHumanAttachment({ attachmentId: stage.stagedId }, bob.call)).rejects.toThrow();
        await alice.data.cancelHumanAttachment({ stagedId: stage.stagedId }, alice.call);
        const run = { scope: 'operation' as const, targetOperationId: 'op' };
        const lifecycle = vi.mocked(runtime.readLifecycle);
        const active = {
          operation: { id: 'op', kind: 'run', status: 'open' },
          queue: [],
          revision: 1,
          paused: false,
        } as Awaited<ReturnType<DirectHarnessRuntime['readLifecycle']>>;
        lifecycle.mockResolvedValueOnce(active).mockResolvedValueOnce(active).mockResolvedValueOnce(active);
        await expect(bob.delivery.abortScoped({ scope: 'all' }, bob.call)).rejects.toThrow();
        await expect(bob.delivery.abortScoped({ ...run, targetOperationId: 'old' }, bob.call)).rejects.toThrow();
        expect(runtime.abort).not.toHaveBeenCalled();
        await bob.delivery.abortScoped(run, bob.call);
        expect(runtime.abort).toHaveBeenCalledWith('op');
        if (!reopen) {
          await expect(
            bob.room.setAssistantParticipation({ state: 'off', expectedRevision: 0 }, bob.call),
          ).rejects.toThrow();
          await expect(
            alice.room.setAssistantParticipation({ state: 'off', expectedRevision: 0 }, alice.call),
          ).resolves.toEqual({ state: 'off', revision: 1 });
          await alice.delivery.postHumanMessage(input, alice.call);
        }
        expect(await binding!.hooks.assistantParticipation()).toBe('off');
        const receipt = await alice.delivery.lookupReceipt(key, alice.call);
        expect(receipt.status).toBe('admitted');
        await expect(
          alice.delivery.lookupReceipt({ ...key, expiresAt: key.expiresAt + 10000 }, alice.call),
        ).resolves.toEqual(receipt);
        await expect(bob.delivery.lookupReceipt(key, bob.call)).resolves.toEqual({ status: 'not_seen' });
        await expect(alice.delivery.postHumanMessage(input, alice.call)).resolves.toEqual(receipt);
        const page = await bob.room.readPeopleJournalPage({ limit: 20 }, bob.call);
        expect(page.events).toHaveLength(1);
        expect(page.events[0]?.body).toBe(input.message);
        const eventId = page.events[0]!.eventId;
        await expect(
          bob.room.lookupMessageWindow({ journal: 'assistant', eventId, limit: 1 }, bob.call),
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(
          bob.room.lookupMessageWindow({ journal: 'people_only', eventId, limit: 1 }, bob.call),
        ).resolves.toEqual({ journal: 'people_only', eventIds: [eventId] });
        if (reopen) {
          const targeted = { ...input, clientRequestId: '00000000-0000-7000-8000-000000000003', recipientIds: [bobId] };
          targeted.payloadDigest = peoplePayloadDigest(sessionId, targeted);
          const admitted = await alice.addressed.postHumanMessage(targeted, alice.call);
          expect(notifyAttention).toHaveBeenCalledExactlyOnceWith({
            sessionId,
            recipientId: bobId,
            eventId: admitted.eventId,
            kind: 'mention',
          });
          await expect(alice.addressed.postHumanMessage(targeted, alice.call)).resolves.toEqual(admitted);
          const summary = await bob.summary.readSummary({}, bob.call);
          expect(summary.attention).toMatchObject([{ kind: 'mention', messageId: admitted.eventId }]);
          expect(JSON.stringify(summary)).not.toContain(input.message);
          expect((await alice.summary.readSummary({}, alice.call)).attention).toEqual([]);
          await bob.room.ackMention({ mentionId: summary.attention[0]!.mentionId }, bob.call);
          expect((await bob.summary.readSummary({}, bob.call)).attention).toEqual([]);
          await alice.room.setAssistantParticipation({ state: 'on', expectedRevision: 1 }, alice.call);
          const request = { queueId: 'held', action: 'reauthorize' as const };
          await expect(alice.delivery.mutateQueued(request, alice.call)).rejects.toThrow();
          expect(await binding!.hooks.canDispatchAssistantInput('held')).toBe(false);
          await bob.delivery.mutateQueued(request, bob.call);
          expect(await binding!.hooks.canDispatchAssistantInput('held')).toBe(true);
          expect(await binding!.hooks.canDispatchAssistantInput('internal')).toBe(false);
        }
        if (reopen) {
          let level = 'view';
          const chat = remoteSessionChat(
            { session: () => ({ host: { runtime } }) } as never,
            sessionId,
            { kind: 'member', issuer: 'test', subject: 'bob' },
            (write) => level === 'interact' || (!write && level === 'view'),
            new AbortController().signal,
          )!;
          expect(await chat.readRoom()).toMatchObject({ actorId: bobId, canOwnSession: false, canInteract: false });
          expect(chat).not.toHaveProperty('submitArbitrated');
          expect(chat).not.toHaveProperty('decideApproval');
          await expect(chat.postHumanMessage(input)).rejects.toThrow();
          level = 'interact';
          const message = await chat.postHumanMessage(input);
          await expect(chat.postHumanMessage(input)).resolves.toEqual(message);
          const events = (await chat.readPeopleJournalPage({ limit: 20 })).events;
          expect(events.filter((event) => event.actorId === bobId)).toMatchObject([
            { eventId: message.eventId, body: input.message },
          ]);
          level = 'none';
          await expect(chat.readPeopleJournalPage({ limit: 20 })).rejects.toThrow();
        }
        expect(runtime.submitPrompt).not.toHaveBeenCalled();
        expect((await db.storage.scanConversations({}, 10, undefined, DURABLE_BACKGROUND_CONTEXT)).items).toHaveLength(
          0,
        );
      } finally {
        await db.session.close(DURABLE_BACKGROUND_CONTEXT);
        await db.historyLease.release();
      }
    }
  } finally {
    await fs.rm(sessionsRoot, { recursive: true, force: true });
  }
});
