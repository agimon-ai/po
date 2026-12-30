import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { it, expect, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
const [contribution] = bundles;
import { blockerOrigin } from '../../src/services/blockerAuthority';
import { createBlockerPilot } from '../../src/services/blockerPilot';
import type { RecoveryOptions } from '../../src/services/blockerRecovery/type';
import { eligibility } from '../../src/services/blockerResumption';
import { createBlockerService } from '../../src/services/blockerService';
import { createWakeProvider } from '../../src/services/wakeProvider';

const origin = blockerOrigin('w', 'a');
const peer = blockerOrigin('w', 'b');
const report = {
  category: 'technical',
  requestId: 'one',
  action: 'never execute me',
  links: [
    { relation: 'blocks', entity: { ...peer, authorityPartition: origin.authorityPartition, kind: 'task', taskId: 5 } },
  ],
} as const;
const runtime = {
  ...origin,
  runtimeGeneration: 1,
  trusted: true,
  participating: true,
  profileReady: true,
  revoked: false,
  removed: false,
  purged: false,
  archived: false,
  paused: false,
  fenced: false,
};
async function setup(postgres = false, file = ':memory:') {
  const db = await createTestPoDb(postgres ? await openPgliteConnection() : file);
  const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
  await ns.migrate(contribution.migrations, models);
  const database = ns.connection;
  let time = 0;
  const now = () => time;
  const service = createBlockerService({ database: scopedNamespace(ns), now });
  const first = await service.report(origin, report);
  if (first.status !== 'accepted') throw new Error(first.status);
  const options: RecoveryOptions = {
    database: scopedNamespace(ns),
    now,
    enabled: () => true,
    runtime: async ({ workspaceId, sessionId }) => ({
      ...runtime,
      ...blockerOrigin(workspaceId, sessionId),
      authorizedResumptions: [JSON.stringify([first.blocker.id, 2, 'w', 'b'])],
    }),
    positions: () => ({
      verifyCaller: () => ({ ok: false, reason: 'not-assigned' }),
      route: () => ({ steps: [], skipped: [], endedBy: 'top' }),
    }),
    tasks: () => ({ exists: async () => true, prerequisitesMet: async () => true }),
    random: () => 0.5,
    changed: vi.fn(),
    onChanged: () => vi.fn(),
  };
  return {
    options,
    service,
    db,
    database,
    blocker: first.blocker,
    advance: (at: number) => {
      time = at;
    },
    resolve: () =>
      service.mutate(origin, {
        authorityPartition: origin.authorityPartition,
        kind: 'resolve',
        blockerId: first.blocker.id,
        expectedRevision: 1,
      }),
  };
}

it.each(['sqlite', 'postgres'])(
  'restores one overdue assessment, fences concurrent expiry and stores a bounded receipt on %s',
  async (dialect) => {
    const { db, database, options, advance, blocker } = await setup(dialect === 'postgres');
    try {
      const provider = createWakeProvider(options);
      expect(await provider.deadlines()).toMatchObject([{ at: 900000 }]);
      advance(1000000);
      const admit = vi.fn(async () => {
        expect(await database.get(`SELECT outcome FROM ${contribution.prefix}_attempts`)).toEqual({ outcome: null });
        await createWakeProvider(options).due(origin, admit);
        return true;
      });
      await provider.due(origin, admit);
      expect(admit).toHaveBeenCalledOnce();
      expect(await createWakeProvider(options).deadlines()).toMatchObject([{ at: 2800000 }]);
      const event = await database.get<{ payload: string }>(
        `SELECT payload FROM ${contribution.prefix}_events WHERE revision=2`,
      );
      expect(JSON.parse(event!.payload)).toMatchObject({
        blockerId: blocker.id,
        outcome: 'retry',
        claimGeneration: 1,
        attemptNo: 1,
      });
      expect(event!.payload).not.toContain('leaseToken');
      advance(10000000);
      await provider.due(origin, admit);
      expect(admit).toHaveBeenCalledOnce();
      expect(await provider.deadlines()).toEqual([]);
    } finally {
      await db.close();
    }
  },
  30000,
);

it('lets a concurrent human resolution win, resumes each session once, retries only pending deliveries', async () => {
  const { options, db, advance, resolve, database } = await setup();
  try {
    const provider = createWakeProvider(options);
    advance(900000);
    await provider.due(origin, async (_kind, _key, verify) => {
      expect(await verify()).toBe(true);
      await resolve();
      expect(await verify()).toBe(false);
      return false;
    });
    expect(await database.get(`SELECT state,revision FROM ${contribution.prefix}_items`)).toEqual({
      state: 'resolved',
      revision: 2,
    });
    expect(await provider.deadlines()).toHaveLength(2);
    const admit = vi.fn(async () => true);
    options.tasks = () => undefined;
    await provider.due(peer, admit);
    await provider.due(origin, admit);
    await provider.due(origin, admit);
    expect(admit).toHaveBeenCalledOnce();
    advance(960000);
    options.tasks = () => ({ exists: async () => true, prerequisitesMet: async () => true });
    await createWakeProvider(options).due(peer, admit);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(
      await database.all(
        `SELECT admission_receipt FROM ${contribution.prefix}_resumptions WHERE state='delivered' AND admission_receipt IS NOT NULL`,
      ),
    ).toHaveLength(2);
  } finally {
    await db.close();
  }
});

it('checks current generation, lifecycle, other blockers and task prerequisites before admission', async () => {
  const { db, options, service, blocker, resolve } = await setup();
  try {
    await resolve();
    const check = eligibility(options)({ ...blocker, state: 'resolved', revision: 2 }, peer);
    const valid = (await options.runtime(peer))!;
    expect(await check()).toBe(true);
    for (const delta of [
      { sessionId: 'x' },
      { workspaceId: 'x' },
      { runtimeGeneration: 2 },
      { trusted: false },
      { participating: false },
      { profileReady: false },
      { revoked: true },
      { removed: true },
      { purged: true },
      { archived: true },
      { paused: true },
      { fenced: true },
      { authorityPartition: 'other' },
      { authorityPartition: origin.authorityPartition },
      { authorizedResumptions: undefined },
      { authorizedResumptions: [JSON.stringify([blocker.id, 1, 'w', 'b'])] },
    ]) {
      options.runtime = async () => ({ ...valid, ...delta });
      expect(await check()).toBe(false);
    }
    options.runtime = async () => valid;
    const tasks = options.tasks;
    options.tasks = () => ({ exists: async () => true, prerequisitesMet: async () => false });
    expect(await check()).toBe(false);
    options.tasks = tasks;
    expect(await check()).toBe(true);
    await service.report(origin, { ...report, requestId: 'other' });
    expect(await check()).toBe(false);
  } finally {
    await db.close();
  }
});

it('does not claim outside the pilot or repeat an uncertain admission', async () => {
  const { db, options, database, advance } = await setup();
  try {
    advance(900000);
    const provider = createWakeProvider(options);
    options.enabled = () => false;
    const admit = vi.fn(async () => {
      throw new Error('unknown');
    });
    await provider.due(origin, admit);
    expect(await database.all(`SELECT * FROM ${contribution.prefix}_attempts`)).toEqual([]);
    options.enabled = () => true;
    await provider.due(origin, admit);
    advance(99999999);
    await provider.due(origin, admit);
    expect(admit).toHaveBeenCalledOnce();
    expect(await database.get(`SELECT outcome FROM ${contribution.prefix}_attempts`)).toEqual({ outcome: 'uncertain' });
  } finally {
    await db.close();
  }
});

it('uses the approved host directory and rechecks the live designation before admission', async () => {
  const { db, options, advance, database } = await setup();
  try {
    let approved = false,
      trusted = true;
    const pilot = createBlockerPilot(
      {
        directoryReady: () => true,
        removed: async () => [],
        dormant: () => [],
        scopes: () => [{ ...origin, cwd: '/repo', bot: trusted ? {} : undefined }],
      },
      () => approved,
      async () => runtime,
    );
    const provider = createWakeProvider({ ...options, ...pilot });
    expect(await provider.deadlines()).toEqual([]);
    approved = true;
    advance(900000);
    const admit = vi.fn(async (_kind: string, _key: string, verify: () => Promise<boolean>) => {
      trusted = false;
      return verify();
    });
    await provider.due(origin, admit);
    expect(admit).toHaveBeenCalledOnce();
    expect(await database.get(`SELECT outcome FROM ${contribution.prefix}_attempts`)).toEqual({
      outcome: 'ineligible',
    });
  } finally {
    await db.close();
  }
});

it('rejects a stale lease, never replays a lost outcome and keeps decision expiry non-authorizing', async () => {
  const { options, database, service, db, advance } = await setup();
  try {
    const provider = createWakeProvider(options);
    advance(900000);
    await provider.due(origin, async (_kind, _key, verify) => {
      advance(1020000);
      expect(await verify()).toBe(false);
      return true;
    });
    const admit = vi.fn(async () => true);
    await createWakeProvider(options).due(origin, admit);
    expect(await database.get(`SELECT outcome FROM ${contribution.prefix}_attempts`)).toEqual({ outcome: 'uncertain' });
    await service.report(origin, { ...report, requestId: 'decision', category: 'decision' });
    advance(100000000);
    await provider.due(origin, admit);
    expect(admit).not.toHaveBeenCalled();
    expect(await database.get(`SELECT state FROM ${contribution.prefix}_items WHERE category='decision'`)).toEqual({
      state: 'escalated',
    });
    expect(await database.all(`SELECT * FROM ${contribution.prefix}_resumptions`)).toEqual([]);
  } finally {
    await db.close();
  }
});

it('rejects replacement holders, closed tenure, suspended paths and vacancies', async () => {
  const { options, db, blocker } = await setup();
  try {
    const target = { ...blocker, origin: { ...origin, seat: { positionId: 'seat', tenureId: '2' } } };
    const check = eligibility(options)(target, origin);
    const position = {
      id: 'seat',
      workspaceId: 'w',
      title: 'Lead',
      role: 'lead',
      revision: 2,
      tenure: 2,
      holderSessionId: 'a',
      tenureOpen: true,
    } as const;
    for (const delta of [{ holderSessionId: 'b' }, { tenure: 3 }, { tenureOpen: false }, { lineSuspended: true }]) {
      options.positions = () => ({
        verifyCaller: () => ({ ok: true, position: { ...position, ...delta } }),
        route: () => ({ steps: [], skipped: [], endedBy: 'top' }),
      });
      expect(await check()).toBe(false);
    }
    for (const endedBy of ['suspended', 'top'] as const) {
      options.positions = () => ({
        verifyCaller: () => ({ ok: true, position }),
        route: () => ({
          steps: [],
          skipped: endedBy === 'top' ? [{ workspaceId: 'w', reason: 'vacant' }] : [],
          endedBy,
        }),
      });
      expect(await check()).toBe(false);
    }
  } finally {
    await db.close();
  }
});

it('reopens a real SQLite file after resolution and resumes only outstanding intents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'po-blocker-'));
  const file = join(dir, 'test.sqlite');
  try {
    const { options, db, resolve } = await setup(false, file);
    try {
      await resolve();
      await createWakeProvider(options).due(origin, async () => true);
    } finally {
      await db.close();
    }
    const reopened = await createTestPoDb(file);
    try {
      const ns = reopened.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
      await ns.migrate(contribution.migrations, models);
      const provider = createWakeProvider({ ...options, database: scopedNamespace(ns) });
      expect(await provider.deadlines()).toMatchObject([{ sessionId: 'b' }]);
      await provider.due(peer, async () => true);
      expect(await provider.deadlines()).toEqual([]);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('dispatches once when PostgreSQL replays each transaction callback after rollback', async () => {
  const { options, database, db, advance } = await setup(true);
  try {
    const rollback = new Error('simulate serialization retry');
    const transaction = options.database.transaction.bind(options.database);
    const replay: typeof transaction = async (callback) => {
      try {
        await transaction(async (tx) => {
          await callback(tx);
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
      return transaction(callback);
    };
    const provider = createWakeProvider({ ...options, database: { ...options.database, transaction: replay } });
    advance(900000);
    const admit = vi.fn(async () => true);
    await provider.due(origin, admit);
    expect(admit).toHaveBeenCalledOnce();
    expect(await database.all(`SELECT outcome FROM ${contribution.prefix}_attempts`)).toEqual([{ outcome: 'retry' }]);
  } finally {
    await db.close();
  }
}, 30000);

it.each(['sqlite', 'postgres'])(
  'retains exhausted pending and uncertain deliveries without replay on %s',
  async (dialect) => {
    const { db, database, resolve, options, advance } = await setup(dialect === 'postgres');
    try {
      await resolve();
      const provider = createWakeProvider(options);
      const lost = vi.fn(async () => {
        throw new Error('lost acknowledgement');
      });
      await expect(provider.due(origin, lost)).rejects.toThrow('lost acknowledgement');
      const prerequisitesMet = vi.fn(async () => true);
      options.tasks = () => ({ exists: async () => true, prerequisitesMet });
      const deny = vi.fn(async () => false);
      await Promise.all([provider.due(peer, deny), createWakeProvider(options).due(peer, deny)]);
      expect(deny).toHaveBeenCalledOnce();
      expect(prerequisitesMet).toHaveBeenCalledWith({ ...peer, kind: 'task', taskId: 5 });
      for (const at of [60000, 180000, 420000, 900000]) {
        expect(await provider.deadlines()).toMatchObject([{ sessionId: 'b', at }]);
        advance(at);
        await provider.due(peer, deny);
      }
      advance(99999999);
      const restarted = createWakeProvider(options);
      expect(await restarted.deadlines()).toEqual([]);
      await restarted.due(peer, deny);
      await restarted.due(origin, lost);
      expect(lost).toHaveBeenCalledOnce();
      expect(deny).toHaveBeenCalledTimes(5);
      expect(
        await database.all(
          `SELECT state,retry_count,next_retry_at,admission_receipt FROM ${contribution.prefix}_resumptions ORDER BY session_id`,
        ),
      ).toEqual([
        { state: 'uncertain', retry_count: 0, next_retry_at: null, admission_receipt: null },
        { state: 'pending', retry_count: 5, next_retry_at: null, admission_receipt: null },
      ]);
    } finally {
      await db.close();
    }
  },
  30000,
);
