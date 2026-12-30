import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoSessionDeliveryService } from '@agimon-ai/po-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionDirectory } from '../src/services/sessionDirectory';
import { createSessionGroupDeliveryAuthorizer, createSessionIntercom } from '../src/services/sessionIntercom';
import { openTestGroupStore } from './groupDatabase';

const directories: string[] = [];
const SELF = 'peer/host-a/session-a';
const TARGET = 'peer/host-b/session-b';

async function groupStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-intercom-'));
  directories.push(directory);
  const store = await openTestGroupStore(path.join(directory, 'groups.sqlite'));
  await store.create('friends', 'operator', [SELF, TARGET]);
  return store;
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Session intercom surface', () => {
  it('discovers group members and sends attributed messages and correlated reports through Session delivery', async () => {
    const groups = await groupStore();
    const directory = createSessionDirectory({ authorizeDiscovery: () => ({ capabilities: ['message'] }) });
    directory.observe({
      hostId: 'host-b',
      sessionId: 'session-b',
      hostIncarnation: 'boot-b',
      sessionIncarnation: 'runtime-b',
      sequence: 1,
      observedAt: Date.now(),
      staleAfterMs: 1_000,
      deliveryTarget: 'transport-target',
      reachability: 'reachable',
      runtime: 'ready',
      activity: 'busy',
      voice: { eligible: false, readiness: 'not_ready' },
    });
    const deliver = vi.fn(async (request) => ({ deliveryId: request.deliveryId ?? 'generated' }));
    const delivery = {
      recipientKey: 'self',
      deliver,
      waitForAdmission: vi.fn(),
      inbox: vi.fn(async () => []),
      receive: vi.fn(),
      consume: vi.fn(),
      outbox: vi.fn(),
      sent: vi.fn(async () => []),
      stageDigest: vi.fn(),
      readmit: vi.fn(),
      record: vi.fn(),
      close: vi.fn(),
    } satisfies PoSessionDeliveryService;
    const intercom = createSessionIntercom({ selfReference: SELF, directory, groups, delivery });

    expect(await intercom.discover()).toEqual([
      expect.objectContaining({ reference: TARGET, capabilities: ['message'], runtime: 'ready' }),
    ]);
    await intercom.send({ targetReference: TARGET, groupId: 'friends', text: 'Hello', correlationId: 'task-1' });
    await intercom.report({
      targetReference: TARGET,
      groupId: 'friends',
      text: 'Finished',
      correlationId: 'task-1',
      status: 'done',
    });
    expect(deliver).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        recipientKey: 'transport-target',
        kind: 'session-message',
        prompt: `[Session message from ${SELF}] Hello`,
        metadata: expect.objectContaining({ sourceReference: SELF, targetReference: TARGET, groupId: 'friends' }),
      }),
    );
    expect(deliver).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ kind: 'session-report', metadata: expect.objectContaining({ reportStatus: 'done' }) }),
    );
    await groups.close();
  });

  it('keeps revoked delivery evidence durable but hides it from the removed caller', async () => {
    const groups = await groupStore();
    const directory = createSessionDirectory({ authorizeDiscovery: () => ({ capabilities: ['message'] }) });
    const evidence = {
      deliveryId: 'delivery-1',
      senderKey: 'transport-target',
      recipientKey: 'self',
      kind: 'session-message',
      prompt: 'Historical message',
      delivery: 'prompt' as const,
      metadata: { sourceReference: TARGET, targetReference: SELF, groupId: 'friends' },
      state: 'admitted' as const,
      consumed: false,
    };
    const delivery = {
      recipientKey: 'self',
      deliver: vi.fn(),
      waitForAdmission: vi.fn(),
      inbox: vi.fn(async () => [evidence]),
      receive: vi.fn(),
      consume: vi.fn(),
      outbox: vi.fn(async () => ({
        deliveryId: 'delivery-1',
        recipientKey: 'transport-target',
        kind: 'session-message',
        metadata: evidence.metadata,
        state: 'acknowledged' as const,
      })),
      sent: vi.fn(async () => []),
      stageDigest: vi.fn(),
      readmit: vi.fn(),
      record: vi.fn(),
      close: vi.fn(),
    } satisfies PoSessionDeliveryService;
    const intercom = createSessionIntercom({ selfReference: SELF, directory, groups, delivery });
    expect(await intercom.messages()).toHaveLength(1);
    expect(await intercom.delivery('delivery-1')).toBeDefined();

    await groups.mutate({ groupId: 'friends', authority: 'operator', expectedRevision: 1, remove: [SELF] });
    expect(await delivery.inbox()).toEqual([evidence]);
    expect(await intercom.messages()).toEqual([]);
    expect(await intercom.delivery('delivery-1')).toBeUndefined();
    await groups.close();
  });

  it('revalidates authoritative membership and blocks messaging after removal', async () => {
    const groups = await groupStore();
    const authorize = createSessionGroupDeliveryAuthorizer({
      selfReference: SELF,
      groups,
      peerReference: (key) => (key === 'transport-target' ? TARGET : undefined),
    });
    const metadata = { sourceReference: SELF, targetReference: TARGET, groupId: 'friends' };
    expect(await authorize('transport-target', metadata)).toBe(true);
    await groups.mutate({
      groupId: 'friends',
      authority: 'operator',
      expectedRevision: 1,
      remove: [TARGET],
    });
    expect(await authorize('transport-target', metadata)).toBe(false);
    // Partial routing metadata must fail closed before fallback even when fallback returns true.
    const authorizeWithFallback = createSessionGroupDeliveryAuthorizer({
      selfReference: SELF,
      groups,
      peerReference: (key) => (key === 'transport-target' ? TARGET : undefined),
      fallback: () => true,
    });
    expect(await authorizeWithFallback('transport-target', { groupId: 'friends' })).toBe(false);
    expect(await authorizeWithFallback('transport-target', { sourceReference: SELF })).toBe(false);
    expect(await authorizeWithFallback('transport-target', {})).toBe(true);
    await groups.close();
  });
});
