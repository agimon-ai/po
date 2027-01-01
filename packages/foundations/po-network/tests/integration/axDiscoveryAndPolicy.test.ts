import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import {
  PO_TASK_OBLIGATION_CONTRACT,
  type TaskObligationIntent,
  type TaskObligationLookup,
  type TaskObligationService,
  type PoSessionCommunicationEndpoint,
} from '@agimon-ai/po-core/hubChannel';
import { PO_HOST_CRYPTO_CONTRACT, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createSessionDeliveryService,
  PO_SESSION_DELIVERY_CONTRACT,
  type PoSessionDeliveryService,
} from '@agimon-ai/po-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNetworkNamespace } from '../../src/services/networkNamespace';
import { localAuthMetadataFor } from '../../src/services/sessionGroupBridge';
import { createSessionsNamespace } from '../../src/services/sessionsNamespace';
import {
  createNodeSessionOperations,
  rearmAskReminders,
  reconcileNetwork,
  sessionGroupPromptCue,
} from '../../src/services/sessionsNamespace/nodeOperations';
import { openDelivery } from '../deliveryDatabase';

const tempDirs: string[] = [];
const testHostCrypto = createNodePlatform().hostCrypto;

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** A session scope that resolves only the delivery service, as Node session operations read it. */
function deliveryScope(service: PoSessionDeliveryService): Pick<PoServerScopeService, 'resolve'> {
  return {
    resolve: ((contract: { readonly key: string }) =>
      contract.key === PO_SESSION_DELIVERY_CONTRACT.key
        ? service
        : contract.key === PO_HOST_CRYPTO_CONTRACT.key
          ? testHostCrypto
          : undefined) as unknown as PoServerScopeService['resolve'],
  };
}

function createNoopEndpoint(): { endpoint: PoSessionCommunicationEndpoint; published: unknown[] } {
  const published: unknown[] = [];
  const endpoint: PoSessionCommunicationEndpoint = {
    sessionId: 'owner',
    publish: (target, event, payload) => {
      published.push({ target, event, payload });
      return true;
    },
    subscribe: () => () => undefined,
    onPeerReady: () => () => undefined,
    close: () => undefined,
  };
  return { endpoint, published };
}

async function openDeliveryDb(
  recipientKey: string,
  authorizePeer: (peerKey: string) => boolean = () => true,
  endpoint?: PoSessionCommunicationEndpoint,
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-ax-delivery-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'delivery.sqlite');
  const database = await openDelivery(dbPath);
  const comm = endpoint ?? createNoopEndpoint().endpoint;
  const service = await createSessionDeliveryService({
    storage: database,
    recipientKey,
    communication: comm,
    authorizePeer,
    admitPrompt: async () => undefined,
    onError: () => undefined,
  });
  return { service, dbPath };
}

