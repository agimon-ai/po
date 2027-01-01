import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PoHeadlessPromptAdmissionError } from '@agimon-ai/po-core/headless';
import type { PoSessionCommunicationEndpoint } from '@agimon-ai/po-core/hubChannel';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import {
  createSessionDeliveryService,
  PO_SESSION_DELIVERY_CONTRACT,
  provideSessionDeliveryService,
  type PoSessionDeliveryService,
  type PoSessionInboxEntry,
  type SessionDeliveryServiceOptions,
} from '@agimon-ai/po-session';
import { Clock, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildInboxDigestPayload } from '../src/services/logbook';
import { deliveryStorage } from '../src/services/networkDatabase/delivery';
import { openDelivery } from './deliveryDatabase';
import { replayDatabase } from './replayDatabase';

interface TestCommunications {
  readonly published: unknown[];
  bind(sessionId: string): PoSessionCommunicationEndpoint;
}

function createDirectEvents(): TestCommunications {
  const records = new Map<
    string,
    {
      listeners: Map<string, Set<(sourceSessionId: string, payload: unknown) => void>>;
      readyListeners: Set<(peerSessionId: string) => void>;
      ready: boolean;
    }
  >();
  const published: unknown[] = [];
  return {
    published,
    bind(sessionId) {
      const listeners = new Map<string, Set<(sourceSessionId: string, payload: unknown) => void>>();
      const readyListeners = new Set<(peerSessionId: string) => void>();
      const record = { listeners, readyListeners, ready: false };
      records.set(sessionId, record);
      return {
        sessionId,
        publish(targetSessionId, type, payload) {
          published.push(payload);
          const target = records.get(targetSessionId);
          if (target?.ready !== true) return false;
          for (const listener of target.listeners.get(type) ?? []) listener(sessionId, payload);
          return true;
        },
        subscribe(type, listener) {
          const current = listeners.get(type) ?? new Set();
          current.add(listener);
          listeners.set(type, current);
          return () => current.delete(listener);
        },
        onPeerReady(listener) {
          readyListeners.add(listener);
          if (!record.ready) {
            record.ready = true;
            for (const peer of records.values()) {
              if (peer.ready) for (const peerListener of peer.readyListeners) peerListener(sessionId);
            }
          }
          for (const [peerSessionId, peer] of records)
            if (peer.ready && peerSessionId !== sessionId) listener(peerSessionId);
          return () => readyListeners.delete(listener);
        },
        close() {
          records.delete(sessionId);
        },
      };
    },
  };
}

const temporaryDirectories: string[] = [];
const services: PoSessionDeliveryService[] = [];
const scopes: PoServerScope[] = [];

async function openSession(): Promise<PoServerScope> {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  return scope;
}

function temporaryDatabase(name: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-delivery-'));
  temporaryDirectories.push(directory);
  return path.join(directory, `${name}.sqlite`);
}

async function deliveryService(
  options: Omit<SessionDeliveryServiceOptions, 'storage' | 'onError'> & {
    readonly databasePath: string;
    readonly onError?: SessionDeliveryServiceOptions['onError'];
  },
): Promise<PoSessionDeliveryService> {
  const { databasePath, ...rest } = options;
  return createSessionDeliveryService({
    onError: vi.fn(),
    ...rest,
    storage: await openDelivery(databasePath),
  });
}

afterEach(async () => {
  const results = await Promise.allSettled(services.splice(0).map((service) => service.close()));
  results.push(...(await Promise.allSettled(scopes.splice(0).map((scope) => scope.dispose()))));
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length) throw new AggregateError(failures, 'Session delivery test teardown failed');
});

