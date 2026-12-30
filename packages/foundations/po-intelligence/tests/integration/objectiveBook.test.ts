import {
  PO_OBJECTIVE_LINK_CONTRACT,
  PO_POSITIONS_CONTRACT,
  type PoPositionInboxSource,
  type PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { migrationRunner, PO_DB_SCOPED_PROVIDER } from '@agimon-ai/po-db';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import { serverPlugin } from '../../generated/server';
import { OBJECTIVE_BOOK_ADMIN_CONTRACT, OBJECTIVE_BOOK_CONTRACT } from '../../src/services/objectiveBook/open';

const OWNER = '@agimon-ai/po-intelligence';
const key = { ownerType: 'organization', ownerId: 'org', objectiveId: 'calls' } as const;
const draft = {
  measure: 'Follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'weekly', timeZone: 'UTC' },
} as const;

async function computer() {
  const db = await createTestPoDb();
  const start = async (ready: boolean, positions?: PoPositionsService) => {
    const scope = await PoServerScope.open('host');
    const notice = vi.fn();

    const registration = () => ({ mounted: true, dispose: vi.fn() });
    await scope.serve({
      host: {
        scope: 'host',
        context: { scope: 'host', cwd: '/repo', onNotice: notice, sessionService: { scopes: () => [] } },
        registerApi: registration,
        registerChannel: registration,
        registerMethod: registration,
        mounted: () => [],
        mountedChannels: () => [],
      } as unknown as PoServerHostService,
      platform: createNodePlatform(),
    });

    expect(scope.resolve(OBJECTIVE_BOOK_CONTRACT)).toBeUndefined();
    if (positions) await scope.bind(PO_POSITIONS_CONTRACT, positions);
    await scope.install([serverPlugin]);
    await scope.bind(PO_DB_SCOPED_PROVIDER, async (ownerPackage) => {
      if (!ready) throw new Error('Unavailable');
      return scopedNamespace(db.namespace(contributions[0].prefix, { ownerPackage }), db);
    });
    return { scope, notice };
  };
  return { db, start };
}

afterEach(() => vi.useRealTimers());

it('opens with the installed package once storage is ready, and keeps its records across a restart', async () => {
  const { db, start } = await computer();

  const missing = await start(false);
  await vi.waitFor(() => expect(missing.notice).toHaveBeenCalledWith(expect.stringContaining('unavailable')));
  expect(missing.scope.resolve(OBJECTIVE_BOOK_CONTRACT)).toBeUndefined();
  await missing.scope.dispose();

  const [report] = await migrationRunner(db, [
    { ownerPackage: OWNER, required: true, contributions, models: models[db.dialect as 'sqlite'] },
  ]).apply();
  expect(report).toMatchObject({ prefix: contributions[0].prefix, committed: true });

  const first = await start(true);
  await vi.waitFor(() => expect(first.scope.resolve(OBJECTIVE_BOOK_CONTRACT)).toBeDefined());
  const admin = first.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)!;
  await admin.apply([{ kind: 'create', key, draft }], { reason: 'Agreed.', approvedBy: 'owner' });
  await admin.recordFromSource({
    readingId: 'r1',
    key,
    expectedRevision: 1,
    amount: 4,
    evidenceKey: 'crm:1',
    sourceId: 'crm',
    proof: 'measured',
  });
  const { window: week, measure, unit, target, doneCondition, requiredEvidence } = draft;
  const from = Date.UTC(2026, 11, 21);
  await admin.importReceipts(
    'rep',
    'deleted-session',
    [{ id: 'calls', measure, unit, target, doneCondition, requiredEvidence, window: week }],
    [
      {
        objectiveId: 'calls',
        definitionToken: 'token',
        window: String(from) + ':' + String(from + 7 * 86_400_000),
        actual: 2,
        evidenceRef: 'crm:2',
        runId: 'run',
        receiptId: 'a',
        recordedAt: from + 1,
        late: false,
      },
    ],
  );
  const saved = await admin.exportAll();
  expect(saved.tables['readings']).toHaveLength(2);
  // Another package may read numbers, and has no way to change them.
  expect(Object.keys(first.scope.resolve(OBJECTIVE_BOOK_CONTRACT)!).sort()).toEqual([
    'list',
    'onChanged',
    'read',
    'status',
  ]);
  await first.scope.dispose();

  const second = await start(true);
  await vi.waitFor(() => expect(second.scope.resolve(OBJECTIVE_BOOK_CONTRACT)).toBeDefined());
  expect(await second.scope.resolve(OBJECTIVE_BOOK_CONTRACT)!.status(key)).toMatchObject({ value: 4 });
  // Results belong to the position, so deleting the session that recorded them removes nothing.
  await db.notifySessionRemoved('deleted-session');
  expect(await second.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)!.exportAll()).toEqual(saved);
  expect(second.notice).not.toHaveBeenCalled();
  await second.scope.dispose();
});

