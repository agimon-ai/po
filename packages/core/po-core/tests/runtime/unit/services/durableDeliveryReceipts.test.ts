import { PoProtocolError } from '@agimon-ai/po-contract';
import { createPoProtocolClient, createPoProtocolServer, memoryLinkPair } from '@agimon-ai/po-transport';
import { describe, expect, it } from 'vitest';

import { PoSessionDeliveryContract } from '../../../../src/schemas/protocolSessionDeliveryContract';
import { serveAgentSessions } from '../../../../src/server/agentSessionServe';
import {
  admitDeliveryTx,
  lookupDeliveryReceipt,
  parseDeliveryReceiptsLedger,
  type HeldQueue,
} from '../../../../src/services/durableQueue';
import { DeliveryReceiptsDoc, HeldQueueDoc } from '../../../../src/services/durableQueue/docs';
import { deliveryActorKey } from '../../../../src/services/durableQueue/receiptIdentity';

function createFakeTx() {
  const docs = new Map<string, { json: string }>([
    [HeldQueueDoc.definition.kind, { json: HeldQueueDoc.definition.initial().json }],
    [DeliveryReceiptsDoc.definition.kind, { json: DeliveryReceiptsDoc.definition.initial().json }],
  ]);
  return {
    docs,
    tx: {
      doc: async (def: { definition: { kind: string } }) => {
        const entry = docs.get(def.definition.kind);
        if (!entry) throw new Error(`Missing doc ${def.definition.kind}`);
        return entry;
      },
    },
  };
}

