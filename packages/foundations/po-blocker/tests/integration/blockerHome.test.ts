import { PO_OPERATIONAL_BLOCKERS_CONTRACT, type PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { blockersChannel } from '../../src/extensions/(backend)/channel/_lib/blockers';
const [contribution] = bundles;
import { blockerOrigin, sessionLink } from '../../src/services/blockerAuthority';
import { blockerHome } from '../../src/services/blockerHome';
import { createBlockerService } from '../../src/services/blockerService';

const session = { workspaceId: 'work', sessionId: 'owner', cwd: '/work', name: 'Taylor' };
const caller = {
  hostOwner: true,
  interactiveChannel: 'phone',
  connectionId: 'phone1',
  canInteract: (id: string) => id === session.sessionId,
} as const;
async function fixture() {
  const db = await createTestPoDb(':memory:');
  const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
  await ns.migrate(contribution.migrations, models);
  const service = createBlockerService({ database: scopedNamespace(ns) });
  const scope = {
    resolve: (contract: unknown) => (contract === PO_OPERATIONAL_BLOCKERS_CONTRACT ? service : undefined),
    follow: (_: unknown, bind: (s: typeof service) => () => void) => bind(service),
  } as unknown as PoServerScopeService;
  const origin = blockerOrigin(session.workspaceId, session.sessionId);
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
  const { db, request, home } = await fixture();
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
    expect(await home.action('retryNow', request, caller)).toEqual({ status: 'accepted' });
    expect(await home.action('resolve', request, caller)).toEqual({ status: 'conflict' });
    expect(await home.action('resolve', { ...request, expectedRevision: 2 }, caller)).toEqual({ status: 'accepted' });
    expect(await home.action('resolve', { ...request, expectedRevision: 2 }, caller)).toEqual({ status: 'conflict' });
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
