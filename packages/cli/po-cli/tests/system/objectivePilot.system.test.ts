import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));
/** Packages may not import each other's sources, so the pilot loads the real ones by path. */
async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

interface ObjectiveKey {
  readonly ownerType: 'organization' | 'workspace' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}
type ObjectiveDraft = Readonly<Record<string, unknown>>;
interface Actor {
  readonly sessionId: string;
  readonly main: boolean;
}
interface ObjectiveDecision {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly digest: string;
  readonly asked?: unknown;
}
interface Book {
  setup(changes: unknown, approval: { reason: string; approvedBy: string }): Promise<unknown>;
  claim(by: Actor, claim: unknown): Promise<unknown>;
  confirm(by: Actor, readingId: string): Promise<unknown>;
  status(key: ObjectiveKey): Promise<{ readonly value?: number }>;
  read(key: ObjectiveKey): Promise<{ readonly target?: number } | undefined>;
  readonly decisions: {
    propose(by: Actor, change: unknown, reason: string): Promise<ObjectiveDecision>;
    decide(by: Actor | 'owner', answer: unknown): Promise<unknown>;
    waitingFor(): Promise<readonly unknown[]>;
    refresh(): Promise<unknown>;
  };
  readonly views: { publish(by: Actor, page: unknown): Promise<unknown> };
  readonly corrections: {
    open(positionId: string): Promise<readonly unknown[]>;
    answer(by: Actor, answer: unknown): Promise<unknown>;
  };
}
type ObjectivesApi = (
  book: () => Book,
  positions: () => readonly unknown[],
  sessionName: (sessionId: string) => string | undefined,
) => { fetch(request: Request): Promise<Response> };
type PositionChange = Readonly<Record<string, unknown>>;
interface Chart {
  apply(revision: number, changes: readonly PositionChange[]): Promise<unknown>;
  snapshot(): { readonly revision: number };
  list(): readonly unknown[];
  close(): unknown;
}
interface Blocker {
  readonly id: string;
  readonly revision: number;
  readonly lastSend?: unknown;
}
interface Desk {
  raise(sessionId: string, requestId: string, input: unknown): Promise<Blocker>;
  open(): Promise<readonly Blocker[]>;
  forOwner(): Promise<readonly unknown[]>;
  decide(by: Actor | 'owner', id: string, revision: number, decision: unknown): Promise<unknown>;
  follow(chart: Chart): () => void;
  dispose(): unknown;
}
interface TeamMember {
  readonly positionId: string;
}
type Factory<T> = (options: Record<string, unknown>) => T;
interface TestDatabase {
  close(): unknown;
}

