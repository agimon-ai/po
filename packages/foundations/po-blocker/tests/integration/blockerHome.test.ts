import { PO_OPERATIONAL_BLOCKERS_CONTRACT, type PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { blockersChannel } from '../../src/extensions/(backend)/channel/_lib/blockers';
const [contribution] = bundles;
import { blockerOrigin, sessionLink } from '../../src/services/blockerAuthority';
import { blockerProgress, blockerHome } from '../../src/services/blockerHome';
import { createBlockerService } from '../../src/services/blockerService';
import * as store from '../../src/services/blockerStore/queries';

const session = { workspaceId: 'work', sessionId: 'owner', cwd: '/work', name: 'Taylor' };
const caller = {
  hostOwner: true,
  interactiveChannel: 'phone',
  connectionId: 'phone1',
  canInteract: (id: string) => id === session.sessionId,
} as const;
async function fixture(seat?: { positionId: string; tenureId: string }) {
  const db = await createTestPoDb(':memory:');
  const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
  await ns.migrate(contribution.migrations, models);
  const service = createBlockerService({ database: scopedNamespace(ns) });
  const scope = {
    resolve: (contract: unknown) => (contract === PO_OPERATIONAL_BLOCKERS_CONTRACT ? service : undefined),
    follow: (_: unknown, bind: (s: typeof service) => () => void) => bind(service),
  } as unknown as PoServerScopeService;
  const origin = { ...blockerOrigin(session.workspaceId, session.sessionId), seat };
  const report = await service.report(origin, {
    category: 'technical',
    action: 'Restore access',
    requestId: 'first',
    links: [sessionLink(origin)],
  });
  if (report.status !== 'accepted') throw new Error(report.status);
  const request = { blockerId: report.blocker.id, expectedRevision: 1 };
  const sessions = () => [session];
  return { db, scope, service, origin, request, sessions, home: blockerHome(scope, sessions) };
}
it('checks interactive identity and revision before durable retry or one-time resolution', async () => {
  const { db, scope, sessions, request } = await fixture();
  const intervened = vi.fn();
  const home = blockerHome(scope, sessions, intervened);
  try {
    for (const override of [
      { hostOwner: false },
      { connectionId: undefined },
      { interactiveChannel: undefined },
      { canInteract: undefined },
      { signal: AbortSignal.abort() },
    ]) {
      const denied = { ...caller, ...override };
      expect(await home.snapshot(denied)).toEqual({ coverage: 'unavailable', items: [] });
      expect(await home.action('resolve', request, denied)).toEqual({ status: 'unavailable' });
    }
    expect(await home.snapshot(caller)).toMatchObject({
      coverage: 'complete',
      items: [{ owner: 'Taylor', affectedCount: 1, canRetry: true }],
    });
    expect(await home.action('details', request, caller)).toMatchObject({
      status: 'accepted',
      events: [{ timestamp: expect.any(Number) }],
    });
    expect(intervened).not.toHaveBeenCalled();
    expect(await home.action('retryNow', request, caller)).toEqual({ status: 'accepted' });
    expect(await home.action('resolve', request, caller)).toEqual({ status: 'conflict' });
    expect(await home.action('resolve', { ...request, expectedRevision: 2 }, caller)).toEqual({ status: 'accepted' });
    expect(await home.action('resolve', { ...request, expectedRevision: 2 }, caller)).toEqual({ status: 'conflict' });
    // Denied, read-only and conflicting requests are not interventions.
    expect(intervened.mock.calls).toEqual([1, 2].map((rev) => ['unblock', JSON.stringify([request.blockerId, rev])]));
    expect(await home.snapshot({ ...caller, connectionId: 'reconnected' })).toEqual({
      coverage: 'complete',
      items: [],
    });
    expect(await db.connection.all(`SELECT * FROM ${contribution.prefix}_resumptions`)).toHaveLength(1);
  } finally {
    await db.close();
  }
});
it('marks linked sessions for hub filtering, withholds inaccessible work and drops removed session projections', async () => {
  const { scope, db, service, origin, request, sessions, home } = await fixture();
  const publish = vi.fn();
  const source = blockersChannel(scope).start({ sessions, publish } as unknown as PoHubChannelHost);
  try {
    await vi.waitFor(() =>
      expect(source.homeFor?.(session)).toMatchObject({ coverage: 'ready', entities: [{ kind: 'blocked' }] }),
    );
    await service.mutate(origin, {
      ...request,
      authorityPartition: origin.authorityPartition,
      kind: 'attach',
      link: sessionLink({ ...origin, sessionId: 'private' }),
    });
    await vi.waitFor(() => expect(source.homeFor?.(session)?.entities[0]?.relatedSessionIds).toEqual(['private']));
    expect((await home.snapshot(caller)).items).toEqual([]);
    expect(await home.action('details', request, caller)).toEqual({ status: 'unavailable' });
    expect(source.homeFor?.({ ...session, workspaceId: 'other' })).toEqual({ coverage: 'unavailable', entities: [] });
    source.sessionRemoved?.(session.sessionId);
    expect(source.homeFor?.(session)).toEqual({ coverage: 'unavailable', entities: [] });
  } finally {
    source.close();
    await db.close();
  }
});

const seat = { positionId: 'position', tenureId: '2' };
it('attributes only matching seats, not names or a previous tenure, and keeps dormant refs read-only', async () => {
  const { scope, origin, db, request, service } = await fixture(seat);
  try {
    const reader = blockerProgress(scope);
    const identity = {
      workspaceId: origin.workspaceId,
      sessionId: origin.sessionId,
      authorityPartition: origin.authorityPartition,
      ...seat,
    };
    const input = { ...identity, live: false, current: () => true, asOf: Date.now(), timeZone: 'UTC' };
    const other = { ...session, sessionId: 'other' };
    const otherOrigin = { ...blockerOrigin(other.workspaceId, other.sessionId), seat };
    await service.report(otherOrigin, {
      category: 'technical',
      action: 'Other work',
      requestId: 'second',
      links: [sessionLink(otherOrigin)],
    });
    const owner = { ...caller, canInteract: () => true };
    const home = await blockerHome(scope, () => [session, other]).snapshot(owner);
    expect(home.items.map((item) => item.owner)).toEqual(['Taylor', 'Taylor']);
    expect(JSON.stringify(home)).not.toContain('tenureId');
    expect(await reader.read([input], owner)).toEqual({
      coverage: 'complete',
      items: [
        {
          ...identity,
          id: request.blockerId,
          revision: 1,
          kind: 'blocker',
          title: 'Restore access',
          canResolve: false,
        },
      ],
    });
    for (const patch of [
      { positionId: 'wrong' },
      { tenureId: '1' },
      { authorityPartition: 'wrong' },
      { workspaceId: 'wrong' },
      { sessionId: 'wrong' },
      { asOf: 0 },
    ])
      expect((await reader.read([{ ...input, ...patch }], owner)).items).toEqual([]);
    expect(await reader.read([input], { ...caller, hostOwner: false })).toEqual({ coverage: 'unavailable', items: [] });
    let current = true;
    const pending = reader.read([{ ...input, current: () => current }], caller);
    current = false;
    expect((await pending).items).toEqual([]);
    let allowed = true;
    const revoked = reader.read([input], { ...caller, canInteract: () => allowed });
    allowed = false;
    expect((await revoked).items).toEqual([]);
  } finally {
    await db.close();
  }
});
it('batches blockers, links and attempts with a fixed query count and reports truncated coverage', async () => {
  const { db, service, origin, home } = await fixture();
  try {
    for (let i = 0; i < 20; i++)
      await service.report(origin, {
        category: 'technical',
        requestId: String(i),
        action: 'Repair',
        links: [sessionLink(origin)],
      });
    const history = vi.spyOn(service, 'history');
    const original = store.queries;
    const reads = vi.fn();
    const query = vi.spyOn(store, 'queries').mockImplementation((tx) => {
      const q = original(tx);
      return {
        ...q,
        selectItems(...args) {
          reads('items');
          return q.selectItems(...args);
        },
        selectLinks(...args) {
          reads('links');
          return q.selectLinks(...args);
        },
        selectEvents(...args) {
          reads('events');
          return q.selectEvents(...args);
        },
      };
    });
    try {
      expect((await home.snapshot(caller)).items).toHaveLength(21);
      expect(reads.mock.calls).toEqual([['items'], ['links'], ['events']]);
      expect(history).not.toHaveBeenCalled();
      expect((await service.readHome(Array.from({ length: 501 }, (_, i) => String(i)))).partial).toBe(true);
    } finally {
      query.mockRestore();
    }
  } finally {
    await db.close();
  }
});

it('deduplicates Home attention by entity and revision', async () => {
  const { service, home, db } = await fixture();
  try {
    const read = service.readHome.bind(service);
    vi.spyOn(service, 'readHome').mockImplementation(async (partitions) => {
      const result = await read(partitions);
      return { ...result, records: [...result.records, ...result.records] };
    });
    expect((await home.snapshot(caller)).items).toHaveLength(1);
  } finally {
    await db.close();
  }
});
