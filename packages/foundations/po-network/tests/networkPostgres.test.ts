import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { it, expect } from 'vitest';

import migrations, { models } from '../generated/migrations';
import { deliveryStorage } from '../src/services/networkDatabase/delivery';
import { createPeerReplayGuardAsync } from '../src/services/peerTransport';
import { createPlacementJournal } from '../src/services/placement/journal';

it('generates inbox identities and enforces replay and placement limits on PostgreSQL', async () => {
  const host = await createTestPoDb(await openPgliteConnection());
  try {
    const [model] = migrations;
    const namespace = host.namespace(model.prefix, { ownerPackage: '@agimon-ai/po-network' });
    await namespace.migrate(model.migrations, models);
    const db = scopedNamespace(namespace);
    const delivery = deliveryStorage(db);
    await delivery.queue({
      session_key: 'a',
      recipient_key: 'b',
      delivery_id: 'one',
      kind: 'message',
      prompt: 'hello',
      delivery_mode: 'prompt',
      metadata_json: '{}',
      created_at: 1,
    });
    await delivery.deposit('a', 'one', 2);
    await delivery.deposit('a', 'one', 3);
    expect(await delivery.inboxPage('b', 'accepted', 0, 10)).toEqual([
      { entry_seq: 1, delivery_id: 'one', sender_key: 'a' },
    ]);
    const guard = await createPeerReplayGuardAsync(db);
    const request = new Request('https://po.local/inbox', { headers: { 'x-po-session-signature': 'first' } });
    expect(await guard.admitResult(request, 100)).toBe('accepted');
    expect(await guard.admitResult(request, 100)).toBe('replayed');
    const journal = await createPlacementJournal(db, 'caller', () => 100);
    const reserve = (attemptId: string) =>
      journal.reserve(
        {
          digest: 'd',
          target: { networkId: 'net', hostId: 'host' },
          workspaceId: 'w',
          kind: 'session',
          receipt: { state: 'pending', attemptId },
        },
        { starts: 1, windowMs: 10 },
      );
    expect(await reserve('one')).toMatchObject({ created: true });
    expect(await reserve('two')).toBe('quota');
    expect(await journal.reserveLane('first', 'parent', 1, 10)).toBe(true);
    expect(await journal.reserveLane('second', 'parent', 1, 10)).toBe(false);
  } finally {
    await host.close();
  }
}, 30000);