it('moves an unanswered decision up after a restart, with no assistant running', async () => {
  const HOUR = 3_600_000;
  const { db, start } = await computer();
  await migrationRunner(db, [
    { ownerPackage: OWNER, required: true, contributions, models: models[db.dialect as 'sqlite'] },
  ]).apply();
  const seat = (id: string) => ({
    id,
    title: id,
    workspaceId: 'w',
    role: 'member',
    holderSessionId: 's-' + id,
    tenure: 1,
    tenureOpen: true,
    revision: 1,
  });
  const seats = [seat('manager'), seat('rep')];
  let inbox: PoPositionInboxSource | undefined;
  const positions = {
    list: () => seats,
    verifyCaller: ({ sessionId }: { sessionId: string }) => ({
      ok: true,
      position: seats.find(({ holderSessionId }) => holderSessionId === sessionId),
    }),
    route: (id: string) => ({ steps: id === 'rep' ? [{ positionId: 'manager', tenure: 1 }] : [] }),
    registerInboxSource: (source: PoPositionInboxSource) => {
      if (source.id === 'objective-decisions') inbox = source;
      return { changed: () => undefined, dispose: () => undefined };
    },
    onChanged: () => () => undefined,
  } as unknown as PoPositionsService;
  const rep = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' } as const;

  const first = await start(true, positions);
  await vi.waitFor(() => expect(first.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)).toBeDefined());
  const book = first.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)!;
  await book.setup(
    {
      rules: [
        {
          scope: { scopeType: 'position', scopeId: 'manager' },
          expectedRevision: 0,
          rules: { targetChange: { raisePercent: 50, lowerPercent: 0 }, moveUpAfterHours: 2 },
        },
      ],
      objectives: [{ kind: 'create', key: rep, draft }],
    },
    { reason: 'Agreed.', approvedBy: 'owner' },
  );
  const links = first.scope.resolve(PO_OBJECTIVE_LINK_CONTRACT)!;
  const authorityPartition = JSON.stringify(['w', 's-rep']);
  const origin = {
    workspaceId: 'w',
    sessionId: 's-rep',
    authorityPartition,
    seat: { positionId: 'rep', tenureId: '1' },
  };
  const objective = { ...rep, kind: 'objective', authorityPartition, revision: 1 } as const;
  expect(await links.verify(origin, objective)).toBe(true);
  expect(await links.verify(origin, { ...objective, revision: 2 })).toBe(false);
  expect(await links.verify(origin, { ...objective, ownerId: 'manager' })).toBe(false);
  expect(await links.verify({ ...origin, seat: { positionId: 'rep', tenureId: '2' } }, objective)).toBe(false);
  const asked = await book.decisions.propose(
    { sessionId: 's-rep', main: true },
    { kind: 'change', key: rep, expectedRevision: 1, draft: { ...draft, target: 12 } },
    'Demand is up.',
  );
  expect(asked.asked).toEqual({ positionId: 'manager', tenure: 1 });
  expect(await inbox!.openFor(seats[0] as never)).toMatchObject([{ id: asked.decisionId, kind: 'decision' }]);
  await first.scope.dispose();

  // The computer was off when the time ran out.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * HOUR });
  const second = await start(true, positions);
  await vi.waitFor(() => expect(second.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)).toBeDefined());
  const later = second.scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT)!;
  await vi.waitFor(async () => expect(await later.decisions.waitingFor()).toHaveLength(1));
  const [item] = await later.decisions.waitingFor();
  expect(item).toMatchObject({ itemRevision: 2, state: 'waiting' });
  expect(item).not.toHaveProperty('asked');
  expect(await inbox!.openFor(seats[0] as never)).toEqual([]);
  // Silence moved it. It never approved it.
  expect(await later.read(rep)).toMatchObject({ target: 10, revision: 1 });
  await second.scope.dispose();
});
