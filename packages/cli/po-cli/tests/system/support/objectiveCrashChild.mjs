import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';

const [runtimePath, dbDir] = process.argv.slice(2);
if (!runtimePath || !dbDir) {
  throw new Error('Usage: objectiveCrashChild.mjs <runtimePath> <dbDir>');
}

const runtime = await import(pathToFileURL(runtimePath).href);
const {
  createBlockerDesk,
  createBlockerStore,
  createDecisionDuty,
  createObjectiveBook,
  createPositionService,
  networkMigrations,
  networkModels,
  intelligenceMigrations,
  intelligenceModels,
  feedbackMigrations,
  feedbackModels,
} = runtime;

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const clock = { now: MONDAY + 9 * HOUR };
const now = () => clock.now;

const seats = [
  { id: 'L1-0', workspaceId: 'head-office' },
  { id: 'L2-0', workspaceId: 'team-0', reportsTo: 'L1-0' },
  { id: 'L3-0', workspaceId: 'team-0', reportsTo: 'L2-0' },
  { id: 'L3-1', workspaceId: 'team-0', reportsTo: 'L2-0' },
];
const SESSION_PREFIX = 's-';
const FOLLOW_UPS = 'follow-ups';
const sessionWorkspace = new Map(seats.map(({ id, workspaceId }) => [SESSION_PREFIX + id, workspaceId]));
const main = (id) => ({ sessionId: SESSION_PREFIX + id, main: true });
const total = { ownerType: 'organization', ownerId: 'org', objectiveId: FOLLOW_UPS };
const at = (ownerId) => ({ ownerType: 'position', ownerId, objectiveId: FOLLOW_UPS });
const draft = (target, over = {}) => ({
  measure: 'Verified follow-ups',
  unit: FOLLOW_UPS,
  kind: 'count',
  startValue: 0,
  target,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'The call record',
  numberSource: 'own',
  parent: total,
  window: { period: 'weekly', timeZone: 'UTC' },
  ...over,
});
const questions = [
  {
    question: 'Which price list applies?',
    header: 'Price list',
    options: [
      { label: 'New', description: 'The January list' },
      { label: 'Old', description: 'The current list' },
    ],
  },
];

const db = await createTestPoDb(join(dbDir, 'host.sqlite'));
const chartDb = await testNamespace(db, networkMigrations[0], networkModels);
const bookDb = await testNamespace(db, intelligenceMigrations[0], intelligenceModels);
const feedbackDb = await testNamespace(db, feedbackMigrations[0], feedbackModels);

const errors = [];
const onError = (error) => {
  errors.push(String(error));
};

const chart = await createPositionService({
  connection: chartDb,
  session: (sessionId) => {
    const workspaceId = sessionWorkspace.get(sessionId);
    return workspaceId === undefined
      ? undefined
      : {
          state: 'live',
          trusted: true,
          workspaceId,
        };
  },
  workspaces: () =>
    [...new Set(seats.map(({ workspaceId }) => workspaceId))].map((id) => ({
      id,
      home: id === 'head-office',
      available: true,
    })),
  onError,
  now,
});
const book = createObjectiveBook({ connection: bookDb, positions: () => chart, now });
const duty = createDecisionDuty({ book, onError, now });
duty.follow(chart);
const desk = await createBlockerDesk({ store: createBlockerStore({ database: feedbackDb, now }), onError, now });
desk.follow(chart);

await chart.apply(0, [
  ...seats.map((seat) => ({ kind: 'save', position: { title: seat.id, role: 'member', ...seat } })),
  ...seats.map(({ id }) => ({ kind: 'assign', positionId: id, sessionId: SESSION_PREFIX + id })),
]);

await book.setup(
  {
    rules: [
      {
        scope: { scopeType: 'position', scopeId: 'L2-0' },
        expectedRevision: 0,
        rules: { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } },
      },
    ],
    objectives: [
      { kind: 'create', key: total, draft: draft(20, { numberSource: 'children', parent: undefined }) },
      { kind: 'create', key: at('L3-0'), draft: draft(10) },
      { kind: 'create', key: at('L3-1'), draft: draft(10) },
    ],
  },
  { reason: 'Seed crash regression objective.', approvedBy: 'owner' },
);

clock.now += DAY;

await book.claim(main('L3-0'), {
  readingId: 'L3-0:call-1',
  key: at('L3-0'),
  expectedRevision: 1,
  amount: 2,
  evidenceKey: 'call:L3-0-1',
});
await book.confirm(main('L2-0'), 'L3-0:call-1');

const smallDecision = await book.decisions.propose(
  main('L3-0'),
  { kind: 'change', key: at('L3-0'), expectedRevision: 1, draft: draft(12) },
  'Customer demand grew.',
);
const largeDecision = await book.decisions.propose(
  main('L3-1'),
  { kind: 'change', key: at('L3-1'), expectedRevision: 1, draft: draft(50) },
  'Major expansion requested.',
);

const blockerA = await desk.raise(SESSION_PREFIX + 'L3-0', 'price-list', {
  blocker: { action: 'Send the offer from L3-0', decision: 'Which price list applies?' },
  questions,
});
const blockerB = await desk.raise(SESSION_PREFIX + 'L3-1', 'discount-cap', {
  blocker: { action: 'Send the offer from L3-1', decision: 'Which price list applies?' },
  questions,
});

await book.reviews.finish(main('L3-0'), { day: '2026-12-22', noChange: 'Everything went as planned.' });

if (errors.length > 0) {
  throw new Error('Unexpected child errors before signal: ' + errors.join('; '));
}

const status = await book.status(total);
process.stdout.write(
  JSON.stringify({
    event: 'DURABLE_READY',
    pid: process.pid,
    totalValue: status.value,
    smallDecisionId: smallDecision.decisionId,
    largeDecisionId: largeDecision.decisionId,
    blockerIds: [blockerA.id, blockerB.id],
    clockNow: clock.now,
  }) + '\n',
);

// Hold open without graceful disposal until the parent terminates this child with SIGKILL.
await new Promise(() => undefined);
