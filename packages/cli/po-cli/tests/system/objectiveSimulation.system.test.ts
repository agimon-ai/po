import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));
/** Packages may not import each other's sources, so the simulation loads the real ones by path. */
async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

interface Actor {
  readonly sessionId: string;
  readonly main: boolean;
}
interface ObjectiveKey {
  readonly ownerType: 'organization' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}
interface Decision {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly digest: string;
  readonly asked?: { readonly positionId: string };
}
interface Book {
  setup(changes: unknown, approval: { reason: string; approvedBy: string }): Promise<unknown>;
  claim(by: Actor, claim: unknown): Promise<unknown>;
  confirm(by: Actor, readingId: string): Promise<unknown>;
  status(key: ObjectiveKey): Promise<{ readonly value?: number }>;
  read(key: ObjectiveKey): Promise<{ readonly target?: number } | undefined>;
  readonly decisions: {
    propose(by: Actor, change: unknown, reason: string): Promise<Decision>;
    decide(by: Actor | 'owner', answer: unknown): Promise<unknown>;
    waitingFor(positionId?: string): Promise<readonly unknown[]>;
    refresh(): Promise<unknown>;
  };
  readonly reviews: {
    finish(by: Actor, input: { day: string; noChange: string }): Promise<unknown>;
    days(positionId: string): Promise<readonly { readonly day: string; readonly outcome: string }[]>;
    closeDays(): Promise<unknown>;
  };
}
type PositionChange = Readonly<Record<string, unknown>>;
interface Chart {
  apply(revision: number, changes: readonly PositionChange[]): Promise<unknown>;
  trustChanged(sessionId: string, trusted: boolean): void;
  snapshot(): { readonly revision: number };
  close(): unknown;
}
interface Blocker {
  readonly id: string;
  readonly revision: number;
  readonly lastSend?: { readonly asked?: { readonly positionId: string } };
}
interface Desk {
  raise(sessionId: string, requestId: string, input: unknown): Promise<Blocker>;
  open(): Promise<readonly Blocker[]>;
  forOwner(): Promise<readonly unknown[]>;
  decide(by: Actor | 'owner', id: string, revision: number, decision: unknown): Promise<unknown>;
  follow(chart: Chart): () => void;
  dispose(): unknown;
}
type Factory<T> = (options: Record<string, unknown>) => T;
interface TestDatabase {
  close(): unknown;
}
interface WakeOwner {
  readonly sessionId: string;
  readonly workspaceId: string;
}
interface WakeStore {
  schedule(owner: WakeOwner, slot: string, at: number): Promise<unknown>;
  next(): Promise<number | undefined>;
}
interface WakeRoot {
  attach(
    sessionId: string,
    recover: () => Promise<void>,
    due: (row: { readonly slot: string }) => Promise<{ nextAt?: number; settled?: Promise<void> }>,
  ): () => void;
  schedule(owner: WakeOwner, slot: string, at: number): Promise<void>;
  start(): Promise<() => void>;
  load(): {
    readonly dueToHandled?: { readonly count: number; readonly longestMs: number };
    readonly waiting: number;
    readonly running: number;
    readonly longestRunningMs?: number;
    readonly mostRunning: number;
  };
}

const FEEDBACK = 'layers/agent/po-user-feedback/';
const NETWORK = 'packages/foundations/po-network/';
const INTELLIGENCE = 'packages/foundations/po-intelligence/';
const WAKE = 'packages/foundations/po-wake/';
const [
  { createBlockerDesk },
  { createBlockerStore },
  { database: feedbackDatabase },
  { createPositionService },
  { positionDatabase },
  { createObjectiveBook },
  { createDecisionDuty },
  { objectiveBookDatabase },
  { createWakeRootValue },
  { openWakeDeadlines },
] = await Promise.all([
  loadModule<{ createBlockerDesk: Factory<Promise<Desk>> }>(`${FEEDBACK}src/services/blockerDesk/index.ts`),
  loadModule<{ createBlockerStore: Factory<unknown> }>(`${FEEDBACK}src/services/blockerStore/index.ts`),
  loadModule<{ database: () => Promise<unknown> }>(`${FEEDBACK}tests/services/feedbackDatabase.ts`),
  loadModule<{ createPositionService: Factory<Promise<Chart>> }>(`${NETWORK}src/services/positionService/index.ts`),
  loadModule<{ positionDatabase: () => Promise<TestDatabase> }>(`${NETWORK}tests/positionDatabase.ts`),
  loadModule<{ createObjectiveBook: Factory<Book> }>(`${INTELLIGENCE}src/services/objectiveBook/index.ts`),
  loadModule<{ createDecisionDuty: Factory<{ dispose(): unknown; follow(chart: Chart): () => void }> }>(
    `${INTELLIGENCE}src/services/objectiveBook/decisionDuty.ts`,
  ),
  loadModule<{ objectiveBookDatabase: () => Promise<TestDatabase> }>(`${INTELLIGENCE}tests/objectiveBookDatabase.ts`),
  loadModule<{ createWakeRootValue: (...args: unknown[]) => WakeRoot }>(`${WAKE}src/services/wakeRoot/index.ts`),
  loadModule<{ openWakeDeadlines: (db: unknown) => Promise<WakeStore> }>(
    `${WAKE}tests/unit/services/openWakeDeadlines.ts`,
  ),
]);