describe('durable delivery receipts (po.session.delivery@1)', () => {
  it('isolates colon collisions, organizations, incarnations and hosts without matching legacy keys', async () => {
    const member = { kind: 'member' as const, issuer: 'a:b', subject: 'c', org: 'team', orgIncarnation: 1 };
    const actorKey = deliveryActorKey(member)!;
    const keys = [
      actorKey,
      deliveryActorKey({ ...member, issuer: 'a', subject: 'b:c' }),
      deliveryActorKey({ ...member, org: 'other' }),
      deliveryActorKey({ ...member, orgIncarnation: 2 }),
      deliveryActorKey({ kind: 'host_owner', hostId: 'a' }),
      deliveryActorKey({ kind: 'host_owner', hostId: 'b' }),
      'collaboration:a:b:c',
    ];
    const { docs, tx } = createFakeTx();
    const doc = docs.get(DeliveryReceiptsDoc.definition.kind)!;
    const request = {
      clientRequestId: 'same',
      expiresAt: 100,
      now: 1,
      intent: 'next_run' as const,
      payloadDigest: 'digest',
      message: 'text',
    };
    const legacy = ['member:a:b:c', 'local-owner', 'host'];
    doc.json = JSON.stringify({
      receipts: legacy.map((key) => ({ ...request, actorKey: key, receiptId: key, admittedAt: 1 })),
    });
    for (const key of legacy) {
      expect(() =>
        lookupDeliveryReceipt(parseDeliveryReceiptsLedger(doc.json), { ...request, actorKey: key }),
      ).toThrow();
      await expect(admitDeliveryTx(tx as never, { ...request, actorKey: key, receiptId: 'new' })).rejects.toThrow();
    }
    for (const [index, key] of keys.entries()) {
      const args = { ...request, actorKey: key! };
      expect(lookupDeliveryReceipt(parseDeliveryReceiptsLedger(doc.json), args)).toEqual({ status: 'not_seen' });
      expect((await admitDeliveryTx(tx as never, { ...args, receiptId: String(index) })).admittedNew).toBe(true);
      expect(lookupDeliveryReceipt(parseDeliveryReceiptsLedger(doc.json), args)).toMatchObject({
        receiptId: String(index),
      });
    }
    expect(parseDeliveryReceiptsLedger(doc.json).receipts).toHaveLength(keys.length + legacy.length);
  });

  it('commits atomically, deduplicates retries, allows distinct IDs, rejects conflicts and expiry', async () => {
    const { docs, tx } = createFakeTx();
    const actorKey = deliveryActorKey({ kind: 'host_owner', hostId: 'h1' })!;
    const now = 1_700_000_000_000;

    // First admission succeeds and pushes to HeldQueueDoc + DeliveryReceiptsDoc.
    const first = await admitDeliveryTx(tx as never, {
      actorKey,
      intent: 'next_run',
      clientRequestId: 'req-1',
      payloadDigest: 'digest-a',
      message: 'Deploy the fix',
      expiresAt: now + 60_000,
      receiptId: 'rcpt-1',
      now,
    });
    expect(first).toEqual({
      admittedNew: true,
      response: { status: 'admitted', receiptId: 'rcpt-1', admittedAt: now, expiresAt: now + 60_000 },
    });
    expect((JSON.parse(docs.get(HeldQueueDoc.definition.kind)!.json) as HeldQueue).held).toHaveLength(1);

    // Retry with identical (actorKey, intent, clientRequestId, payloadDigest) returns same receipt, zero extra queue entries.
    const retry = await admitDeliveryTx(tx as never, {
      actorKey,
      intent: 'next_run',
      clientRequestId: 'req-1',
      payloadDigest: 'digest-a',
      message: 'Deploy the fix',
      expiresAt: now + 120_000,
      receiptId: 'rcpt-2',
      now: now + 5_000,
    });
    expect(retry).toEqual({
      admittedNew: false,
      response: { status: 'admitted', receiptId: 'rcpt-1', admittedAt: now, expiresAt: now + 60_000 },
    });
    expect((JSON.parse(docs.get(HeldQueueDoc.definition.kind)!.json) as HeldQueue).held).toHaveLength(1);

    // Conflicting digest reuse is refused without admitting.
    const conflict = await admitDeliveryTx(tx as never, {
      actorKey,
      intent: 'next_run',
      clientRequestId: 'req-1',
      payloadDigest: 'digest-different',
      message: 'Different message',
      expiresAt: now + 60_000,
      receiptId: 'rcpt-3',
      now: now + 5_000,
    });
    expect(conflict.admittedNew).toBe(false);
    expect(conflict.response.status).toBe('conflict');
    expect((JSON.parse(docs.get(HeldQueueDoc.definition.kind)!.json) as HeldQueue).held).toHaveLength(1);

    // Identical text under distinct clientRequestId admits a second distinct entry.
    const second = await admitDeliveryTx(tx as never, {
      actorKey,
      intent: 'next_run',
      clientRequestId: 'req-2',
      payloadDigest: 'digest-a',
      message: 'Deploy the fix',
      expiresAt: now + 60_000,
      receiptId: 'rcpt-4',
      now: now + 6_000,
    });
    expect(second.admittedNew).toBe(true);
    expect((JSON.parse(docs.get(HeldQueueDoc.definition.kind)!.json) as HeldQueue).held).toHaveLength(2);

    // Expired request is rejected without admitting.
    const expired = await admitDeliveryTx(tx as never, {
      actorKey,
      intent: 'next_run',
      clientRequestId: 'req-expired',
      payloadDigest: 'digest-x',
      message: 'Too late',
      expiresAt: now - 1,
      receiptId: 'rcpt-5',
      now,
    });
    expect(expired).toEqual({ admittedNew: false, response: { status: 'expired' } });
    expect((JSON.parse(docs.get(HeldQueueDoc.definition.kind)!.json) as HeldQueue).held).toHaveLength(2);

    // Lookup proves admitted, not_seen within retention, and expired past window.
    const ledger = parseDeliveryReceiptsLedger(docs.get(DeliveryReceiptsDoc.definition.kind)!.json);
    expect(lookupDeliveryReceipt(ledger, { actorKey, clientRequestId: 'req-1', expiresAt: now + 60_000, now })).toEqual(
      { status: 'admitted', receiptId: 'rcpt-1', admittedAt: now, expiresAt: now + 60_000 },
    );
    expect(
      lookupDeliveryReceipt(ledger, {
        actorKey,
        clientRequestId: 'req-missing',
        expiresAt: now + 60_000,
        now,
      }),
    ).toEqual({ status: 'not_seen' });
    expect(
      lookupDeliveryReceipt(ledger, { actorKey, clientRequestId: 'req-missing', expiresAt: now - 1, now }),
    ).toEqual({ status: 'expired' });
  });

  it('refuses po.session.delivery@1 on mirror routes with explicit not_found', async () => {
    const server = createPoProtocolServer({ name: 'test' });
    const dispose = serveAgentSessions(server, {
      resolve: () => ({
        generation: 1,
        forward: {
          connected: () => true,
          session: { status: 'live' },
        } as never,
        permitted: () => true,
      }),
    });
    const [clientLink, serverLink] = memoryLinkPair();
    server.accept(serverLink, { id: 'p1' });
    const client = createPoProtocolClient({ openLink: async () => clientLink });
    try {
      await client.connect();
      await expect(client.get(PoSessionDeliveryContract, { sessionId: 's-mirror' })).rejects.toMatchObject({
        code: 'not_found',
      } satisfies Partial<PoProtocolError>);
    } finally {
      client.dispose();
      dispose();
    }
  });
});