describe('AX discovery, declarations, and policy transitions (TP1-TP7)', () => {
  it('TP1/TP3: exposes guide metadata and zero Promise<unknown> declarations on Node network and sessions namespaces', async () => {
    const { service } = await openDeliveryDb('owner');
    try {
      const context = deliveryScope(service);
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: { sessionName: 'Owner', listPeers: () => [] },
            sessionService: {
              canCommunicate: () => false,
              mentions: { list: () => ({ active: [], expired: [] }), restore: () => false },
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      const sess = createSessionsNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
        createSession: async () => ({ sessionId: 'child' }),
        sessionWorkspaceId: 'ws',
        isCoordinator: () => true,
      } as never);

      expect(net.guide).toBe('codemode-how-to-network');
      expect(sess.guide).toBe('codemode-how-to-session');
      const run = { sessionId: 'owner', signal: new AbortController().signal, onDispose: () => undefined };
      assertCodemodeContract({ namespace: sess, run });
      assertCodemodeContract({
        namespace: net,
        run,
        examples: `(await network.pending())[0].from.toUpperCase();
(await network.pending({direction:'outbound',limit:1})).items[0].deliveryState;
// @ts-expect-error only outbound asks are paged
network.pending({direction:'inbound',cursor:'more'});`,
      });
      expect(net.declarations).not.toContain('Promise<unknown>');
      expect(sess.declarations).not.toContain('Promise<unknown>');
      expect(sess.declarations).toContain(
        'close(input: { sessionId: string }): Promise<{ sessionId: string; closed: boolean;',
      );
      expect(sess.access?.members).toMatchObject({ close: { effect: 'write' } });
      expect(net.declarations).toContain('purpose?: string');
      expect(net.declarations).toContain("direction: 'outbound'");
      expect(net.declarations).toContain('queued: boolean; unconfirmed?: string[]');
    } finally {
      await service.close();
    }
  });

  it('TP4/TP5: network.log reports truthful queued/unconfirmed semantics and group-only peers do not receive logbook entries', async () => {
    const outboxRows = new Set<string>();
    const deliver = vi.fn(async (req: { deliveryId: string; recipientKey: string }) => {
      if (req.recipientKey === 'coord-fail-before') throw new Error('sqlite busy');
      outboxRows.add(req.deliveryId);
      if (req.recipientKey === 'coord-fail-after') throw new Error('transport disconnected');
      return { deliveryId: req.deliveryId };
    });
    const outbox = vi.fn(async (deliveryId: string) =>
      outboxRows.has(deliveryId)
        ? { deliveryId, recipientKey: 'coord-fail-after', kind: 'session-logbook', metadata: {}, state: 'queued' }
        : undefined,
    );
    const context = deliveryScope({ deliver, outbox } as never);

    let peers: { sessionId: string; name: string; sharedGroups: string[]; coordinator?: boolean }[] = [
      { sessionId: 'group-peer', name: 'Peer', sharedGroups: ['design'] },
    ];
    const operations = createNodeSessionOperations(
      {
        context: {
          sessionCommunication: { sessionName: 'Worker', listPeers: () => peers },
          sessionService: { canCommunicate: () => true },
          onNotice: () => undefined,
        },
      } as never,
      context,
      'worker',
    );
    const signal = new AbortController().signal;

    // Group-only peer is never a coordinator: queued is false and to is empty.
    await expect(operations.log!('Done step 1', 'info', signal)).resolves.toEqual({ to: [], queued: false });
    expect(deliver).not.toHaveBeenCalled();

    // Multi-coordinator partial failure: committed-before-error counts in `to`, uncommitted counts in `unconfirmed`.
    peers = [
      { sessionId: 'coord-ok', name: 'Coord OK', sharedGroups: [], coordinator: true },
      { sessionId: 'coord-fail-after', name: 'Coord Disconnect', sharedGroups: [], coordinator: true },
      { sessionId: 'coord-fail-before', name: 'Coord Fail', sharedGroups: [], coordinator: true },
    ];
    await expect(operations.log!('Blocked on CI', 'blocked', signal)).resolves.toEqual({
      to: ['coord-ok', 'coord-fail-after'],
      queued: true,
      unconfirmed: ['coord-fail-before'],
    });
  });

  it('TP6: enforces purpose gating, 300-char detail cap, >64KiB refusal, terminal refusal, and crash-safe action-scoped approval replay', async () => {
    let canTalk = false;
    let targetLive = true;
    let mentionExpired = true;
    const restored: string[] = [];
    const observed: unknown[][] = [];
    const { endpoint, published } = createNoopEndpoint();
    const { service } = await openDeliveryDb('owner', (peerKey) => peerKey === 'lapsed' && canTalk, endpoint);

    try {
      const context = deliveryScope(service);
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: {
              sessionName: 'Owner',
              listPeers: () => [],
              describePeer: (peerKey: string) =>
                peerKey === 'lapsed' && canTalk
                  ? {
                      sessionId: 'lapsed',
                      name: 'Jira Board',
                      sharedGroups: [],
                      status: { busy: true as const, text: 'Reviewing retries', expiresAt: '2026-12-06T04:00:00.000Z' },
                    }
                  : undefined,
            },
            sessionService: {
              canCommunicate: (_from: string, to: string) => to === 'lapsed' && canTalk,
              mentions: {
                list: () => ({
                  active: [],
                  expired: mentionExpired ? [{ sessionId: 'lapsed', name: 'Jira Board', live: targetLive }] : [],
                }),
                restore: (_from: string, to: string) => {
                  if (to === 'lapsed' && mentionExpired && targetLive) {
                    restored.push(to);
                    canTalk = true;
                    mentionExpired = false;
                    return true;
                  }
                  return false;
                },
              },
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
        undefined,
        (...args) => observed.push(args),
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        terminal: { parentSessionId: 'parent', report: async () => ({ duplicate: false }) },
        assertAvailable: () => undefined,
      });

      const policy = net.approval!.send!;
      // Terminal report is refused by expired-mention approval.
      expect(() => policy.resolve!([{ to: 'lapsed', text: 'Done', terminal: true, outcome: 'done' }])).toThrow(
        'terminal report cannot be routed through expired-mention approval',
      );
      // Oversize text (> 65536 UTF-16 code units) is refused without clipping.
      const oversize = 'a'.repeat(PO_APPROVAL_TEXT_LIMITS.content + 1);
      expect(() => policy.resolve!([{ to: 'lapsed', text: oversize }])).toThrow('too long for approval review');

      // 300-char detail cap (297 + '...') + verbatim content + pinned Session ID + Delivery + Purpose.
      const longText = 'x'.repeat(420);
      const [resolved] = await policy.resolve!([
        { to: 'jira-board', text: longText, urgent: true, purpose: 'Share release checklist' },
      ]);
      expect(resolved).toEqual({
        to: 'lapsed',
        text: longText,
        urgent: true,
        lane: 'urgent',
        delivery: 'steer',
        purpose: 'Share release checklist',
      });
      const card = await policy.describe(resolved);
      expect(card.content).toBe(longText);
      for (const detail of card.details ?? []) {
        expect(detail.value.length).toBeLessThanOrEqual(PO_APPROVAL_TEXT_LIMITS.value);
      }
      expect(card.details).toContainEqual({ label: 'Session ID', value: 'lapsed' });
      expect(card.details).toContainEqual({ label: 'Delivery', value: 'Urgent (interrupts turn)' });
      expect(card.details).toContainEqual({ label: 'Purpose', value: 'Share release checklist' });
      expect(card.details?.find((d) => d.label === 'Message')?.value).toBe(`${'x'.repeat(297)}...`);

      const bind = (approvalId?: string) =>
        net.bind({
          sessionId: 'owner',
          caller: 'main',
          signal: new AbortController().signal,
          onDispose: () => undefined,
          ...(approvalId ? { approvedCall: { approvalId } } : {}),
        } as never) as { send(raw: unknown): Promise<unknown> };

      // 1. Target stopped before replay: 0 messages AND 0 mention grants restored.
      targetLive = false;
      await expect(bind('appr-stopped').send({ to: 'lapsed', text: 'Ping' })).rejects.toThrow(
        'cannot wake a stopped session',
      );
      expect(restored).toEqual([]);
      expect(published).toHaveLength(0);

      // 2. Live replay commits approved outbox row, restores mention, and publishes once.
      targetLive = true;
      const first = (await bind('appr-1').send({ to: 'lapsed', text: 'Ping once', purpose: 'Check status' })) as {
        deliveryId: string;
        lane: string;
        to: string;
        sender: string;
      };
      expect(first.deliveryId).toBe('approved-send:owner:appr-1');
      expect(restored).toEqual(['lapsed']);
      const publishesAfterFirst = published.length;
      expect(publishesAfterFirst).toBeGreaterThanOrEqual(1);

      // 3. Lost result followed by revocation before replay: read-only outboxEnvelope returns recorded receipt
      // without re-restoring, re-spending budget, republishing, or recording a second committed-send observation!
      canTalk = false;
      const replay = await bind('appr-1').send({ to: 'lapsed', text: 'Ping once', purpose: 'Check status' });
      expect(replay).toEqual({
        deliveryId: first.deliveryId,
        lane: first.lane,
        to: first.to,
        sender: first.sender,
      });
      expect(restored).toEqual(['lapsed']);
      expect(published).toHaveLength(publishesAfterFirst);
      expect(observed.filter((call) => call[0] === 'send' && call[1] === 'delivered')).toEqual([
        ['send', 'delivered', { lane: 'queue', recipientBusy: true }],
      ]);

      // 4. Mismatched envelope on same approvalId is refused.
      await expect(bind('appr-1').send({ to: 'lapsed', text: 'Tampered text' })).rejects.toThrow(
        'already bound to another envelope',
      );
    } finally {
      await service.close();
    }
  });

  it('TP6b: approved ask replay returns recorded requestId and records only one committed-ask observation with recipientBusy', async () => {
    let canTalk = false;
    let mentionExpired = true;
    const restored: string[] = [];
    const observed: unknown[][] = [];
    const { endpoint, published } = createNoopEndpoint();
    const { service, dbPath } = await openDeliveryDb('owner', (peerKey) => peerKey === 'lapsed' && canTalk, endpoint);

    try {
      const context = deliveryScope(service);
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: {
              sessionName: 'Owner',
              listPeers: () => [],
              describePeer: (peerKey: string) =>
                peerKey === 'lapsed' && canTalk
                  ? {
                      sessionId: 'lapsed',
                      name: 'Jira Board',
                      sharedGroups: [],
                      status: { busy: true as const, text: 'In deep review', expiresAt: '2026-12-06T04:00:00.000Z' },
                    }
                  : undefined,
            },
            sessionService: {
              canCommunicate: (_from: string, to: string) => to === 'lapsed' && canTalk,
              mentions: {
                list: () => ({
                  active: [],
                  expired: mentionExpired ? [{ sessionId: 'lapsed', name: 'Jira Board', live: true }] : [],
                }),
                restore: (_from: string, to: string) => {
                  if (to === 'lapsed' && mentionExpired) {
                    restored.push(to);
                    canTalk = true;
                    mentionExpired = false;
                    return true;
                  }
                  return false;
                },
              },
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
        undefined,
        (...args) => observed.push(args),
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      const bind = (approvalId?: string) =>
        net.bind({
          sessionId: 'owner',
          caller: 'main',
          signal: new AbortController().signal,
          onDispose: () => undefined,
          ...(approvalId ? { approvedCall: { approvalId } } : {}),
        } as never) as { ask(raw: unknown): Promise<{ requestId: string }> };

      const policy = net.approval!.ask!;
      const raw = { to: 'lapsed', text: 'Need decision' };
      const [queued] = await policy.resolve!([raw]);
      const [tracked] = await policy.resolve!([{ ...raw, taskId: 3 }]);
      expect(tracked).toMatchObject({ taskId: 3 });
      const [urgent] = await policy.resolve!([{ ...raw, urgent: true }]);
      expect(queued).toEqual({ ...raw, urgent: false, lane: 'queue', delivery: 'followUp' });
      expect(urgent).toEqual({ ...raw, urgent: true, lane: 'urgent', delivery: 'steer' });
      expect((await policy.describe(urgent)).details).toContainEqual({
        label: 'Impact',
        value: expect.stringContaining('Steering interrupts'),
      });
      await expect(
        bind('appr-ask-1').ask({ ...raw, urgent: true, lane: 'queue', delivery: 'followUp' }),
      ).rejects.toThrow('fresh approval');
      const first = await bind('appr-ask-1').ask(queued);
      expect(first.requestId).toBe('approved-ask:owner:appr-ask-1');
      await expect(bind('appr-ask-1').ask(tracked)).rejects.toThrow('already bound');
      expect(restored).toEqual(['lapsed']);
      const publishesAfterFirst = published.length;

      // Replay after revocation: returns recorded requestId and records no second observation.
      canTalk = false;
      const replay = await bind('appr-ask-1').ask({ to: 'lapsed', text: 'Need decision' });
      expect(replay).toEqual({ requestId: first.requestId });
      expect(published).toHaveLength(publishesAfterFirst);
      expect(observed).toEqual([['ask', 'delivered', { lane: 'queue', recipientBusy: true }]]);
      await expect(bind('appr-ask-1').ask(urgent)).rejects.toThrow('already bound');
      const committed = (await service.outboxEnvelope!(first.requestId))!;
      expect(committed).toMatchObject({
        delivery: 'followUp',
        metadata: { lane: 'queue', deliveryContractVersion: '2' },
      });
      const { lane, deliveryContractVersion, ...metadata } = committed.metadata;
      const db = new DatabaseSync(dbPath);
      try {
        const update = db.prepare(
          "UPDATE agimon_ai_po_network_32181186_outbox SET delivery_mode = 'steer', metadata_json = ? WHERE delivery_id = ?",
        );
        update.run(JSON.stringify(metadata), first.requestId);
        expect(await service.sent({ since: 0, recipientKey: 'lapsed' })).toMatchObject([
          { delivery: 'steer', deliveryId: first.requestId },
        ]);
        await expect(bind('appr-ask-1').ask(raw)).resolves.toEqual({ requestId: first.requestId });
        await expect(bind('appr-ask-1').ask(queued)).rejects.toThrow('already bound');
        for (const change of [
          { lane },
          { deliveryContractVersion },
          { customDetails: '{}' },
          { correlationId: 'other' },
          { customType: 'other' },
        ]) {
          update.run(JSON.stringify({ ...metadata, ...change }), first.requestId);
          await expect(bind('appr-ask-1').ask(raw)).rejects.toThrow('already bound');
        }
      } finally {
        db.close();
      }
      expect(published).toHaveLength(publishesAfterFirst);
    } finally {
      await service.close();
    }
  });

  it('TP7: uses agimon_ai_po_network_32181186_outbox_kind_created index and pages 500 answered + 1 old open ask with auth recheck and revoked status', async () => {
    const { service, dbPath } = await openDeliveryDb('owner', () => true);
    let allowPeerA = true;
    let allowPeerB = false;

    try {
      // Verify EXPLAIN QUERY PLAN uses the composite index (no full table scan or temp B-tree).
      const rawDb = new DatabaseSync(dbPath);
      const plan = rawDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT delivery_id, recipient_key, kind, metadata_json, state, recipient_state, created_at
           FROM agimon_ai_po_network_32181186_outbox
           WHERE session_key = ? AND kind = ? AND (created_at, delivery_id) < (?, ?)
           ORDER BY created_at DESC, delivery_id DESC
           LIMIT ?`,
        )
        .all('owner', 'session-ask', Date.now(), 'ask:owner:z', 21) as { detail: string }[];
      expect(plan.some((row) => row.detail.includes('agimon_ai_po_network_32181186_outbox_kind_created'))).toBe(true);
      expect(plan.some((row) => row.detail.includes('TEMP B-TREE'))).toBe(false);

      // Seed: 1 old open ask (created > 2 hours ago), 1 revoked ask, 1 unauthorized-peer open ask,
      // plus 500 newer answered asks (half consumed, half unconsumed).
      const baseTime = Date.now() - 3 * 60 * 60 * 1000;
      const insertOutbox = rawDb.prepare(
        `INSERT INTO agimon_ai_po_network_32181186_outbox
         (session_key, delivery_id, recipient_key, kind, prompt, delivery_mode, metadata_json, state, recipient_state, created_at)
         VALUES ('owner', ?, ?, 'session-ask', 'q', 'steer', '{}', ?, ?, ?)`,
      );
      const insertInbox = rawDb.prepare(
        `INSERT INTO agimon_ai_po_network_32181186_inbox
         (session_key, delivery_id, sender_key, recipient_key, kind, prompt, delivery_mode, metadata_json, state, created_at, updated_at, consumed_at)
         VALUES ('owner', ?, 'peer-a', 'owner', 'session-reply', 'a', 'steer', '{}', 'admitted', ?, ?, ?)`,
      );

      rawDb.exec('BEGIN');
      insertOutbox.run('ask:owner:old-open', 'peer-a', 'acknowledged', 'admitted', baseTime);
      insertOutbox.run('ask:owner:revoked-open', 'peer-a', 'revoked', 'revoked', baseTime + 1);
      insertOutbox.run('ask:owner:unauth-open', 'peer-b', 'queued', null, baseTime + 1); // equal timestamp tie!
      for (let i = 0; i < 500; i += 1) {
        const id = `ask:owner:ans-${String(i).padStart(4, '0')}`;
        const ts = baseTime + 1000 + i;
        insertOutbox.run(id, 'peer-a', 'acknowledged', 'admitted', ts);
        insertInbox.run(`reply:${id}`, ts + 1, ts + 1, i % 2 === 0 ? ts + 2 : null);
      }
      rawDb.exec('COMMIT');
      rawDb.close();

      const context = deliveryScope(service);
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: { sessionName: 'Owner', listPeers: () => [] },
            sessionService: {
              canCommunicate: (_from: string, to: string) => (to === 'peer-a' ? allowPeerA : allowPeerB),
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      const bound = net.bind({
        sessionId: 'owner',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never) as {
        pending(input?: unknown): Promise<
          | { requestId: string; from: string }[]
          | {
              items: {
                requestId: string;
                to?: string;
                askedAt: string;
                status: 'awaiting-reply' | 'revoked';
                deliveryState: string;
              }[];
              nextCursor?: string;
            }
        >;
      };

      // Default inbound pending() stays backward-compatible.
      expect(await bound.pending()).toEqual([]);

      // Step through bounded candidate pages (limit: 100); first 5 pages have empty items but non-null nextCursor!
      let cursor: string | undefined;
      let pages = 0;
      let emptyPagesWithCursor = 0;
      const found: { requestId: string; to?: string; status: string; deliveryState: string }[] = [];
      do {
        const page = (await bound.pending({
          direction: 'outbound',
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })) as {
          items: { requestId: string; to?: string; status: string; deliveryState: string }[];
          nextCursor?: string;
        };
        pages += 1;
        if (page.items.length === 0 && page.nextCursor) emptyPagesWithCursor += 1;
        found.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);

      expect(pages).toBe(6);
      expect(emptyPagesWithCursor).toBe(5);
      expect(found.map((item) => item.requestId)).toEqual([
        'ask:owner:unauth-open',
        'ask:owner:revoked-open',
        'ask:owner:old-open',
      ]);
      // Unauthorized peer omits `to`.
      expect(found[0]).toMatchObject({ requestId: 'ask:owner:unauth-open', status: 'awaiting-reply' });
      expect(found[0]!.to).toBeUndefined();
      // Revoked ask reports status: 'revoked'.
      expect(found[1]).toMatchObject({
        requestId: 'ask:owner:revoked-open',
        to: 'peer-a',
        status: 'revoked',
        deliveryState: 'revoked',
      });
      // Old open ask > 1h old is recovered intact.
      expect(found[2]).toMatchObject({
        requestId: 'ask:owner:old-open',
        to: 'peer-a',
        status: 'awaiting-reply',
        deliveryState: 'acknowledged',
      });
    } finally {
      await service.close();
    }
  });

  it('TP1/TP2: lists stopped local group peers, disambiguates same-name peers with IDs/groups, and refuses stopped group peers without waking', async () => {
    const { service } = await openDeliveryDb('owner');
    try {
      const context = deliveryScope(service);
      let stoppedPeers: readonly { sessionId: string; name: string; sharedGroups: readonly string[] }[] = [
        { sessionId: 'stopped-1', name: 'Worker', sharedGroups: ['ops'] },
      ];
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: {
              sessionName: 'Owner',
              listPeers: () => [
                { sessionId: 'live-1', name: 'Twin', sharedGroups: ['ops'] },
                { sessionId: 'live-2', name: 'Twin', sharedGroups: ['design'] },
              ],
              listStoppedGroupPeers: () => stoppedPeers,
            },
            sessionService: {
              canCommunicate: () => false,
              mentions: { list: () => ({ active: [], expired: [] }), restore: () => false },
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      const bound = net.bind({
        sessionId: 'owner',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
        record: () => undefined,
      } as never) as Record<string, (input?: unknown) => Promise<unknown>>;

      // list() surfaces stopped local group peers as non-routable diagnostic rows.
      const rows = (await bound.list!()) as Record<string, unknown>[];
      expect(rows).toContainEqual({
        sessionId: 'stopped-1',
        name: 'Worker',
        sharedGroups: ['ops'],
        state: 'stopped',
        access: 'group',
      });

      // Same-name ambiguity lists candidate IDs and shared groups.
      await expect(bound.send!({ to: 'Twin', text: 'hi' })).rejects.toThrow(
        /live-1 \(groups: ops\).*live-2 \(groups: design\)/u,
      );

      // Sending to a stopped local group peer gives diagnostic refusal without waking or opening an approval gate.
      await expect(bound.send!({ to: 'stopped-1', text: 'wake up' })).rejects.toThrow(
        "Session 'Worker' (stopped-1) shares group(s) [ops] with you but is stopped and cannot be woken by a message. Ask the person to open it.",
      );
      await expect(bound.send!({ to: 'Worker', text: 'wake up' })).rejects.toThrow(
        "Session 'Worker' (stopped-1) shares group(s) [ops] with you but is stopped and cannot be woken by a message. Ask the person to open it.",
      );
      expect(operations.mentionApprovalTarget?.('stopped-1')).toBeUndefined();

      // Removing the last shared group restores identical generic refusal for unrelated vs nonexistent IDs.
      stoppedPeers = [];
      let removedErr = '';
      let nonexistentErr = '';
      try {
        await bound.send!({ to: 'stopped-1', text: 'hi' });
      } catch (e) {
        removedErr = (e as Error).message;
      }
      try {
        await bound.send!({ to: 'does-not-exist', text: 'hi' });
      } catch (e) {
        nonexistentErr = (e as Error).message;
      }
      expect(removedErr).toBe('Session is outside your communication scope.');
      expect(nonexistentErr).toBe(removedErr);
    } finally {
      await service.close();
    }
  });

  it('TP5: budget advice omits network.log for group-only peers, keeps it for coordinated sessions, allows replies when spent, emits group cue conditionally, and omits unavailable sessions.start', async () => {
    const { service, dbPath } = await openDeliveryDb('owner');
    try {
      const context = deliveryScope(service);
      let hasCoordinator = false;
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: {
              sessionName: 'Owner',
              listPeers: () => [
                { sessionId: 'peer-g', name: 'Peer G', sharedGroups: ['ops'], groupOnly: true as const },
                ...(hasCoordinator
                  ? [{ sessionId: 'coord-1', name: 'Coord', sharedGroups: [], coordinator: true as const }]
                  : []),
              ],
            },
            sessionService: {
              canCommunicate: () => true,
              mentions: { list: () => ({ active: [], expired: [] }), restore: () => false },
            },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'owner',
      );
      const net = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      const bound = net.bind({
        sessionId: 'owner',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
        record: () => undefined,
      } as never) as Record<string, (input?: unknown) => Promise<unknown>>;

      // Seed an inbound open ask from peer-g so we can verify reply succeeds even after send budget is spent.
      const db = new DatabaseSync(dbPath);
      db.prepare(
        `INSERT INTO agimon_ai_po_network_32181186_inbox (session_key, delivery_id, sender_key, recipient_key, kind, prompt, delivery_mode, metadata_json, state, created_at, updated_at)
         VALUES ('owner', ?, ?, ?, 'session-ask', 'Can we ship?', 'steer', '{}', 'admitted', ?, ?)`,
      ).run('ask:peer-g:1', 'peer-g', 'owner', Date.now(), Date.now());
      db.close();

      // Send 6 messages to peer-g (fills 10-min window).
      for (let i = 1; i <= 6; i += 1) {
        await bound.send!({ to: 'peer-g', text: `msg ${i}` });
      }
      // 7th send to group-only peer is refused WITHOUT recommending network.log.
      await expect(bound.send!({ to: 'peer-g', text: 'msg 7' })).rejects.toThrow(
        /Batch updates, wait, or reply to an open question/u,
      );
      await expect(bound.send!({ to: 'peer-g', text: 'msg 7' })).rejects.not.toThrow(/network\.log/u);

      // network.log never queues to a group-only peer.
      await expect(bound.log!({ text: 'status' })).resolves.toEqual({ to: [], queued: false });

      // Reply to an open question still succeeds when send budget is spent.
      await expect(bound.reply!({ requestId: 'ask:peer-g:1', text: 'Yes, ship it.' })).resolves.toMatchObject({
        requestId: 'ask:peer-g:1',
        to: 'peer-g',
      });

      // When a coordinator peer is present, refusal still recommends network.log.
      hasCoordinator = true;
      await expect(bound.send!({ to: 'peer-g', text: 'msg 8' })).rejects.toThrow(/Log progress with network\.log/u);

      // Conditional discovery cue appears only when session belongs to at least one group.
      expect(sessionGroupPromptCue(undefined)).toBeUndefined();
      expect(sessionGroupPromptCue([])).toBeUndefined();
      expect(sessionGroupPromptCue(['ops'])).toContain('network.list()');

      // Non-coordinator / host without startSession does not advertise sessions.start.
      const sessNoStart = createSessionsNamespace({
        sessionId: 'owner',
        provenance: () => undefined,
        coordination: () => undefined,
        operations,
        assertAvailable: () => undefined,
      });
      expect(sessNoStart.declarations).not.toContain('start(');
      const boundSess = sessNoStart.bind({
        sessionId: 'owner',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
        record: () => undefined,
      } as never) as Record<string, unknown>;
      expect(boundSess.start).toBeUndefined();
    } finally {
      await service.close();
    }
  });

  it('TP4: enforces envelope-authorized pending/reply, exact-ID receipt lookup, and revoked reminder suppression', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-tp4-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'delivery.sqlite');
    const database = await openDelivery(dbPath);
    const communication: PoSessionCommunicationEndpoint = {
      sessionId: 'owner',
      publish: () => true,
      subscribe: () => () => undefined,
      onPeerReady: () => () => undefined,
      close: () => undefined,
    };
    const service = await createSessionDeliveryService({
      storage: database,
      recipientKey: 'owner',
      communication,
      authorizePeer: () => true,
      admitPrompt: async () => undefined,
      onError: vi.fn(),
    });
    const cordis = deliveryScope(service);

    let peerGroups = ['ops'];
    const describePeer = (id: string) =>
      id === 'peer-g'
        ? { sessionId: 'peer-g', name: 'Ops Peer', sharedGroups: peerGroups, groupOnly: true as const }
        : undefined;
    const host = {
      context: {
        sessionCommunication: {
          sessionName: 'Owner',
          listPeers: () => (peerGroups.length > 0 ? [describePeer('peer-g')!] : []),
          describePeer,
        },
        sessionService: {
          canCommunicate: () => peerGroups.length > 0,
        },
        onNotice: vi.fn(),
      },
    } as never;

    try {
      const remind = vi.fn(async () => undefined);
      const operations = createNodeSessionOperations(host, cordis, 'owner', remind);
      const network = createNetworkNamespace({
        sessionId: 'owner',
        operations,
        assertAvailable: () => undefined,
      });
      expect(network.declarations).toContain('receipt(input: { deliveryId: string })');
      const bound = network.bind({
        sessionId: 'owner',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
        record: () => undefined,
      } as never) as Record<string, (input?: unknown) => Promise<unknown>>;

      // 1. Send an ordinary message and an ask while in group 'ops'.
      const sent = (await bound.send!({ to: 'peer-g', text: 'Heads up' })) as { deliveryId: string };
      const asked = (await bound.ask!({ to: 'peer-g', text: 'Ready?' })) as { requestId: string };

      // Receive an inbound ask from peer-g under group 'ops'.
      await service.receive!('peer-g', 'po/session-delivery/envelope', {
        deliveryId: 'ask:peer-g:orig-ops',
        kind: 'session-ask',
        prompt: 'Can you deploy?',
        delivery: 'steer',
        metadata: localAuthMetadataFor(describePeer('peer-g'), false, testHostCrypto),
      });

      // While still in 'ops': receipt includes `to`, inbound & outbound pending show the asks.
      expect(await bound.receipt!({ deliveryId: sent.deliveryId })).toEqual(
        expect.objectContaining({ deliveryId: sent.deliveryId, kind: 'message', to: 'peer-g', state: 'queued' }),
      );
      expect(await bound.receipt!({ deliveryId: 'missing-id' })).toBeUndefined();
      expect(await bound.pending!()).toEqual([{ requestId: 'ask:peer-g:orig-ops', from: 'peer-g' }]);

      // 2. Replace 'ops' with brand-new group 'other' -> original 'ops' envelopes are revoked!
      peerGroups = ['other'];
      expect(await bound.pending!()).toEqual([]);
      await expect(bound.reply!({ requestId: 'ask:peer-g:orig-ops', text: 'Late reply' })).rejects.toThrow(
        /No open question matches requestId/u,
      );
      const outboundPage = (await bound.pending!({ direction: 'outbound' })) as {
        items: { requestId: string; to?: string; status: string }[];
      };
      expect(outboundPage.items).toEqual([
        expect.objectContaining({ requestId: asked.requestId, status: 'awaiting-reply' }),
      ]);
      expect(outboundPage.items[0]!.to).toBeUndefined();

      // Ordinary-send receipt omits `to` when original envelope authorization is revoked.
      const revokedReceipt = (await bound.receipt!({ deliveryId: sent.deliveryId })) as {
        deliveryId: string;
        to?: string;
        state: string;
      };
      expect(revokedReceipt.deliveryId).toBe(sent.deliveryId);
      expect(revokedReceipt.to).toBeUndefined();

      // 3. Restart rearmAskReminders suppresses reminders for asks whose envelope is no longer authorized.
      vi.useFakeTimers();
      try {
        await rearmAskReminders(service, remind, vi.fn(), () => false);
        await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
        expect(remind).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await service.close();
    }
  });

  it('proves session status discovery, setStatus -> network.list visibility, one queued send, and zero ask', async () => {
    const skillPath = path.resolve(import.meta.dirname, '../../src/prompts/codemode-how-to-session/SKILL.md');
    const skillText = await fs.readFile(skillPath, 'utf8');
    expect(skillText).toContain('sessions.setStatus');
    expect(skillText).toContain('sessions.close({ sessionId })');
    expect(skillText).not.toMatch(/no stop or delete/iu);

    const { service } = await openDeliveryDb('coord', () => true);
    try {
      let workerStatus: { text?: string; busy?: true; expiresAt: string } | undefined;
      const describePeer = (id: string) =>
        id === 'worker'
          ? {
              sessionId: 'worker',
              name: 'Worker',
              sharedGroups: ['ops'],
              phase: 'idle' as const,
              ...(workerStatus === undefined ? {} : { status: workerStatus }),
            }
          : undefined;
      const published: unknown[] = [];
      const endpoint: PoSessionCommunicationEndpoint = {
        sessionId: 'coord',
        publish: (target, event, payload) => {
          published.push({ target, event, payload });
          return true;
        },
        subscribe: () => () => undefined,
        onPeerReady: () => () => undefined,
        describePeer,
        listPeers: () => [describePeer('worker')!],
        close: () => undefined,
      };
      const context = deliveryScope(service);
      const observed: { verb: string; outcome: string }[] = [];
      const operations = createNodeSessionOperations(
        {
          context: {
            sessionCommunication: endpoint,
            sessionService: { canCommunicate: () => true },
            onNotice: () => undefined,
          },
        } as never,
        context,
        'coord',
        undefined,
        (verb, outcome) => observed.push({ verb, outcome }),
      );

      const withoutStatus = createSessionsNamespace({
        sessionId: 'worker',
        operations,
        provenance: () => undefined,
        coordination: () => undefined,
        assertAvailable: () => undefined,
      });
      expect(withoutStatus.guide).toBe('codemode-how-to-session');
      expect(withoutStatus.declarations).not.toContain('setStatus(');

      const withStatus = createSessionsNamespace({
        sessionId: 'worker',
        operations,
        provenance: () => undefined,
        coordination: () => undefined,
        publishStatus: (input) => {
          workerStatus =
            input === undefined
              ? undefined
              : {
                  ...(input.text === undefined ? {} : { text: input.text }),
                  ...(input.busy ? { busy: true as const } : {}),
                  expiresAt: '2026-12-06T04:00:00.000Z',
                };
          return { status: workerStatus ?? null, persisted: true };
        },
        assertAvailable: () => undefined,
      });
      expect(withStatus.guide).toBe('codemode-how-to-session');
      expect(withStatus.declarations).toContain('setStatus(');

      const workerBound = withStatus.bind({
        sessionId: 'worker',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never) as { setStatus(raw: unknown): Promise<unknown> };
      await workerBound.setStatus({ busy: true, text: 'Reviewing billing retries' });

      const network = createNetworkNamespace({
        sessionId: 'coord',
        operations,
        assertAvailable: () => undefined,
      });
      const coordBound = network.bind({
        sessionId: 'coord',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
        record: () => undefined,
      } as never) as {
        list(): Promise<{ sessionId: string; status?: { busy?: true; text?: string } }[]>;
        send(raw: unknown): Promise<{ lane?: string; to: string }>;
      };

      const peers = await coordBound.list();
      expect(peers).toEqual([
        expect.objectContaining({
          sessionId: 'worker',
          status: expect.objectContaining({ busy: true, text: 'Reviewing billing retries' }),
        }),
      ]);

      const sent = await coordBound.send({ to: 'worker', text: 'Queue follow-up when ready' });
      expect(sent.to).toBe('worker');
      expect(observed.filter((entry) => entry.verb === 'send')).toHaveLength(1);
      expect(observed.filter((entry) => entry.verb === 'ask')).toHaveLength(0);
    } finally {
      await service.close();
    }
  });
});

it('claims durable asks and task sends before dispatch, then recovers only exact receipts and authenticated returns', async () => {
  const { service } = await openDeliveryDb('owner');
  try {
    const intents = new Map<string, TaskObligationIntent>();
    const states = new Map<string, string>();
    const tasks = {
      async recordIntent(input: TaskObligationIntent) {
        expect(await service.outbox(input.dispatchKey)).toBeUndefined();
        const created = !intents.has(input.dispatchKey);
        intents.set(input.dispatchKey, input);
        return { taskId: input.taskId ?? 9, created };
      },
      confirmAdmitted: vi.fn(async ({ dispatchKey }) => {
        expect(await service.outbox(dispatchKey)).toMatchObject({ metadata: { obligationKey: dispatchKey } });
        states.set(dispatchKey, 'admitted');
      }),
      markUncertain: vi.fn(async ({ dispatchKey }) => states.set(dispatchKey, 'uncertain')),
      async reconcilePending(lookup: TaskObligationLookup, kinds: string[]) {
        expect(kinds).toEqual(['network_ask', 'network_send']);
        for (const [key, intent] of intents) states.set(key, (await lookup(key, intent.kind))?.state ?? 'uncertain');
      },
    };
    const base = deliveryScope(service);
    const operations = createNodeSessionOperations(
      {
        context: {
          sessionCommunication: { sessionName: 'Owner', listPeers: () => [] },
          sessionService: { canCommunicate: () => true },
        },
      } as never,
      {
        resolve: ((contract: typeof PO_TASK_OBLIGATION_CONTRACT) =>
          contract.key === PO_TASK_OBLIGATION_CONTRACT.key
            ? tasks
            : base.resolve(contract)) as PoServerScopeService['resolve'],
      },
      'owner',
    );
    const signal = new AbortController().signal;
    const net = createNetworkNamespace({ sessionId: 'owner', operations, assertAvailable() {} }).bind({
      sessionId: 'owner',
      caller: 'main',
      signal,
      onDispose() {},
    } as never) as {
      ask(input: unknown): Promise<{ requestId: string }>;
      send(input: unknown): Promise<{ deliveryId: string }>;
    };
    const raw = { to: 'peer', text: 'return evidence' };
    await net.send(raw);
    expect(intents.size).toBe(0);
    await expect(net.ask({ ...raw, dispatchKey: 'ask:owner:forged' })).rejects.toThrow();
    expect(() => operations.ask!('peer', 'x', signal, { dispatchKey: 'ask:other:forged' })).toThrow('session dispatch');
    const { requestId } = await net.ask(raw);
    expect(intents.get(requestId)).toMatchObject({ targetSessionId: 'peer', kind: 'network_ask' });
    tasks.confirmAdmitted.mockRejectedValueOnce(new Error('crash after dispatch'));
    await expect(net.send({ ...raw, taskId: 12 })).rejects.toThrow('crash after dispatch');
    const sendKey = [...intents.keys()][1]!;
    expect(intents.get(sendKey)).toMatchObject({ taskId: 12, kind: 'network_send' });
    expect(states.get(sendKey)).toBe('uncertain');
    const missing = 'ask:owner:missing';
    intents.set(missing, { ...intents.get(requestId)!, dispatchKey: missing });
    const recover = (senderKey?: string) =>
      reconcileNetwork(
        tasks as unknown as TaskObligationService,
        service,
        senderKey ? { deliveryId: 'reply:' + requestId, correlationId: requestId, senderKey } : undefined,
      );
    await recover();
    expect(states.get(missing)).toBe('uncertain');
    expect(states.get(sendKey)).toBe('admitted');
    await recover('wrong');
    expect(states.get(requestId)).toBe('admitted');
    await recover('peer');
    expect(states.get(requestId)).toBe('returned');
    expect(await service.sent({ since: 0 })).toHaveLength(3);
  } finally {
    await service.close();
  }
});