const MONDAY = Date.UTC(2026, 11, 21);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const main = (id: string): Actor => ({ sessionId: 's-' + id, main: true });
const total: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'follow-ups' };
const at = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'follow-ups' });
const draft = (target: number, over: Readonly<Record<string, unknown>> = {}) => ({
  measure: 'Verified follow-ups',
  unit: 'follow-ups',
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
const answers = [{ questionIndex: 0, kind: 'option', answer: 'New' }];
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

interface Seat {
  readonly id: string;
  readonly workspaceId: string;
  readonly reportsTo?: string;
}
/** 1 + 4 + 12 + 24 + 59 = 100 positions in five layers. Each director's team lives in its own workspace. */
const layers: readonly (readonly Seat[])[] = [1, 4, 12, 24, 59].reduce<Seat[][]>((above, size, layer) => {
  const parents = above.at(-1);
  above.push(
    Array.from({ length: size }, (_, index) => {
      const parent = parents?.[index % parents.length];
      return {
        id: `L${layer + 1}-${index}`,
        workspaceId: layer === 0 ? 'head-office' : layer === 1 ? `team-${index}` : parent!.workspaceId,
        ...(parent ? { reportsTo: parent.id } : {}),
      };
    }),
  );
  return above;
}, []);
const seats = layers.flat();
const seatOf = (id: string) => seats.find((seat) => seat.id === id)!;
const reps = layers[4]!;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('keeps 100 positions in five layers right through a burst, cross-team denials, replacement, trust loss, vacancies, a graceful restart and a day without the owner', async () => {
  expect(seats).toHaveLength(100);
  expect(new Set(seats.map(({ workspaceId }) => workspaceId)).size).toBe(5);
  const clock = { now: MONDAY + 9 * HOUR };
  const now = () => clock.now;
  const onError = vi.fn();
  const chartDb = await positionDatabase();
  const bookDb = await objectiveBookDatabase();
  const feedbackDb = await feedbackDatabase();
  cleanup.push(
    () => chartDb.close(),
    () => bookDb.close(),
  );
  const sessionWorkspace = new Map(seats.map(({ id, workspaceId }) => ['s-' + id, workspaceId]));
  const untrusted = new Set<string>();
  /**
   * Everything the host rebuilds on a graceful in-process restart.
   * Only the databases and host session state outlive it; this cleanly disposes services and does not
   * simulate an abrupt process crash (SIGKILL).
   */
  const boot = async () => {
    const chart = await createPositionService({
      connection: chartDb,
      session: (sessionId: string) => {
        const workspaceId = sessionWorkspace.get(sessionId);
        return workspaceId === undefined
          ? undefined
          : {
              state: 'live',
              trusted: !untrusted.has(sessionId),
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
    const stopDuty = duty.follow(chart);
    const desk = await createBlockerDesk({ store: createBlockerStore({ database: feedbackDb, now }), onError, now });
    const stopDesk = desk.follow(chart);
    let open = true;
    const restart = async () => {
      if (!open) return;
      open = false;
      stopDesk();
      stopDuty();
      duty.dispose();
      await desk.dispose();
      await chart.close();
    };
    cleanup.push(restart);
    return { chart, book, desk, restart };
  };

  const first = await boot();
  await first.chart.apply(0, [
    ...seats.map((seat) => ({ kind: 'save', position: { title: seat.id, role: 'member', ...seat } })),
    ...seats.map(({ id }) => ({ kind: 'assign', positionId: id, sessionId: 's-' + id })),
  ]);
  // The top cannot report to someone below it.
  await expect(
    first.chart.apply(first.chart.snapshot().revision, [
      { kind: 'save', position: { ...seatOf('L1-0'), title: 'L1-0', role: 'member', reportsTo: 'L5-0' } },
    ]),
  ).rejects.toThrow();
  // One owner approval for the whole company: every lead may raise a target by a fifth.
  await first.book.setup(
    {
      rules: layers[3]!.map(({ id }) => ({
        scope: { scopeType: 'position', scopeId: id },
        expectedRevision: 0,
        rules: { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } },
      })),
      objectives: [
        { kind: 'create', key: total, draft: draft(118, { numberSource: 'children', parent: undefined }) },
        ...reps.map(({ id }) => ({ kind: 'create', key: at(id), draft: draft(10) })),
      ],
    },
    { reason: 'Two follow-ups each to start.', approvedBy: 'owner' },
  );
  expect((await first.book.status(total)).value).toBeUndefined();

  // Setup day is only partly covered by the daily review, so the first day judged is the next one.
  clock.now += DAY;

  // A burst: every rep reports at once, and every neighbour also claims the same call.
  const claim = (id: string, evidence: string, readingId = id + ':' + evidence) =>
    first.book.claim(main(id), {
      readingId,
      key: at(id),
      expectedRevision: 1,
      amount: 2,
      evidenceKey: 'call:' + evidence,
    });
  await Promise.all(reps.map(({ id }) => claim(id, id)));
  const doubled = await Promise.allSettled(
    reps.map(({ id }, index) => claim(id, reps[(index + 1) % reps.length]!.id, 'copy:' + id)),
  );
  expect(doubled.filter(({ status }) => status === 'fulfilled')).toEqual([]);
  expect((await first.book.status(total)).value).toBeUndefined();
  // A lead from a different team cannot confirm another team's reading.
  const crossTeamLead = layers[3]!.find((seat) => seat.workspaceId !== reps[0]!.workspaceId)!;
  expect(crossTeamLead.workspaceId).not.toBe(reps[0]!.workspaceId);
  await expect(first.book.confirm(main(crossTeamLead.id), reps[0]!.id + ':' + reps[0]!.id)).rejects.toThrow();
  await Promise.all(reps.map(({ id, reportsTo }) => first.book.confirm(main(reportsTo!), id + ':' + id)));
  expect(await first.book.status(total)).toMatchObject({ value: 118, met: true });

  // Four leads leave. Twenty reps are blocked at once, and each reaches the nearest filled position above.
  const vacant = new Set(layers[3]!.slice(0, 4).map(({ id }) => id));
  await first.chart.apply(
    first.chart.snapshot().revision,
    [...vacant].map((positionId) => ({ kind: 'assign', positionId, sessionId: null })),
  );
  const above = (id: string): string => {
    const next = seatOf(id).reportsTo!;
    return vacant.has(next) ? above(next) : next;
  };
  const blocked = reps.slice(0, 20);
  const raised = await Promise.all(
    blocked.map(({ id }) =>
      first.desk.raise('s-' + id, 'price-list', {
        blocker: { action: 'Send the offer from ' + id, decision: 'Which price list applies?' },
        questions,
      }),
    ),
  );
  expect(raised.map(({ lastSend }) => lastSend?.asked?.positionId)).toEqual(blocked.map(({ id }) => above(id)));
  // A lead from a different team cannot answer another team's blocker.
  const crossBlockerLead = layers[3]!.find((seat) => seat.workspaceId !== blocked[0]!.workspaceId)!;
  await expect(
    first.desk.decide(main(crossBlockerLead.id), raised[0]!.id, raised[0]!.revision, { state: 'answered', answers }),
  ).rejects.toThrow();

  // Ten small changes stay below the owner. Three large ones wait for the owner.
  const propose = (id: string, target: number) =>
    first.book.decisions.propose(
      main(id),
      { kind: 'change', key: at(id), expectedRevision: 1, draft: draft(target) },
      'More customers asked for a call.',
    );
  const answer = ({ decisionId, itemRevision, digest }: Decision) => ({
    decisionId,
    itemRevision,
    digest,
    answer: 'approve',
  });
  const staffed = reps.filter(({ reportsTo }) => !vacant.has(reportsTo!));
  for (const [index, { id, reportsTo }] of staffed.slice(0, 10).entries()) {
    const small = await propose(id, 12);
    expect(small.asked).toMatchObject({ positionId: reportsTo });
    await expect(first.book.decisions.decide(main(id), answer(small))).rejects.toThrow();
    if (index === 0) {
      const otherLead = layers[3]!.find((seat) => seat.workspaceId !== seatOf(id).workspaceId)!;
      await expect(first.book.decisions.decide(main(otherLead.id), answer(small))).rejects.toThrow();
    }
    await first.book.decisions.decide(main(reportsTo!), answer(small));
  }
  const large = staffed.slice(10, 13);
  for (const { id } of large) expect((await propose(id, 50)).asked).toBeUndefined();

  // Replace a staffed rep mid-period: accepted readings stay, former occupant is refused, replacement continues.
  const replacedRep = staffed[13]!;
  const nextSession = 's-' + replacedRep.id + '-2';
  sessionWorkspace.set(nextSession, replacedRep.workspaceId);
  await first.chart.apply(first.chart.snapshot().revision, [
    { kind: 'assign', positionId: replacedRep.id, sessionId: nextSession },
  ]);
  expect((await first.book.status(total)).value).toBe(118);
  await expect(
    first.book.claim(main(replacedRep.id), {
      readingId: 'late:' + replacedRep.id,
      key: at(replacedRep.id),
      expectedRevision: 1,
      amount: 1,
      evidenceKey: 'call:late:' + replacedRep.id,
    }),
  ).rejects.toThrow();
  await first.book.claim(
    { sessionId: nextSession, main: true },
    {
      readingId: 'next:' + replacedRep.id,
      key: at(replacedRep.id),
      expectedRevision: 1,
      amount: 1,
      evidenceKey: 'call:next:' + replacedRep.id,
    },
  );
  await first.book.confirm(main(replacedRep.reportsTo!), 'next:' + replacedRep.id);
  expect((await first.book.status(total)).value).toBe(119);

  // Revoke trust on a lead mid-flight: waiting decisions and blockers leave its authority immediately,
  // and restoring trust starts a new tenure without reviving the old approval authority.
  const blockedLeads = new Set(blocked.map(({ id }) => above(id)));
  const trustRep = staffed.find((rep, index) => index >= 14 && !blockedLeads.has(rep.reportsTo!))!;
  const trustLead = trustRep.reportsTo!;
  const trustDecision = await propose(trustRep.id, 12);
  expect(trustDecision.asked).toMatchObject({ positionId: trustLead });
  const trustBlocker = await first.desk.raise('s-' + trustRep.id, 'trust-loss', {
    blocker: { action: 'Send the quote from ' + trustRep.id, decision: 'Which price list applies?' },
    questions,
  });
  expect(trustBlocker.lastSend?.asked?.positionId).toBe(trustLead);
  untrusted.add('s-' + trustLead);
  first.chart.trustChanged('s-' + trustLead, false);
  await expect(first.book.decisions.decide(main(trustLead), answer(trustDecision))).rejects.toThrow();
  await expect(
    first.desk.decide(main(trustLead), trustBlocker.id, trustBlocker.revision, { state: 'answered', answers }),
  ).rejects.toThrow();
  let replacementDecision!: Decision;
  await vi.waitFor(async () => {
    await first.book.decisions.refresh();
    const waiting = (await first.book.decisions.waitingFor()) as readonly (Decision & {
      readonly change?: { readonly key?: ObjectiveKey };
    })[];
    expect(waiting.some((item) => item.decisionId === trustDecision.decisionId)).toBe(false);
    const next = waiting.find((item) => item.change?.key?.ownerId === trustRep.id);
    expect(next).toBeDefined();
    expect(next!.decisionId).not.toBe(trustDecision.decisionId);
    expect(next!.asked).toBeUndefined();
    replacementDecision = next!;
    const open = await first.desk.open();
    const moved = open.find((item) => item.id === trustBlocker.id);
    expect(moved?.lastSend?.asked?.positionId).toBe(seatOf(trustLead).reportsTo);
  });
  untrusted.delete('s-' + trustLead);
  first.chart.trustChanged('s-' + trustLead, true);
  // The cancelled tenure-1 decision is closed, and the new tenure cannot decide its replacement.
  expect(await first.book.decisions.decide(main(trustLead), answer(trustDecision))).toMatchObject({
    state: 'closed',
    decision: {
      decisionId: trustDecision.decisionId,
      state: 'cancelled',
      decidedBy: 'host',
      replacedBy: replacementDecision.decisionId,
    },
  });
  // After re-trusting, tenure 2 starts fresh: neither cancelled decision is revived, and the
  // replacement decision is superseded by a new tenure-2 item routed to trustLead.
  await first.book.decisions.refresh();
  const retrustResult = await first.book.decisions.decide(main(trustLead), answer(replacementDecision));
  expect(retrustResult).toMatchObject({
    state: 'closed',
    decision: {
      decisionId: replacementDecision.decisionId,
      state: 'cancelled',
      decidedBy: 'host',
    },
  });
  let tenure2Decision!: Decision;
  await vi.waitFor(async () => {
    const leadWaiting = (await first.book.decisions.waitingFor(trustLead)) as readonly (Decision & {
      readonly asked?: { readonly positionId: string; readonly tenure: number };
      readonly change?: { readonly key?: ObjectiveKey };
    })[];
    const current = leadWaiting.find((item) => item.change?.key?.ownerId === trustRep.id);
    expect(current).toBeDefined();
    expect(current!.decisionId).not.toBe(trustDecision.decisionId);
    expect(current!.decisionId).not.toBe(replacementDecision.decisionId);
    expect(current!.asked).toEqual({ positionId: trustLead, tenure: 2 });
    tenure2Decision = current!;
  });
  // Silence leaves the new tenure-2 decision waiting without changing trustRep's target.
  expect(tenure2Decision.decisionId).not.toBe(trustDecision.decisionId);
  await expect(
    first.desk.decide(main(trustLead), trustBlocker.id, trustBlocker.revision, { state: 'answered', answers }),
  ).rejects.toThrow();

  // Every second position finishes its day. Then the host restarts gracefully and the owner is away for a day.
  const reviewed = new Set(seats.filter(({ id }, index) => index % 2 === 0 && !vacant.has(id)).map(({ id }) => id));
  for (const id of reviewed) {
    const actor = id === replacedRep.id ? { sessionId: nextSession, main: true } : main(id);
    await first.book.reviews.finish(actor, { day: '2026-12-22', noChange: 'Everything went as planned.' });
  }
  await first.restart();
  clock.now += DAY;
  const second = await boot();
  await second.book.decisions.refresh();
  await second.book.reviews.closeDays();

  // No blocker is lost or doubled: every open blocker moved up exactly one filled position
  // after a day without the owner (including the trust-loss blocker, now above trustLead's manager).
  const byId = new Map(blocked.map(({ id }, index) => [raised[index]!.id, id]));
  const expectedBlockers = new Map([...byId].map(([id, rep]) => [id, above(above(rep))]));
  expectedBlockers.set(trustBlocker.id, above(seatOf(trustLead).reportsTo!));
  await vi.waitFor(async () => {
    const open = await second.desk.open();
    expect(open).toHaveLength(blocked.length + 1);
    expect(new Map(open.map(({ id, lastSend }) => [id, lastSend?.asked?.positionId]))).toEqual(expectedBlockers);
  });
  const reply = { state: 'answered', answers };
  for (const { id, revision, lastSend } of await second.desk.open()) {
    const denied = id === trustBlocker.id ? trustLead : above(byId.get(id)!);
    await expect(second.desk.decide(main(denied), id, revision, reply)).rejects.toThrow();
    await second.desk.decide(main(lastSend!.asked!.positionId), id, revision, reply);
  }
  expect(await second.desk.open()).toEqual([]);
  expect(await second.desk.forOwner()).toEqual([]);

  // Silence approved nothing: the trust-loss proposal moved up to the owner after 24 hours,
  // none of the superseded decision IDs were revived, the replacement reading survived,
  // and every position's day is recorded.
  const ownerWaiting = (await second.book.decisions.waitingFor()) as readonly (Decision & {
    readonly change?: { readonly key?: ObjectiveKey };
  })[];
  expect(ownerWaiting).toHaveLength(4);
  const escalated = ownerWaiting.find((item) => item.change?.key?.ownerId === trustRep.id);
  expect(escalated).toBeDefined();
  expect(escalated!.asked).toBeUndefined();
  expect([trustDecision.decisionId, replacementDecision.decisionId]).not.toContain(escalated!.decisionId);
  expect(await second.book.decisions.waitingFor(trustLead)).toEqual([]);
  for (const { id } of [...large, trustRep]) expect((await second.book.read(at(id)))?.target).toBe(10);
  expect((await second.book.status(total)).value).toBe(119);
  for (const { id } of seats) {
    const judged = (await second.book.reviews.days(id)).filter(({ day }) => day === '2026-12-22');
    expect(
      judged.map(({ outcome }) => outcome),
      id,
    ).toEqual([reviewed.has(id) ? 'reviewed' : 'missed']);
  }
  expect(onError).not.toHaveBeenCalled();
}, 120_000);

/** Assumed for the simulation: a check takes one minute to hand over, and a turn runs for ten. */
const HANDOVER = MINUTE;
const TURN = 10 * MINUTE;

it('hands 100 wakes over within an hour while urgent work keeps arriving and turns hang', async () => {
  const db = await createTestPoDb();
  cleanup.push(() => db.close());
  const clock = { now: MONDAY };
  let onAlarm!: () => Promise<void>;
  const store = await openWakeDeadlines(db);
  const owners: WakeOwner[] = seats.map(({ id, workspaceId }) => ({ sessionId: 's-' + id, workspaceId }));
  const onError = vi.fn();
  for (const owner of owners) await store.schedule(owner, 'reminder', MONDAY);
  const root = createWakeRootValue(
    () => owners.map((owner) => ({ ...owner, cwd: '/repo', bot: {} })),
    onError,
    {
      store,
      sessions: {
        readExecutionState: async () => ({
          isIdle: true,
          hasPendingMessages: false,
          awaitingInput: false,
          pendingApprovalCount: 0,
        }),
      },
      invocation: { runExit: Effect.runPromiseExit },
      alarm: {
        arm: async () => undefined,
        onAlarm: (handler: () => Promise<void>) => {
          onAlarm = handler;
          return () => undefined;
        },
      },
    },
    () => clock.now,
  );
  /** Timers in simulated time. */
  const timers: { readonly at: number; readonly run: () => void }[] = [];
  const sleep = (ms: number) => new Promise<void>((run) => timers.push({ at: clock.now + ms, run }));
  const handedOver = new Map<string, number>();
  let urgentDelivered = 0;
  let urgentAfter60 = 0;
  let handing = 0;
  let mostHanding = 0;
  const hung = new Set(owners.slice(0, 5).map(({ sessionId }) => sessionId));
  for (const { sessionId } of owners)
    root.attach(
      sessionId,
      async () => undefined,
      async (row) => {
        handing += 1;
        mostHanding = Math.max(mostHanding, handing);
        await sleep(HANDOVER);
        handing -= 1;
        handedOver.set(sessionId + ':' + row.slot, clock.now);
        if (row.slot === 'routine') {
          urgentDelivered += 1;
          if (clock.now >= MONDAY + HOUR) urgentAfter60 += 1;
        }
        const settled = hung.has(sessionId) ? new Promise<void>(() => undefined) : sleep(TURN);
        return { settled, ...(row.slot === 'reminder' ? { nextAt: clock.now + DAY } : {}) };
      },
    );
  cleanup.push(await root.start());

  // Every four minutes for two full hours (past the 60-minute mark), one of ten busy assistants gets urgent work.
  let urgent = 0;
  for (let minute = 0; minute <= 150; minute += 1) {
    clock.now = MONDAY + minute * MINUTE;
    for (const timer of timers.splice(0)) {
      if (timer.at <= clock.now) timer.run();
      else timers.push(timer);
    }
    if (minute % 4 === 0 && minute < 120) {
      await root.schedule(owners[90 + (urgent % 10)]!, 'routine', clock.now);
      urgent += 1;
    }
    await onAlarm();
    // Real storage finishes before simulated time moves on.
    await vi.waitFor(
      () => {
        if (handing !== Math.min(3, root.load().waiting)) throw new Error('The queue is still moving.');
      },
      { timeout: 5_000, interval: 1 },
    );
  }

  const load = root.load();
  expect(owners.filter(({ sessionId }) => !handedOver.has(sessionId + ':reminder'))).toEqual([]);
  expect(urgent).toBe(30);
  expect(urgentDelivered).toBe(30);
  expect(urgentAfter60).toBeGreaterThanOrEqual(15);
  expect(mostHanding).toBe(3);
  expect(load.waiting).toBe(0);
  expect(load.dueToHandled?.count).toBeGreaterThanOrEqual(100 + 30);
  expect(load.dueToHandled?.longestMs).toBeLessThanOrEqual(HOUR);
  // Hung turns are reported apart and hold no place in the queue.
  expect(load.running).toBe(5);
  expect(load.longestRunningMs).toBeGreaterThan(2 * HOUR);
  expect(onError).not.toHaveBeenCalled();
}, 120_000);