describe('session delivery', () => {
  it('limits manager search to attributed messages between current members', async () => {
    const connection = await replayDatabase(temporaryDatabase('team'));

    const events = createDirectEvents();
    const open = (recipientKey: string) =>
      createSessionDeliveryService({
        storage: deliveryStorage(connection),
        recipientKey,
        communication: events.bind(recipientKey),
        authorizePeer: () => true,
        admitPrompt: async () => undefined,
        onError: vi.fn(),
      });
    const sender = await open('a');
    const manager = await open('lead');
    try {
      const team = ['lead', 'a', 'b'];
      for (const [id, recipientKey, orgManager] of [
        ['one', 'b', 'lead'],
        ['two', 'lead', 'lead'],
        ['three', 'b', 'other'],
        ['four', 'outside', 'lead'],
      ]) {
        await sender.deliver({
          deliveryId: id,
          recipientKey,
          kind: 'ask',
          prompt: id,
          deferPublish: true,
          metadata: {
            orgManager,
            customDetails: JSON.stringify({ kind: 'ask', requestId: id, message: 'Launch ' + id }),
          },
        });
      }
      expect(await manager.managedMessages!(team, { search: 'LAUNCH', offset: 1, limit: 1 })).toMatchObject([
        { id: 'one', from: 'a', to: 'b', text: 'Launch one' },
      ]);
      expect(await manager.managedMessages!(team, { sessionId: 'b' })).toHaveLength(1);
      expect(await manager.managedMessages!(['lead', 'a'], {})).toMatchObject([{ id: 'two' }]);
      expect(await manager.managedMessages!(team, { search: 'missing' })).toEqual([]);
      expect(await sender.managedMessages!(team, {})).toEqual([]);
    } finally {
      await sender.close();
      await manager.close();
      await connection.close();
    }
  });

  it('isolates equal delivery IDs and concurrent claims on one borrowed connection', async () => {
    const connection = await replayDatabase(temporaryDatabase('shared'));
    const exec = vi.spyOn(connection.raw, 'exec');

    const close = vi.spyOn(connection, 'close');
    const events = createDirectEvents();
    const errors = vi.fn();
    const open = (recipientKey: string) =>
      createSessionDeliveryService({
        storage: deliveryStorage(connection),
        recipientKey,
        communication: events.bind(recipientKey),
        authorizePeer: () => true,
        admitPrompt: async () => undefined,
        onError: errors,
      });
    const [a, b] = await Promise.all([open('a'), open('b')]);
    try {
      const ask = { deliveryId: 'same', kind: 'ask', recipientKey: 'offline', deferPublish: true };
      await Promise.all([a.deliver({ ...ask, prompt: 'A' }), b.deliver({ ...ask, prompt: 'B' })]);
      expect(await a.outboxEnvelope?.('same')).toMatchObject({ prompt: 'A' });
      expect(await b.outboxEnvelope?.('same')).toMatchObject({ prompt: 'B' });
      const envelope = { deliveryId: 'reply:same', kind: 'reply', prompt: 'A', delivery: 'prompt', metadata: {} };
      await Promise.all([1, 2].map(() => a.receive!('peer', 'po/session-delivery/envelope', envelope)));
      await vi.waitFor(async () => expect(await a.inbox({ state: 'admitted' })).toHaveLength(1));
      expect(await b.inbox()).toEqual([]);
      const query = { kind: 'ask', replyKind: 'reply' };
      expect((await a.openAskCandidatePage?.(query))?.entries).toHaveLength(0);
      expect((await b.openAskCandidatePage?.(query))?.entries).toHaveLength(1);
      expect(await b.consume('reply:same')).toBe(false);
      expect(
        (await Promise.all([a.consume('reply:same'), a.consume('reply:same')])).sort((a, b) => Number(a) - Number(b)),
      ).toEqual([false, true]);
    } finally {
      await Promise.all([a.close(), b.close()]);
      expect(close).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      await connection.close();
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it('stays reachable before opening and shares acquisition for concurrent first envelopes', async () => {
    const scope = await openSession();
    const events = createDirectEvents();
    const path = temporaryDatabase('fresh');
    const openStorage = vi.fn(() => openDelivery(path));
    const admitPrompt = vi.fn(async () => undefined);
    const { service, close } = await provideSessionDeliveryService(scope.service(), {
      recipientKey: 'child',
      communication: events.bind('child'),
      openStorage,
      authorizePeer: (peer) => peer === 'parent',
      admitPrompt,
      onError: vi.fn(),
    });
    const sender = events.bind('parent');
    const kind = 'po/session-delivery/envelope';
    const payload = { deliveryId: 'first', kind: 'task', prompt: 'Hello', delivery: 'prompt', metadata: {} };
    await service.receive?.('blocked', kind, payload);
    await service.readmit();
    await service.reauthorize?.();
    expect(await service.inbox()).toEqual([]);
    expect(await service.sent({ since: 0 })).toEqual([]);
    expect(openStorage).not.toHaveBeenCalled();
    expect(sender.publish('child', kind, payload)).toBe(true);
    expect(sender.publish('child', kind, { ...payload, deliveryId: 'second' })).toBe(true);
    await vi.waitFor(() => expect(admitPrompt).toHaveBeenCalledTimes(2));
    expect(openStorage).toHaveBeenCalledTimes(1);
    await close();
    await expect(service.record({ recipientKey: 'parent', kind: 'task' })).rejects.toThrow('closed');
  });

  it('retries failed lazy startup and closes a racing acquisition once', async () => {
    const scope = await openSession();
    const database = await openDelivery(temporaryDatabase('racing'));
    const closed = vi.spyOn(database, 'close');
    const openStorage = vi.fn(async () => database).mockRejectedValueOnce(new Error('busy'));
    const { service, close } = await provideSessionDeliveryService(scope.service(), {
      recipientKey: 'child',
      communication: createDirectEvents().bind('child'),
      openStorage,
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
      onError: vi.fn(),
    });
    const entry = { recipientKey: 'parent', kind: 'task' };
    await expect(service.record(entry)).rejects.toThrow('busy');
    const writing = service.record(entry);
    await Promise.all([expect(writing).rejects.toThrow('closed'), close()]);
    await service.close();
    expect(openStorage).toHaveBeenCalledTimes(2);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('bounds durable flood replay, serializes admissions and drains beyond the first page', async () => {
    const databasePath = temporaryDatabase('flood');
    const events = createDirectEvents();
    const options = {
      recipientKey: 'child',
      authorizePeer: () => true,
      communication: events.bind('child'),
      onError: vi.fn(),
    };
    // This is a reopened endpoint. Consume its first self-ready wake before measuring replay.
    options.communication.onPeerReady(() => {})();
    // Seed the pre-hold schema to verify additive migration does not lose pending work.
    const seed = await replayDatabase(databasePath);
    await seed.raw.exec(`

      WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<513)
      INSERT INTO agimon_ai_po_network_32181186_inbox(session_key,delivery_id,sender_key,recipient_key,kind,prompt,delivery_mode,metadata_json,state,created_at,updated_at,consumed_at) SELECT 'child', 'id:'||n,'parent','child','message','Hi','prompt','{}',
      CASE WHEN n<=128 THEN 'recovery_required' ELSE 'accepted' END,1,1,NULL FROM ids;
      INSERT INTO agimon_ai_po_network_32181186_outbox(session_key,delivery_id,recipient_key,kind,prompt,delivery_mode,metadata_json,state,recipient_state,created_at,acknowledged_at) SELECT 'child', delivery_id,'offline',kind,prompt,delivery_mode,metadata_json,'queued',NULL,1,NULL FROM agimon_ai_po_network_32181186_inbox;`);
    await seed.close();
    const database = await openDelivery(databasePath);
    const pages = vi.spyOn(database, 'inboxPage');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admitted: string[] = [];
    const service = await createSessionDeliveryService({
      ...options,
      storage: database,
      admitPrompt: async (_, __, id) => {
        admitted.push(id);
        await gate;
      },
    });
    services.push(service);
    try {
      await vi.waitFor(() => expect(events.published).toHaveLength(642));
      expect(admitted).toEqual(['id:129']);
      expect(pages.mock.calls.filter(([, state]) => state === 'accepted')).toHaveLength(1);
      await service.readmit();
    } finally {
      release();
    }
    await vi.waitFor(() => expect(admitted).toHaveLength(385), { timeout: 5000 });
    expect(new Set(admitted).size).toBe(385);
    expect(await service.sent({ since: 0 })).toHaveLength(513);
    expect(await service.inbox({ state: 'admitted' })).toHaveLength(385);
    for (const result of pages.mock.results) expect((await result.value).length).toBeLessThanOrEqual(32);
    expect(options.onError).not.toHaveBeenCalled();
  });

  it('admits later rows past multiple refused pages and replays refusals in order after close', async () => {
    const databasePath = temporaryDatabase('refusals');
    const attempts: string[] = [];
    const receiver = await deliveryService({
      databasePath,
      recipientKey: 'child',
      communication: createDirectEvents().bind('child'),
      authorizePeer: () => true,
      admitPrompt: async (_, __, id) => {
        attempts.push(id);
        if (Number(id) >= 65) return;
        throw new PoHeadlessPromptAdmissionError({ cause: new Error('busy') });
      },
    });
    services.push(receiver);
    for (let n = 0; n < 96; n++)
      await receiver.receive!('parent', 'po/session-delivery/envelope', {
        deliveryId: String(n),
        kind: 'message',
        prompt: 'Hi',
        delivery: 'prompt',
        metadata: {},
      });
    await vi.waitFor(() => expect(attempts).toEqual(Array.from({ length: 96 }, (_, i) => String(i))));
    expect(await receiver.inbox({ state: 'admitting' })).toHaveLength(65);
    expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(31);
    await receiver.close();
    const admitted: string[] = [];
    const restarted = await deliveryService({
      databasePath,
      recipientKey: 'child',
      communication: createDirectEvents().bind('child'),
      authorizePeer: () => true,
      admitPrompt: async (_, __, id) => {
        admitted.push(id);
      },
    });
    services.push(restarted);
    await vi.waitFor(() => expect(admitted).toEqual(Array.from({ length: 65 }, (_, i) => String(i))));
    expect(attempts).toHaveLength(96);
  });

  it('retries every refused page serially in durable order without restarting', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const ids = Array.from({ length: 65 }, (_, i) => String(i));
        const attempts: string[] = [];
        const receiver = yield* Effect.promise(() =>
          deliveryService({
            clock,
            databasePath: temporaryDatabase('retry-pages'),
            recipientKey: 'child',
            communication: createDirectEvents().bind('child'),
            authorizePeer: () => true,
            admitPrompt: async (_, __, id) => {
              attempts.push(id);
              if (attempts.length <= ids.length) throw new PoHeadlessPromptAdmissionError({ cause: new Error('busy') });
            },
          }),
        );
        services.push(receiver);
        yield* Effect.promise(async () => {
          for (const deliveryId of ids)
            await receiver.receive!('parent', 'po/session-delivery/envelope', {
              deliveryId,
              kind: 'message',
              prompt: 'Hi',
              delivery: 'prompt',
              metadata: {},
            });
          await vi.waitFor(() => expect(attempts).toEqual(ids));
        });
        yield* TestClock.adjust(4999);
        expect(attempts).toEqual(ids);
        yield* TestClock.adjust(1);
        yield* Effect.promise(() => vi.waitFor(() => expect(attempts).toEqual([...ids, ...ids])));
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it('persists, admits, acknowledges, and supports metadata inbox consumption', async () => {
    const directEvents = createDirectEvents();
    const admit = vi.fn(async () => undefined);
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    services.push(sender, receiver);

    await sender.deliver({
      deliveryId: 'delivery-1',
      recipientKey: 'child',
      kind: 'spawn-task',
      prompt: 'Implement the task',
      metadata: { worktreeId: 'tree-1', fromRole: 'parent' },
    });

    await vi.waitFor(async () => expect((await sender.outbox('delivery-1'))?.recipientState).toBe('admitted'));
    expect(admit).toHaveBeenCalledOnce();
    expect(admit).toHaveBeenCalledWith(
      'Implement the task',
      'prompt',
      'delivery-1',
      {
        worktreeId: 'tree-1',
        fromRole: 'parent',
      },
      { senderKey: 'parent', kind: 'spawn-task' },
    );
    expect(await receiver.inbox({ kind: 'spawn-task', metadata: { worktreeId: 'tree-1' }, consumed: false })).toEqual([
      expect.objectContaining({
        deliveryId: 'delivery-1',
        senderKey: 'parent',
        state: 'admitted',
        metadata: { worktreeId: 'tree-1', fromRole: 'parent' },
      }),
    ]);
    expect(await receiver.consume('delivery-1')).toBe(true);
    expect(await receiver.consume('delivery-1')).toBe(false);
    expect(await receiver.inbox({ consumed: true })).toHaveLength(1);
  });

  it('rejects unauthorized recipients and ignores unauthorized senders', async () => {
    const directEvents = createDirectEvents();
    const blocked = await deliveryService({
      databasePath: temporaryDatabase('blocked'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => false,
      admitPrompt: async () => undefined,
    });
    const admit = vi.fn(async () => undefined);
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => false,
      admitPrompt: admit,
    });
    const attacker = await deliveryService({
      databasePath: temporaryDatabase('attacker'),
      recipientKey: 'attacker',
      communication: directEvents.bind('attacker'),
      authorizePeer: (peer) => peer === 'child',
      admitPrompt: async () => undefined,
    });
    services.push(blocked, receiver, attacker);

    await expect(blocked.deliver({ recipientKey: 'child', kind: 'message', prompt: 'No' })).rejects.toThrow(
      /not an authorized communication peer/u,
    );
    await attacker.deliver({ recipientKey: 'child', kind: 'message', prompt: 'No' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(admit).not.toHaveBeenCalled();
    expect(await receiver.inbox()).toEqual([]);
  });
  it('does not retry a queued message after its communication authority is removed', async () => {
    const directEvents = createDirectEvents();
    let allowed = true;
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => allowed,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    await sender.deliver({ deliveryId: 'removed', recipientKey: 'child', kind: 'message', prompt: 'Do not replay' });
    allowed = false;

    const admit = vi.fn(async () => undefined);
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    services.push(receiver);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(admit).not.toHaveBeenCalled();
    expect(await receiver.inbox()).toEqual([]);
    expect((await sender.outbox('removed'))?.state).toBe('revoked');
  });

  it('rechecks authority immediately before admission and acknowledges final revocation', async () => {
    const directEvents = createDirectEvents();
    const admit = vi.fn(async () => undefined);
    let checks = 0;
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('recipient-race'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => ++checks === 1,
      admitPrompt: admit,
    });
    services.push(receiver);
    await receiver.receive!('parent', 'po/session-delivery/envelope', {
      deliveryId: 'revoked-before-admit',
      kind: 'message',
      prompt: 'Do not admit',
      delivery: 'prompt',
      metadata: {},
    });
    await vi.waitFor(async () => expect((await receiver.inbox())[0]?.state).toBe('revoked'));
    expect(admit).not.toHaveBeenCalled();
    expect(checks).toBe(2);
    expect(directEvents.published).toContainEqual({ deliveryId: 'revoked-before-admit', state: 'revoked' });
  });

  it('rechecks authority before the first publish and never resurrects a revoked id', async () => {
    const directEvents = createDirectEvents();
    let checks = 0;
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender-race'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => ++checks === 1,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    const request = { deliveryId: 'first-send-revoked', recipientKey: 'child', kind: 'message', prompt: 'No' };
    await sender.deliver(request);
    expect((await sender.outbox(request.deliveryId))?.state).toBe('revoked');
    expect(await sender.waitForAdmission(request.deliveryId)).toBe('revoked');
    expect(directEvents.published).toEqual([]);
    await sender.receive!('child', 'po/session-delivery/ack', { deliveryId: request.deliveryId, state: 'admitted' });
    expect((await sender.outbox(request.deliveryId))?.state).toBe('revoked');
  });

  it('replays every queued envelope when a recipient announces readiness', async () => {
    const directEvents = createDirectEvents();
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    await sender.deliver({ deliveryId: 'one', recipientKey: 'child', kind: 'message', prompt: 'One' });
    await sender.deliver({ deliveryId: 'two', recipientKey: 'child', kind: 'message', prompt: 'Two' });

    const admit = vi.fn(async () => undefined);
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    services.push(receiver);

    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(2));
    expect(admit).toHaveBeenCalledTimes(2);
    expect((await sender.outbox('one'))?.recipientState).toBe('admitted');
    expect((await sender.outbox('two'))?.recipientState).toBe('admitted');
  });
  it('does not admit a duplicate delivery id twice and acknowledges its current state', async () => {
    const directEvents = createDirectEvents();
    const admit = vi.fn(async () => undefined);
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    const conflictingSender = await deliveryService({
      databasePath: temporaryDatabase('conflicting-sender'),
      recipientKey: 'other-parent',
      communication: directEvents.bind('other-parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    services.push(sender, receiver, conflictingSender);

    const request = { deliveryId: 'same-id', recipientKey: 'child', kind: 'message', prompt: 'Hello' } as const;
    await sender.deliver(request);
    await vi.waitFor(async () => expect((await sender.outbox('same-id'))?.recipientState).toBe('admitted'));
    await sender.deliver(request);
    await expect(sender.deliver({ ...request, prompt: 'Changed' })).rejects.toThrow(/another envelope/u);
    await conflictingSender.deliver({ ...request, prompt: 'Changed' });
    await vi.waitFor(async () => expect(admit).toHaveBeenCalledTimes(1));
    expect((await conflictingSender.outbox('same-id'))?.state).toBe('queued');

    expect(await receiver.inbox()).toHaveLength(1);
    expect(await sender.outbox('same-id')).toEqual({
      deliveryId: 'same-id',
      recipientKey: 'child',
      kind: 'message',
      metadata: {},
      state: 'acknowledged',
      recipientState: 'admitted',
    });
  });

  it('converges after restarting a recipient whose committed admission lost its final acknowledgement', async () => {
    const directEvents = createDirectEvents();
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    const admit = vi.fn(async () => ({ heldAtAdmission: 'stopped' as const }));
    const receiverCommunication = directEvents.bind('child');
    let dropped = false;
    const receiverPath = temporaryDatabase('receiver');
    const receiver = await deliveryService({
      databasePath: receiverPath,
      recipientKey: 'child',
      communication: {
        ...receiverCommunication,
        publish(target, type, payload) {
          if (!dropped && target === 'parent' && (payload as { state?: string }).state === 'admitted') {
            dropped = true;
            return true;
          }
          return receiverCommunication.publish(target, type, payload);
        },
      },
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    services.push(sender, receiver);

    await sender.deliver({ deliveryId: 'lost-final', recipientKey: 'child', kind: 'message', prompt: 'Once' });
    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(1));
    expect((await sender.outbox('lost-final'))?.recipientState).toBe('admitting');
    expect(dropped).toBe(true);

    // Reopen the recipient's durable state without changing the original request ID.
    await receiver.close();
    const restarted = await deliveryService({
      databasePath: receiverPath,
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
    });
    services.push(restarted);
    await sender.deliver({ deliveryId: 'lost-final', recipientKey: 'child', kind: 'message', prompt: 'Once' });
    await expect(sender.waitForAdmission('lost-final')).resolves.toBe('admitted');
    expect(await sender.outbox('lost-final')).toMatchObject({ heldAtAdmission: 'stopped' });
    expect(admit).toHaveBeenCalledOnce();
  });

  it('retries while unsettled and parks with no queries when settled', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const directEvents = createDirectEvents();
        const database = yield* Effect.promise(() => openDelivery(temporaryDatabase('sender')));
        const queries = vi.spyOn(database, 'unsettled');
        const sender = yield* Effect.promise(() =>
          createSessionDeliveryService({
            clock,
            storage: database,
            recipientKey: 'parent',
            onError: vi.fn(),
            communication: directEvents.bind('parent'),
            authorizePeer: () => true,
            admitPrompt: async () => undefined,
          }),
        );
        services.push(sender);

        yield* Effect.promise(() =>
          sender.deliver({ deliveryId: 'later', recipientKey: 'child', kind: 'message', prompt: 'Hi' }),
        );
        const published = directEvents.published.length;
        yield* TestClock.adjust(999);
        expect(directEvents.published).toHaveLength(published);
        yield* TestClock.adjust(1);
        yield* Effect.promise(() => vi.waitFor(() => expect(directEvents.published.length).toBeGreaterThan(published)));
        yield* Effect.promise(() =>
          sender.receive!('child', 'po/session-delivery/ack', { deliveryId: 'later', state: 'admitted' }),
        );
        yield* Effect.promise(() => sender.reauthorize!());
        const queryCount = queries.mock.calls.length;
        const finalCount = directEvents.published.length;
        yield* TestClock.adjust(60_000);
        expect(queries.mock.calls).toHaveLength(queryCount);
        expect(directEvents.published).toHaveLength(finalCount);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
  it('ignores stale acknowledgements after admission and after recovery is required', async () => {
    const directEvents = createDirectEvents();
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: directEvents.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    for (const [deliveryId, finalState] of [
      ['admitted-id', 'admitted'],
      ['recovery-id', 'recovery_required'],
    ] as const) {
      await sender.deliver({ deliveryId, recipientKey: 'child', kind: 'message', prompt: 'Once' });
      await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: 'admitting' });
      await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: 'accepted' });
      expect((await sender.outbox(deliveryId))?.recipientState).toBe('admitting');
      await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: finalState });
      await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: 'accepted' });
      await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: 'admitting' });
      expect((await sender.outbox(deliveryId))?.recipientState).toBe(finalState);
      expect(await sender.waitForAdmission(deliveryId, 0)).toBe(finalState);
    }
  });

  it.each([false, true])('observes committed admission whether the waiter starts first (%s)', async (waitFirst) => {
    const events = createDirectEvents();
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: events.bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    const deliveryId = 'admission-wake';
    await sender.deliver({ deliveryId, recipientKey: 'child', kind: 'report', prompt: 'Done' });
    const wait = () => sender.waitForAdmission(deliveryId, 1_000);
    const waiting = waitFirst ? wait() : undefined;
    await sender.receive!('child', 'po/session-delivery/ack', { deliveryId, state: 'admitted' });
    await expect(waiting ?? wait()).resolves.toBe('admitted');
  });
  it('replays an interrupted admission after restart under its delivery id', async () => {
    const databasePath = temporaryDatabase('receiver');
    const database = await replayDatabase(databasePath);
    await database.raw
      .exec(`INSERT INTO agimon_ai_po_network_32181186_inbox(session_key,delivery_id,sender_key,recipient_key,kind,prompt,delivery_mode,metadata_json,state,created_at,updated_at,consumed_at) VALUES

        ('child','interrupted', 'parent', 'child', 'report', 'Done', 'prompt', '{}', 'admitting', 1, 1, NULL),
        ('child','accepted', 'parent', 'child', 'message', 'Continue', 'prompt', '{}', 'accepted', 2, 2, NULL),
        ('child','digest:child:1', 'child', 'child', 'session-digest', 'Inbox', 'followUp', '{"members":"[\\"accepted\\"]"}', 'admitting', 3, 3, NULL);
    `);
    await database.close();
    const admit = vi.fn(async () => undefined);
    const directEvents = createDirectEvents();
    const receiver = await deliveryService({
      databasePath,
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      // The session is not its own peer: a digest is replayed by reauthorizing its members and rebuilding.
      authorizePeer: (peer) => peer === 'parent',
      rebuildDigest: async (digestRow) => ({ prompt: digestRow.prompt, metadata: digestRow.metadata }),
      admitPrompt: admit,
    });
    services.push(receiver);

    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(3));
    expect(admit).toHaveBeenCalledTimes(3);
    expect(admit).toHaveBeenCalledWith('Done', 'prompt', 'interrupted', {}, { senderKey: 'parent', kind: 'report' });
    expect(admit).toHaveBeenCalledWith('Continue', 'prompt', 'accepted', {}, { senderKey: 'parent', kind: 'message' });
    // The digest keeps its id, so the runtime drops it when the interrupted admission had landed.
    expect(admit).toHaveBeenCalledWith(
      'Inbox',
      'followUp',
      'digest:child:1',
      { members: '["accepted"]' },
      { senderKey: 'child', kind: 'session-digest' },
    );
    expect(directEvents.published).not.toContainEqual(expect.objectContaining({ deliveryId: 'digest:child:1' }));
    expect(await receiver.inbox({ state: 'recovery_required' })).toEqual([]);
    expect(directEvents.published).toContainEqual(
      expect.objectContaining({ deliveryId: 'interrupted', state: 'admitted' }),
    );
  });

  it('retries a refused admission under the same id and admits it once', async () => {
    const directEvents = createDirectEvents();
    const undeliverable = vi.fn();
    let refusals = 2;
    const admit = vi.fn(async () => {
      if (refusals-- > 0) throw new PoHeadlessPromptAdmissionError({ cause: new Error('not ready') });
    });
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: () => true,
      admitPrompt: admit,
      onUndeliverable: undeliverable,
      admissionRetry: { everyMs: 5, forMs: 5_000 },
    });
    services.push(receiver);
    const envelope = { deliveryId: 'busy', kind: 'message', prompt: 'Later', delivery: 'steer', metadata: {} };
    await receiver.receive!('parent', 'po/session-delivery/envelope', envelope);
    // A repeated envelope must not start a second attempt while one is waiting to retry.
    await receiver.receive!('parent', 'po/session-delivery/envelope', envelope);

    await vi.waitFor(async () => expect((await receiver.inbox())[0]?.state).toBe('admitted'));
    expect(admit).toHaveBeenCalledTimes(3);
    expect(admit.mock.calls.every((call) => (call as unknown[])[2] === 'busy')).toBe(true);
    expect(undeliverable).not.toHaveBeenCalled();
  });

  it('reports a delivery nobody could admit once, and never again after a restart', async () => {
    const databasePath = temporaryDatabase('receiver');
    const undeliverable = vi.fn();
    const admit = vi.fn(async () => {
      throw new PoHeadlessPromptAdmissionError({ cause: new Error('not ready') });
    });
    const options = {
      databasePath,
      recipientKey: 'child',
      authorizePeer: () => true,
      admitPrompt: admit,
      onUndeliverable: undeliverable,
      admissionRetry: { everyMs: 5, forMs: 30 },
    };
    const receiver = await deliveryService({ ...options, communication: createDirectEvents().bind('child') });
    await receiver.receive!('parent', 'po/session-delivery/envelope', {
      deliveryId: 'lost',
      kind: 'message',
      prompt: 'Never read',
      delivery: 'steer',
      metadata: {},
    });
    await vi.waitFor(async () => expect((await receiver.inbox())[0]?.state).toBe('recovery_required'));
    expect(admit.mock.calls.length).toBeGreaterThan(1);
    expect(undeliverable).toHaveBeenCalledOnce();
    expect(undeliverable.mock.calls[0]![0]).toMatchObject({ deliveryId: 'lost', senderKey: 'parent' });
    await receiver.close();

    const attempts = admit.mock.calls.length;
    const restarted = await deliveryService({ ...options, communication: createDirectEvents().bind('child') });
    services.push(restarted);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(admit).toHaveBeenCalledTimes(attempts);
    expect(undeliverable).toHaveBeenCalledOnce();
    expect((await restarted.inbox())[0]?.state).toBe('recovery_required');
  });

  it('lists what it sent since a time, to one recipient when named', async () => {
    const sender = await deliveryService({
      databasePath: temporaryDatabase('sender'),
      recipientKey: 'parent',
      communication: createDirectEvents().bind('parent'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });
    services.push(sender);
    const before = Date.now();
    await sender.deliver({ deliveryId: 'a', recipientKey: 'child', kind: 'message', prompt: 'One' });
    await sender.deliver({ deliveryId: 'b', recipientKey: 'other', kind: 'message', prompt: 'Two' });

    expect((await sender.sent({ since: before })).map((entry) => entry.deliveryId)).toEqual(['a', 'b']);
    expect(await sender.sent({ since: before, recipientKey: 'child' })).toEqual([
      expect.objectContaining({ deliveryId: 'a', recipientKey: 'child', kind: 'message', state: 'queued' }),
    ]);
    expect((await sender.sent({ since: before, recipientKey: 'child' }))[0]!.createdAt).toBeGreaterThanOrEqual(before);
    expect(await sender.sent({ since: Date.now() + 60_000 })).toEqual([]);

    // A record is listed like a send, and settled from the start so nothing ever delivers it.
    await sender.record({ recipientKey: 'started', kind: 'session-engage' });
    expect(await sender.sent({ since: before, recipientKey: 'started' })).toEqual([
      expect.objectContaining({ kind: 'session-engage', state: 'acknowledged', recipientState: 'admitted' }),
    ]);
  });

  it('stages a digest with its members in one step and keeps the kind to itself', async () => {
    const directEvents = createDirectEvents();
    const admit = vi.fn(async () => undefined);
    const receiver = await deliveryService({
      databasePath: temporaryDatabase('receiver'),
      recipientKey: 'child',
      communication: directEvents.bind('child'),
      authorizePeer: (peer) => peer === 'parent',
      rebuildDigest: async (digestRow) => ({ prompt: digestRow.prompt, metadata: digestRow.metadata }),
      admitPrompt: admit,
    });
    services.push(receiver);
    const queued = (deliveryId: string) => ({
      deliveryId,
      kind: 'session-message',
      prompt: deliveryId,
      delivery: 'followUp',
      metadata: { lane: 'queue' },
    });
    for (const id of ['one', 'two']) await receiver.receive!('parent', 'po/session-delivery/envelope', queued(id));
    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(2));
    admit.mockClear();
    directEvents.published.length = 0;

    await receiver.stageDigest({
      deliveryId: 'digest:child:1',
      memberIds: ['one', 'two'],
      prompt: 'Inbox: 2 messages.',
      metadata: { customType: 'intercom_message' },
    });
    await vi.waitFor(async () => expect((await receiver.inbox({ kind: 'session-digest' }))[0]?.state).toBe('admitted'));
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      'Inbox: 2 messages.',
      'followUp',
      'digest:child:1',
      {
        customType: 'intercom_message',
        members: '["one","two"]',
      },
      { senderKey: 'child', kind: 'session-digest' },
    );
    expect(await receiver.inbox({ consumed: false, metadata: { lane: 'queue' } })).toEqual([]);
    // Nothing is acknowledged to the session itself.
    expect(directEvents.published).toEqual([]);

    // Neither a local send nor a peer's envelope can plant a digest.
    await expect(
      receiver.deliver({ recipientKey: 'parent', kind: 'session-digest', prompt: 'Forged' }),
    ).rejects.toThrow('reserved');
    await expect(
      receiver.receive!('parent', 'po/session-delivery/envelope', { ...queued('forged'), kind: 'session-digest' }),
    ).resolves.toBeUndefined();
    expect(await receiver.inbox({ kind: 'session-digest' })).toHaveLength(1);
  });

  it('never gives up a refused digest: each sender hears once, and it is admitted when the session takes input', async () => {
    const databasePath = temporaryDatabase('receiver');
    const undeliverable = vi.fn();
    let refuse = true;
    const admit = vi.fn(async (_prompt: string, _mode: unknown, requestId: string) => {
      if (refuse && requestId.startsWith('digest:')) throw new Error('lane closed');
    });
    const digestAttempts = () => admit.mock.calls.filter((call) => call[2] === 'digest:child:1').length;
    const options = {
      databasePath,
      recipientKey: 'child',
      authorizePeer: () => true,
      rebuildDigest: async (digestRow: { prompt: string; metadata: Record<string, string | undefined> }) => ({
        prompt: digestRow.prompt,
        metadata: digestRow.metadata,
      }),
      admitPrompt: admit,
      onUndeliverable: undeliverable,
    };
    const receiver = await deliveryService({ ...options, communication: createDirectEvents().bind('child') });
    for (const [deliveryId, sender] of [
      ['one', 'parent'],
      ['two', 'parent'],
      ['three', 'other'],
    ] as const)
      await receiver.receive!(sender, 'po/session-delivery/envelope', {
        deliveryId,
        kind: 'session-message',
        prompt: deliveryId,
        delivery: 'followUp',
        metadata: { lane: 'queue' },
      });
    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(3));
    await receiver.stageDigest({ deliveryId: 'digest:child:1', memberIds: ['one', 'two', 'three'], prompt: 'Inbox' });
    await vi.waitFor(() => expect(undeliverable).toHaveBeenCalledTimes(2));
    expect(undeliverable.mock.calls.map(([entry]) => [entry.deliveryId, entry.senderKey])).toEqual([
      ['one', 'parent'],
      ['three', 'other'],
    ]);
    await vi.waitFor(async () => expect((await receiver.inbox({ kind: 'session-digest' }))[0]?.state).toBe('accepted'));
    await receiver.close();

    // A restart tries it again under the same id, and so does readmit() once the session takes input.
    const restarted = await deliveryService({ ...options, communication: createDirectEvents().bind('child') });
    services.push(restarted);
    await vi.waitFor(() => expect(digestAttempts()).toBe(2));
    await vi.waitFor(async () =>
      expect((await restarted.inbox({ kind: 'session-digest' }))[0]?.state).toBe('accepted'),
    );
    refuse = false;
    await restarted.readmit();
    await vi.waitFor(async () =>
      expect((await restarted.inbox({ kind: 'session-digest' }))[0]?.state).toBe('admitted'),
    );
    expect(digestAttempts()).toBe(3);
  });

  it('hands back the service it provides and withdraws the binding when closed', async () => {
    const scope = await openSession();
    const { service, close } = await provideSessionDeliveryService(scope.service(), {
      storage: await openDelivery(temporaryDatabase('provider')),
      recipientKey: 'session',
      onError: vi.fn(),
      communication: createDirectEvents().bind('session'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });

    expect(service.recipientKey).toBe('session');
    expect(typeof service.receive).toBe('function');
    expect(scope.resolve(PO_SESSION_DELIVERY_CONTRACT)).toBe(service);

    await close();
    expect(scope.resolve(PO_SESSION_DELIVERY_CONTRACT)).toBeUndefined();
    await expect(service.inbox()).rejects.toThrow('database is not open');
  });

  it('closes the database and preserves the cause when binding rejects with a non-Error', async () => {
    const database = await openDelivery(temporaryDatabase('failed-binding'));
    const close = vi.spyOn(database, 'close');
    const failure = 'binding failed';
    await expect(
      provideSessionDeliveryService(
        { own: vi.fn(), provide: vi.fn().mockRejectedValue(failure) },
        {
          storage: database,
          recipientKey: 'session',
          onError: vi.fn(),
          communication: createDirectEvents().bind('session'),
          authorizePeer: () => true,
          admitPrompt: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({ name: 'Error', message: failure, cause: failure });
    expect(close).toHaveBeenCalledOnce();
  });
  it('closes the delivery database when the providing scope ends without an explicit close', async () => {
    const scope = await openSession();
    const { service } = await provideSessionDeliveryService(scope.service(), {
      storage: await openDelivery(temporaryDatabase('failing')),
      recipientKey: 'session',
      onError: vi.fn(),
      communication: createDirectEvents().bind('session'),
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
    });

    await scope.dispose();
    await expect(service.inbox()).rejects.toThrow('database is not open');
  });

  it('reauthorizes and rebuilds staged digests on replay, dropping revoked members and failing closed when none remain', async () => {
    const databasePath = temporaryDatabase('digest-reauth');
    const directEvents = createDirectEvents();
    let refuse = true;
    const allowed = new Set(['peer-a', 'peer-b']);
    const admitted: { prompt: string; metadata: Record<string, string | undefined> }[] = [];
    const revokedDigests: string[] = [];
    const refused = vi.fn();

    const options = {
      databasePath,
      recipientKey: 'child',
      authorizePeer: (peer: string) => allowed.has(peer),
      rebuildDigest: async (digest: PoSessionInboxEntry, authorizedMembers: readonly PoSessionInboxEntry[]) =>
        buildInboxDigestPayload(
          authorizedMembers,
          undefined,
          (_prompt, _id, messages) => ({ customType: 'intercom_message', customDetails: JSON.stringify(messages) }),
          digest.deliveryId,
          'replay',
        ),
      onUndeliverable: refused,
      onDigestRevoked: (id: string) => revokedDigests.push(id),
      admitPrompt: async (
        prompt: string,
        _mode: unknown,
        requestId: string,
        metadata: Record<string, string | undefined>,
      ) => {
        if (refuse && requestId.startsWith('digest:')) throw new Error('lane closed');
        if (requestId.startsWith('digest:')) admitted.push({ prompt, metadata });
      },
    };

    const receiver = await deliveryService({ ...options, communication: directEvents.bind('child') });
    await receiver.receive!('peer-a', 'po/session-delivery/envelope', {
      deliveryId: 'm1',
      kind: 'session-ask',
      prompt: 'from-a',
      delivery: 'followUp',
      metadata: { lane: 'queue', correlationId: 'q1' },
    });
    await receiver.receive!('peer-b', 'po/session-delivery/envelope', {
      deliveryId: 'm2',
      kind: 'session-message',
      prompt: 'from-b',
      delivery: 'followUp',
      metadata: { lane: 'queue' },
    });
    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(2));

    // Stage digest while admission is refused, then revoke peer-b before readmit.
    await receiver.stageDigest({
      deliveryId: 'digest:child:partial',
      memberIds: ['m1', 'm2'],
      prompt: 'Stale prompt containing from-b',
      metadata: { customType: 'intercom_message', customDetails: '{"stale":true}' },
    });
    await vi.waitFor(async () => expect((await receiver.inbox({ kind: 'session-digest' }))[0]?.state).toBe('accepted'));

    await vi.waitFor(() => expect(refused).toHaveBeenCalledTimes(2));
    allowed.delete('peer-b');
    refuse = false;
    await receiver.readmit();
    await vi.waitFor(async () => expect((await receiver.inbox({ kind: 'session-digest' }))[0]?.state).toBe('admitted'));
    await receiver.readmit();
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.prompt).toContain('network.reply({ requestId: "q1", text })');
    expect(admitted[0]!.prompt).not.toContain('from-b');
    expect(JSON.parse(admitted[0]!.metadata.customDetails!)).toEqual([
      expect.objectContaining({
        kind: 'ask',
        deliveryId: 'm1',
        senderKey: 'peer-a',
        requestId: 'q1',
        message: 'from-a',
      }),
    ]);

    // Stage a second digest where ALL members are revoked before admission -> fails closed to 'revoked'.
    await receiver.receive!('peer-a', 'po/session-delivery/envelope', {
      deliveryId: 'm3',
      kind: 'session-message',
      prompt: 'from-a-2',
      delivery: 'followUp',
      metadata: { lane: 'queue' },
    });
    await vi.waitFor(async () => expect(await receiver.inbox({ state: 'admitted' })).toHaveLength(4));
    refuse = true;
    await receiver.stageDigest({
      deliveryId: 'digest:child:all-revoked',
      memberIds: ['m3'],
      prompt: 'Stale prompt',
      metadata: { customType: 'intercom_message' },
    });
    await vi.waitFor(async () => {
      const rows = await receiver.inbox({ kind: 'session-digest' });
      expect(rows.find((r) => r.deliveryId === 'digest:child:all-revoked')?.state).toBe('accepted');
    });

    await vi.waitFor(() => expect(refused).toHaveBeenCalledTimes(3));
    allowed.delete('peer-a');
    refuse = false;
    await receiver.readmit();
    await vi.waitFor(async () => {
      const rows = await receiver.inbox({ kind: 'session-digest' });
      expect(rows.find((r) => r.deliveryId === 'digest:child:all-revoked')?.state).toBe('revoked');
    });
    expect(revokedDigests).toEqual(['digest:child:all-revoked']);
    expect(admitted).toHaveLength(1);
    await receiver.close();
  });
});