const FEEDBACK = 'layers/agent/po-user-feedback/';
const NETWORK = 'packages/foundations/po-network/';
const INTELLIGENCE = 'packages/foundations/po-intelligence/';
const [
  { createBlockerDesk },
  { createBlockerStore },
  { createPositionBlockers },
  { createLegacyBlockerSource },
  { database: feedbackDatabase },
  { createPositionService },
  { positionDatabase },
  { createObjectiveBook },
  { createDecisionDuty },
  { createSessionObjectiveBook },
  { objectiveBookDatabase },
  { createObjectivesApi },
] = await Promise.all([
  loadModule<{ createBlockerDesk: Factory<Promise<Desk>> }>(`${FEEDBACK}src/services/blockerDesk/index.ts`),
  loadModule<{ createBlockerStore: Factory<unknown> }>(`${FEEDBACK}src/services/blockerStore/index.ts`),
  loadModule<{ createPositionBlockers: Factory<unknown> }>(
    'packages/foundations/po-blocker/src/services/positionBlockers/index.ts',
  ),
  loadModule<{ createLegacyBlockerSource: (desk: Desk) => unknown }>(
    `${FEEDBACK}src/services/positionBlockers/index.ts`,
  ),
  loadModule<{ database: () => Promise<unknown> }>(`${FEEDBACK}tests/services/feedbackDatabase.ts`),
  loadModule<{ createPositionService: Factory<Promise<Chart>> }>(`${NETWORK}src/services/positionService/index.ts`),
  loadModule<{ positionDatabase: () => Promise<TestDatabase> }>(`${NETWORK}tests/positionDatabase.ts`),
  loadModule<{ createObjectiveBook: Factory<Book> }>(`${INTELLIGENCE}src/services/objectiveBook/index.ts`),
  loadModule<{ createDecisionDuty: Factory<{ dispose(): unknown; follow(chart: Chart): () => void }> }>(
    `${INTELLIGENCE}src/services/objectiveBook/decisionDuty.ts`,
  ),
  loadModule<{ createSessionObjectiveBook: Factory<{ team(): Promise<{ readonly team: readonly TeamMember[] }> }> }>(
    `${INTELLIGENCE}src/services/objectiveBook/session.ts`,
  ),
  loadModule<{ objectiveBookDatabase: () => Promise<TestDatabase> }>(`${INTELLIGENCE}tests/objectiveBookDatabase.ts`),
  loadModule<{ createObjectivesApi: ObjectivesApi }>(`${INTELLIGENCE}src/services/objectivesApi/index.ts`),
]);

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const total: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'follow-ups' };
const at = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'follow-ups' });
const draft = (target: number, over: Partial<ObjectiveDraft> = {}): ObjectiveDraft => ({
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
const main = (sessionId: string) => ({ sessionId, main: true });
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
const answers = [{ questionIndex: 0, kind: 'option', answer: 'New' }];

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** The real chart, book and blocker desk. Only the clock and the list of sessions are the test's own. */
async function company(extraLayer: boolean) {
  const clock = { now: MONDAY + 9 * HOUR };
  const now = () => clock.now;
  const chartDb = await positionDatabase();
  const bookDb = await objectiveBookDatabase();
  cleanup.push(
    () => chartDb.close(),
    () => bookDb.close(),
  );
  const onError = vi.fn();
  const chart = await createPositionService({
    connection: chartDb,
    session: () => ({ state: 'live', trusted: true, workspaceId: 'sales' }),
    workspaces: () => [{ id: 'sales', home: true, available: true }],
    onError,
    now,
  });
  cleanup.push(() => chart.close());
  const save = (id: string, reportsTo?: string): PositionChange => ({
    kind: 'save',
    position: { id, title: id, workspaceId: 'sales', role: 'member', ...(reportsTo ? { reportsTo } : {}) },
  });
  const assign = (positionId: string, sessionId: string): PositionChange => ({ kind: 'assign', positionId, sessionId });
  await chart.apply(0, [
    save('director'),
    ...(extraLayer ? [save('region', 'director')] : []),
    save('manager', extraLayer ? 'region' : 'director'),
    save('north', 'manager'),
    save('south', 'manager'),
    assign('director', 'dana'),
    ...(extraLayer ? [assign('region', 'rita')] : []),
    assign('manager', 'max'),
    assign('north', 'mira'),
    assign('south', 'noor'),
  ]);
  const book = createObjectiveBook({ connection: bookDb, positions: () => chart, now });
  const decisions = createDecisionDuty({ book, onError, now });
  cleanup.push(() => decisions.dispose(), decisions.follow(chart));

  const feedbackDb = await feedbackDatabase();
  const openDesk = async () => {
    const desk = await createBlockerDesk({ store: createBlockerStore({ database: feedbackDb, now }), onError, now });
    const stop = desk.follow(chart);
    const close = async () => {
      stop();
      await desk.dispose();
    };
    cleanup.push(close);
    return { desk, close };
  };
  const answer = ({ decisionId, itemRevision, digest }: ObjectiveDecision) =>
    ({ decisionId, itemRevision, digest, answer: 'approve' }) as const;
  /** A claim that the manager checked. */
  const record = async (sessionId: string, seat: string, id: string, amount: number, revision = 1) => {
    await book.claim(main(sessionId), {
      readingId: id,
      key: at(seat),
      expectedRevision: revision,
      amount,
      evidenceKey: 'call:' + id,
    });
    await book.confirm(main('max'), id);
  };
  const value = async (key: ObjectiveKey) => (await book.status(key)).value;
  const raise = async (id: string, revision: number, draftOf: ObjectiveDraft, reason: string) =>
    book.decisions.propose(
      main(id === 'north' ? 'nils' : 'noor'),
      { kind: 'change', key: at(id), expectedRevision: revision, draft: draftOf },
      reason,
    );
  return { clock, chart, assign, book, openDesk, answer, record, value, raise, onError };
}

async function runWeek(
  c: Awaited<ReturnType<typeof company>>,
  extraLayer: boolean,
  settleLarge: (large: ObjectiveDecision) => Promise<void>,
  afterDecisions?: () => Promise<void>,
) {
  let ownerDecisions = 0;

  // One approval sets up the whole team.
  await c.book.setup(
    {
      rules: [
        {
          scope: { scopeType: 'position', scopeId: 'manager' },
          expectedRevision: 0,
          rules: { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } },
        },
      ],
      objectives: [
        { kind: 'create', key: total, draft: draft(10, { numberSource: 'children', parent: undefined }) },
        { kind: 'create', key: at('north'), draft: draft(6) },
        { kind: 'create', key: at('south'), draft: draft(4) },
      ],
    },
    { reason: 'Ten follow-ups a week.', approvedBy: 'owner' },
  );
  ownerDecisions += 1;
  expect(await c.value(total)).toBeUndefined();

  // The same call counts once in the whole tree.
  await c.record('mira', 'north', 'acme', 2);
  await expect(
    c.book.claim(main('noor'), {
      readingId: 'acme-again',
      key: at('south'),
      expectedRevision: 1,
      amount: 2,
      evidenceKey: 'call:acme',
    }),
  ).rejects.toMatchObject({ fault: 'evidence-used' });
  expect(await c.value(total)).toBe(2);

  // One assistant is blocked. The other continues.
  const { desk: first, close } = await c.openDesk();
  const blocker = await first.raise('mira', 'price-list', {
    blocker: { action: 'Send the offer', decision: 'Which price list applies?' },
    questions,
    objective: { ...at('north'), revision: 1 },
  });
  expect(blocker.lastSend).toMatchObject({ asked: { positionId: 'manager' } });
  await c.record('noor', 'south', 'birch', 1);
  expect(await c.value(total)).toBe(3);
  const teamOf = async (sessionId: string, desk: Desk) =>
    createSessionObjectiveBook({
      sessionId,
      book: () => c.book,
      positions: () => c.chart,
      blockers: () => {
        const source = createLegacyBlockerSource(desk);
        return createPositionBlockers({ legacy: () => source, operational: { open: async () => [] } });
      },
    }).team();
  const north = async (sessionId: string, desk = first) =>
    (await teamOf(sessionId, desk)).team.find(({ positionId }) => positionId === 'north');
  expect(await north('max')).toMatchObject({ health: 'blocked', blockers: [{ action: 'Send the offer' }] });
  expect(await north('dana')).toMatchObject({ health: 'blocked', openBlockers: 1, blockers: [] });

  // A day of silence and a restart: still one blocker, one position higher, and the manager is too late.
  await close();
  c.clock.now += DAY;
  const { desk } = await c.openDesk();
  const next = extraLayer ? 'region' : 'director';
  await vi.waitFor(async () => expect((await desk.open())[0]?.lastSend).toMatchObject({ asked: { positionId: next } }));
  expect(await desk.open()).toHaveLength(1);
  const reply = { state: 'answered', answers } as const;
  await expect(desk.decide(main('max'), blocker.id, blocker.revision, reply)).rejects.toThrow();
  await desk.decide(main(extraLayer ? 'rita' : 'dana'), blocker.id, blocker.revision, reply);
  expect(await desk.open()).toEqual([]);

  // A replacement continues from the same number, and the old assistant can no longer add to it.
  const { revision } = c.chart.snapshot();
  await c.chart.apply(revision, [c.assign('north', 'nils')]);
  expect(await c.value(at('north'))).toBe(2);
  await expect(c.record('mira', 'north', 'late', 1)).rejects.toMatchObject({ fault: 'not-allowed' });
  await c.record('nils', 'north', 'cedar', 4);

  // The manager may raise a target by a fifth. A larger change waits for the owner, and for nobody else.
  const small = await c.raise('north', 1, draft(7), 'One more customer asked for a call.');
  expect(small.asked).toMatchObject({ positionId: 'manager' });
  expect(await c.book.decisions.decide(main('nils'), c.answer(small)).catch(() => 'refused')).toBe('refused');
  expect(await c.book.decisions.decide(main('max'), c.answer(small))).toMatchObject({ state: 'applied' });
  const large = await c.raise('south', 1, draft(6), 'Two customers moved to the south.');
  expect(large.asked).toBeUndefined();
  expect(await c.book.decisions.waitingFor()).toHaveLength(1);
  c.clock.now += DAY;
  await c.book.decisions.refresh();
  expect((await c.book.read(at('south')))?.target).toBe(4);
  await settleLarge(large);
  ownerDecisions += 1;
  expect((await c.book.read(at('south')))?.target).toBe(6);

  if (afterDecisions) await afterDecisions();

  await c.record('noor', 'south', 'dogwood', 3, 2);
  expect(await c.value(at('north'))).toBe(6);
  expect(await c.value(at('south'))).toBe(4);
  expect(await c.book.status(total)).toMatchObject({ value: 10, met: true, unproven: 0 });
  // The setup and the one change beyond the manager's rule. Everything else was settled below the owner.
  expect(ownerDecisions).toBe(2);
  expect(await c.book.decisions.waitingFor()).toEqual([]);
  expect(await desk.forOwner()).toEqual([]);
  expect(c.onError).not.toHaveBeenCalled();
}

/** The owner's paired phone, talking to the real objectives routes. `verified` is a fresh device check. */
function phone(c: Awaited<ReturnType<typeof company>>) {
  const names: Readonly<Record<string, string>> = { max: 'Max', noor: 'Noor' };
  const api = createObjectivesApi(
    () => c.book,
    () => c.chart.list(),
    (sessionId) => names[sessionId],
  );
  const effort = { approvals: 0, corrections: 0, deviceChecks: 0, refused: 0, statusChecks: 0 };
  const call = async (path: string, sent?: { body: unknown; verified: boolean; digest?: string }) => {
    const reply = await api.fetch(
      new Request('http://po' + path, {
        headers: {
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': sent?.verified ? 'verified' : 'unavailable',
          ...(sent?.digest ? { 'if-match': '"' + sent.digest + '"' } : {}),
        },
        ...(sent ? { method: 'POST', body: JSON.stringify(sent.body) } : {}),
      }),
    );
    if (sent?.verified) effort.deviceChecks += 1;
    if (sent && !reply.ok) effort.refused += 1;
    if (!sent && /^\/decisions\/[^/]+$/.test(path)) effort.statusChecks += 1;
    return { status: reply.status, body: (await reply.json()) as Record<string, unknown> };
  };
  return { call, effort };
}

describe.each([
  ['three layers', false],
  ['four layers', true],
])('a week of ten follow-ups with %s', (_, extraLayer) => {
  it('is set up once, survives a blocker and a replacement, and reaches ten without double counting', async () => {
    const c = await company(extraLayer);
    await runWeek(c, extraLayer, async (large) => {
      expect(await c.book.decisions.decide('owner', c.answer(large))).toMatchObject({ state: 'applied' });
    });
  });

  it('runs the same week from a paired phone, with a lost reply check and a correction the assistant answers', async () => {
    const c = await company(extraLayer);
    const { call, effort } = phone(c);
    await runWeek(
      c,
      extraLayer,
      async (large) => {
        // The change waits on the phone, by name. Reading needs no device check, deciding does.
        const listed = await call('/decisions');
        expect(listed.body).toMatchObject({ decisions: [{ decisionId: large.decisionId }] });
        expect(JSON.stringify(listed.body['positions'])).toContain('Noor');
        const path = '/decisions/' + large.decisionId;
        const answer = { body: { itemRevision: large.itemRevision, answer: 'approve' }, digest: large.digest };
        expect((await call(path, { ...answer, verified: false })).status).toBe(403);
        expect((await c.book.read(at('south')))?.target).toBe(4);
        expect((await call(path, { ...answer, verified: true })).status).toBe(200);
        effort.approvals += 1;
        // A phone that lost the reply asks what was saved instead of sending it again.
        expect((await call(path)).body).toMatchObject({ decision: { state: 'applied' } });
      },
      async () => {
        // The manager shows a page. The owner corrects that version, and it stays open until the manager answers.
        const show = (html: string) =>
          c.book.views.publish(main('max'), { viewId: 'week', title: 'This week', html, objectives: [at('north')] });
        await show('<p>North only</p>');
        const page = '/views/manager/week';
        expect((await call(page)).body).toMatchObject({ title: 'This week', version: 1, corrections: [] });
        const correction = { correctionId: 'correction-from-phone', version: 1, text: 'Show the south too.' };
        expect((await call(page + '/corrections', { body: correction, verified: false })).status).toBe(403);
        expect((await call(page + '/corrections', { body: correction, verified: true })).status).toBe(200);
        effort.corrections += 1;
        expect(await c.book.corrections.open('manager')).toMatchObject([{ text: correction.text }]);
        await show('<p>North and south</p>');
        await c.book.corrections.answer(main('max'), {
          correctionId: 'correction-from-phone',
          text: 'South is on the page now.',
        });
        expect((await call(page)).body).toMatchObject({
          version: 2,
          corrections: [{ text: correction.text, answer: { text: 'South is on the page now.' } }],
        });
        expect(await c.book.corrections.open('manager')).toEqual([]);
      },
    );
    // Setup approval plus the one decision settled on the phone.
    effort.approvals += 1;
    expect((await call('/decisions')).body).toMatchObject({ decisions: [] });
    // What the week cost the owner. The two refusals are the calls above without a device check.
    expect(effort).toEqual({ approvals: 2, corrections: 1, deviceChecks: 2, refused: 2, statusChecks: 1 });
  });
});
