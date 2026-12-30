import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { afterEach, expect, it } from 'vitest';

import { createObjectiveAdminNamespace } from '../../../src/services/objectiveAdmin';
import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const total = { ownerType: 'organization', ownerId: 'org', objectiveId: 'calls' } as const;
const rep = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' } as const;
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
const setupInput = {
  reason: 'Ten a week.',
  rules: [
    {
      scope: { scopeType: 'position', scopeId: 'manager' },
      expectedRevision: 0,
      rules: { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } },
    },
  ],
  // The child comes first on purpose: one setup is saved as a whole.
  objectives: [
    { kind: 'create', key: rep, draft: { ...draft, target: 6, parent: total } },
    { kind: 'create', key: total, draft: { ...draft, numberSource: 'children' } },
  ],
};

const run = {
  sessionId: 's',
  caller: 'main',
  signal: new AbortController().signal,
  onDispose: () => undefined,
} as never;

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.close();
});

async function setup() {
  const connection = await objectiveBookDatabase();
  open.push(connection);
  const seat = (id: string, reportsTo?: string) => ({
    id,
    title: 'Title ' + id,
    workspaceId: 'w',
    role: 'member' as const,
    holderSessionId: 's-' + id,
    tenure: 1,
    tenureOpen: true,
    revision: 1,
    ...(reportsTo === undefined ? {} : { reportsTo }),
  });
  const seats: PoPosition[] = [seat('manager'), seat('rep', 'manager')];
  const routes: Record<string, string> = {};
  const positions = {
    list: () => seats,
    verifyCaller: ({ sessionId }: { sessionId: string }) => ({
      ok: true,
      position: seats.find(({ holderSessionId }) => holderSessionId === sessionId),
    }),
    route: (id: string) => ({
      endedBy: routes[id] ?? 'top',
      skipped: [],
      steps: id === 'rep' ? [{ positionId: 'manager', tenure: 1, workspaceId: 'w', sessionId: 's-manager' }] : [],
    }),
  } as unknown as PoPositionsService;
  const book = createObjectiveBook({ connection, positions: () => positions });
  const namespace = createObjectiveAdminNamespace({ sessionId: 's', book: () => book, positions: () => positions });
  const bind = (extra: object = {}) =>
    namespace.bind({
      sessionId: 's',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...extra,
    } as never) as Record<
      | 'read'
      | 'team'
      | 'setup'
      | 'unconfirmed'
      | 'confirm'
      | 'waiting'
      | 'answer'
      | 'reviews'
      | 'outcomes'
      | 'improvements'
      | 'exportBook'
      | 'closeImprovement',
      (input?: unknown) => Promise<never>
    >;
  const card = async (member: 'setup' | 'answer' | 'confirm' | 'exportBook' | 'closeImprovement', input: unknown) => {
    const policy = namespace.approval![member]!;
    const [resolved] = (await policy.resolve!([input])) as unknown[];
    return policy.describe(resolved as never, {} as never);
  };
  return { book, namespace, bind, card, seats, routes };
}

it('meets the code-mode contract and asks only the host owner, only in Help mode', async () => {
  const { namespace } = await setup();
  assertCodemodeContract({ namespace, run });
  expect(namespace.when).toBeDefined();
  for (const member of ['setup', 'answer', 'confirm', 'exportBook', 'closeImprovement'])
    expect(namespace.approval![member]).toMatchObject({ requirement: 'human', ownerOnly: true });
  for (const member of ['setup', 'answer']) expect(namespace.approval![member]).toMatchObject({ verifyDevice: true });
});

it('shows the whole setup on one card, saves nothing before approval, and then saves all of it', async () => {
  const { book, bind, card } = await setup();
  const shown = await card('setup', setupInput);
  expect(shown.content).toContain('Rules for Title manager [manager]');
  expect(shown.content).toContain('may change a target: not set here -> up to 20% up, 0% down');
  expect(shown.content).toContain('supports: calls of Whole organization');
  expect(await book.list()).toEqual([]);
  expect((await book.rules({ scopeType: 'position', scopeId: 'manager' })).revision).toBe(0);

  await expect(bind().setup(setupInput)).rejects.toThrow('Only the host owner');
  await expect(bind({ caller: 'child', approvedCall: true }).setup(setupInput)).rejects.toThrow('main agent');
  expect(await bind({ approvedCall: true }).setup(setupInput)).toEqual({ saved: true });
  expect(await bind().read()).toMatchObject({ rules: { revision: 0 }, objectives: [{}, {}] });
  expect(await bind().read({ scopeType: 'position', scopeId: 'manager' })).toMatchObject({
    rules: { revision: 1, rules: { mayAssign: true } },
    objectives: [],
  });
});

it('neither asks about nor saves a setup on a host without an org chart, such as Po Cloud', async () => {
  const { book } = await setup();
  const namespace = createObjectiveAdminNamespace({ sessionId: 's', book: () => book, positions: () => undefined });
  await expect(async () => namespace.approval!.setup!.describe(setupInput as never, {} as never)).rejects.toThrow(
    'positions are unavailable',
  );
  const bound = namespace.bind({
    sessionId: 's',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => undefined,
    approvedCall: true,
  } as never) as {
    setup(input: unknown): Promise<unknown>;
  };
  await expect(bound.setup(setupInput)).rejects.toThrow('positions are unavailable');
  expect(await book.list()).toEqual([]);
});

it('reports explicit actionable storage unavailability for setup and status even when feedback services are absent', async () => {
  const namespace = createObjectiveAdminNamespace({
    sessionId: 's',
    book: () => undefined,
    positions: () => undefined,
    missing: () => ['blockers', 'reviewer'],
  });
  await expect(async () => namespace.approval!.setup!.describe(setupInput as never, {} as never)).rejects.toThrow(
    'Objective book storage is unavailable on this host. Ensure objective_book storage is ready and retry. Nothing was saved.',
  );
  const bound = namespace.bind({
    sessionId: 's',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => undefined,
    approvedCall: true,
  } as never) as {
    setup(input: unknown): Promise<unknown>;
    team(workspaceId: string): Promise<unknown>;
    read(): Promise<unknown>;
  };
  await expect(bound.setup(setupInput)).rejects.toThrow(
    'Objective book storage is unavailable on this host. Ensure objective_book storage is ready and retry. Nothing was saved.',
  );
  await expect(bound.team('w')).rejects.toThrow(
    'Objective book storage is unavailable on this host. Ensure objective_book storage is ready and retry.',
  );
  await expect(bound.team('w')).rejects.not.toThrow('Nothing was saved.');
  await expect(bound.read()).rejects.toThrow(
    'Objective book storage is unavailable on this host. Ensure objective_book storage is ready and retry.',
  );
});

it('leaves rules and trust untouched on refused setup, and keeps setup resumable and not ready when trust fails', async () => {
  const { book, bind, seats } = await setup();
  seats[1] = { ...seats[1]!, tenureOpen: false };
  const managerScope = { scopeType: 'position', scopeId: 'manager' } as const;
  await expect(bind().setup(setupInput)).rejects.toThrow('Only the host owner');
  expect(await book.rules(managerScope)).toEqual({ scope: managerScope, revision: 0, rules: {} });
  expect(await book.list()).toEqual([]);
  expect(seats[1]!.tenureOpen).toBe(false);
  expect(await bind().team('w')).toMatchObject({
    ready: false,
    positions: [
      { positionId: 'manager', holder: 'trusted', next: 'add-objective' },
      { positionId: 'rep', holder: 'not-trusted', next: 'add-objective' },
    ],
  });

  const own = { ...rep, ownerId: 'manager' };
  await bind({ approvedCall: true }).setup({
    ...setupInput,
    objectives: [...setupInput.objectives, { kind: 'create', key: own, draft }],
  });
  expect(await bind().team('w')).toMatchObject({
    ready: false,
    positions: [
      { positionId: 'manager', holder: 'trusted', objectives: 1, next: 'none' },
      { positionId: 'rep', holder: 'not-trusted', objectives: 1, next: 'trust' },
    ],
  });
  seats[1] = { ...seats[1]!, tenureOpen: true };
  expect(await bind().team('w')).toMatchObject({
    ready: true,
    positions: [
      { positionId: 'manager', holder: 'trusted', objectives: 1, next: 'none' },
      { positionId: 'rep', holder: 'trusted', objectives: 1, next: 'none' },
    ],
  });
});

it('never asks about a setup that cannot be saved, and saves none of a broken one', async () => {
  const { book, bind, card } = await setup();
  const orphan = { ...setupInput, objectives: [setupInput.objectives[0]] };
  await expect(card('setup', orphan)).rejects.toMatchObject({ fault: 'parent-missing' });
  await expect(card('setup', { reason: 'x' })).rejects.toThrow('at least one change');
  await expect(card('setup', { ...setupInput, surprise: true })).rejects.toThrow('Nothing was saved.');
  await expect(bind({ approvedCall: true }).setup(orphan)).rejects.toMatchObject({ fault: 'parent-missing' });
  expect((await book.rules({ scopeType: 'position', scopeId: 'manager' })).revision).toBe(0);
  await bind({ approvedCall: true }).setup(setupInput);
  await expect(card('setup', setupInput)).rejects.toMatchObject({ name: 'ObjectiveRevisionError' });
});

it('saves nothing when the rules changed after the card was shown, and works again with a new card', async () => {
  const { book, bind, card } = await setup();
  await card('setup', setupInput);
  const scope = { scopeType: 'position', scopeId: 'manager' } as const;
  await book.setRules(scope, 0, { mayAssign: false });
  await expect(bind({ approvedCall: true }).setup(setupInput)).rejects.toMatchObject({
    name: 'ObjectiveRevisionError',
  });
  expect(await book.list()).toEqual([]);
  expect(await book.rules(scope)).toMatchObject({ revision: 1, rules: { mayAssign: false } });
  const again = { ...setupInput, rules: [{ ...setupInput.rules[0]!, expectedRevision: 1 }] };
  await card('setup', again);
  expect(await bind({ approvedCall: true }).setup(again)).toEqual({ saved: true });
});

it('lets the owner answer the exact decision shown, once', async () => {
  const { book, bind, card } = await setup();
  await bind({ approvedCall: true }).setup(setupInput);
  await book.decisions.propose(
    { sessionId: 's-rep', main: true },
    { kind: 'change', key: rep, expectedRevision: 1, draft: { ...draft, target: 9, parent: total } },
    'Demand is up.',
    [
      { ref: 'crm:1', copy: 'Nine customers wait.' },
      { ref: 'hr:7', withheld: 'Only the owner may open it.' },
    ],
  );
  const [item] = (await bind().waiting()) as { decisionId: string; itemRevision: number; digest: string }[];
  const { decisionId, itemRevision, digest } = item!;
  const answer = { decisionId, itemRevision, digest, answer: 'approve' };
  const shown = await card('answer', answer);
  expect(shown.content).toContain('target: 6 calls -> 9 calls');
  expect(shown.content).toContain('Why: Demand is up.');
  expect(shown.content).toContain('- crm:1: Nine customers wait.');
  expect(shown.content).toContain('- hr:7: not shared. Only the owner may open it.');
  expect(shown.details).toContainEqual({ label: 'Proposed by', value: 'Title rep [rep]' });
  await expect(card('answer', { ...answer, digest: 'other' })).rejects.toThrow('changed or is closed');
  await expect(bind().answer(answer)).rejects.toThrow('Only the host owner');
  expect(await bind({ approvedCall: true }).answer(answer)).toEqual({ state: 'applied' });
  expect(await bind({ approvedCall: true }).answer(answer)).toEqual({ state: 'closed' });
  expect(await book.read(rep)).toMatchObject({ target: 9, revision: 2, approvedBy: 'owner' });
});

it('lets only the owner confirm a workspace number, after a card that shows it, and leaves supervised claims alone', async () => {
  const { book, bind, card } = await setup();
  const key = { ownerType: 'workspace', ownerId: 'w', objectiveId: 'deals' } as const;
  await bind({ approvedCall: true }).setup({
    ...setupInput,
    objectives: [
      ...setupInput.objectives,
      { kind: 'create', key, draft: { ...draft, measure: 'Deals', unit: 'deals' } },
    ],
  });
  const reading = { expectedRevision: 1, amount: 12 };
  await book.recordFromSource({
    ...reading,
    key,
    readingId: 'entered',
    evidenceKey: 'week 52',
    sourceId: 'crm',
    proof: 'entered',
  });
  await book.claim({ sessionId: 's-rep', main: true }, { ...reading, key: rep, readingId: 'claim', evidenceKey: 'c' });
  // The manager can confirm the claim of its report, so only the workspace number waits for the owner.
  expect(await bind().unconfirmed()).toMatchObject([{ measure: 'Deals', reading: { readingId: 'entered' } }]);
  await expect(book.confirm({ sessionId: 's-manager', main: true }, 'entered')).rejects.toMatchObject({
    fault: 'not-allowed',
  });
  const shown = await card('confirm', { readingId: 'entered' });
  expect(shown.content).toContain('Deals: 12 deals');
  expect(shown.content).toContain('entered by a person');
  expect(shown.content).toContain('evidence: week 52');
  expect(shown.details).toContainEqual({ label: 'Affects', value: 'Workspace w' });
  await expect(card('confirm', { readingId: 'claim' })).rejects.toThrow('has a supervisor');
  await expect(card('confirm', { readingId: 'entered', amount: 99 })).rejects.toThrow('Nothing was saved.');
  await expect(bind().confirm({ readingId: 'entered' })).rejects.toThrow('Only the host owner');
  expect(await book.status(key)).toMatchObject({ state: 'unknown', unproven: 12 });
  expect(await bind({ approvedCall: true }).confirm({ readingId: 'entered' })).toEqual({ confirmed: true });
  expect(await book.status(key)).toMatchObject({ state: 'known', value: 12, unproven: 0 });
  expect(await bind().unconfirmed()).toEqual([]);
});

it('shows a reason too long for its row in full, never cut', async () => {
  const { bind, card } = await setup();
  expect((await card('setup', setupInput)).details).toContainEqual({ label: 'Reason', value: 'Ten a week.' });
  const reason = 'a'.repeat(400) + ' the end.';
  const shown = await card('setup', { ...setupInput, reason });
  expect(shown.details).toContainEqual({ label: 'Reason', value: 'Shown in full below.' });
  expect(shown.content).toContain('Reason: ' + reason);
  await expect(bind({ approvedCall: true }).setup({ ...setupInput, reason })).resolves.toEqual({ saved: true });
});

it('names the first missing step of each position, resumes from what is saved, and leaves trust for last', async () => {
  const { bind, seats, routes } = await setup();
  const next = async () => {
    const { ready, positions } = (await bind().team('w')) as {
      ready: boolean;
      positions: { positionId: string; next: string }[];
    };
    return { ready, next: Object.fromEntries(positions.map((seat) => [seat.positionId, seat.next])) };
  };
  const change = (index: number, fields: Partial<PoPosition>) => {
    seats[index] = { ...seats[index]!, ...fields };
  };
  change(1, { holderSessionId: undefined, tenureOpen: false });
  routes.rep = 'cycle';
  expect(await next()).toEqual({ ready: false, next: { manager: 'add-objective', rep: 'fix-line' } });
  delete routes.rep;
  expect((await next()).next.rep).toBe('assign');
  // Filled but not trusted: the objective still comes first.
  change(1, { holderSessionId: 's-rep' });
  expect((await next()).next.rep).toBe('add-objective');
  const own = { ...rep, ownerId: 'manager' };
  await bind({ approvedCall: true }).setup({
    ...setupInput,
    objectives: [...setupInput.objectives, { kind: 'create', key: own, draft }],
  });
  expect(await next()).toEqual({ ready: false, next: { manager: 'none', rep: 'trust' } });
  change(1, { tenureOpen: true });
  expect(await next()).toEqual({ ready: true, next: { manager: 'none', rep: 'none' } });
  // Trust removed later shows again, and a workspace without positions is never ready.
  change(1, { tenureOpen: false });
  expect((await next()).next.rep).toBe('trust');
  expect(await bind().team('empty')).toEqual({ ready: false, positions: [], missing: [] });
  await expect(bind().team()).rejects.toThrow('workspace ID');
});

it('says which parts of this host setup still needs, and stops saying it once they are there', async () => {
  const { book } = await setup();
  let missing: ('blockers' | 'reviewer')[] = ['blockers', 'reviewer'];
  const namespace = createObjectiveAdminNamespace({
    sessionId: 's',
    book: () => book,
    positions: () => ({ list: () => [] }) as unknown as PoPositionsService,
    missing: () => missing,
  });
  const { team } = namespace.bind(run) as { team(workspaceId: string): Promise<{ missing: string[] }> };
  expect((await team('w')).missing).toEqual(['blockers', 'reviewer']);
  missing = [];
  expect((await team('w')).missing).toEqual([]);
});

it('closes an improvement request only after the owner approved the card, and changes nothing else', async () => {
  const { book, bind, card } = await setup();
  await bind({ approvedCall: true }).setup(setupInput);
  const rep = { sessionId: 's-rep', main: true };
  const manager = { sessionId: 's-manager', main: true };
  const day = async (caller: typeof rep, positionId: string) => {
    const seat = { id: positionId, title: '', workspaceId: 'w', role: 'member', tenure: 1, revision: 1 } as PoPosition;
    const today = (await book.reviews.today({ ...seat, tenureOpen: true }))!;
    return (await book.reviews.finish(caller, { day: today.day, lesson: { text: 'Call early.', evidence: ['crm:1'] } }))
      .lessonId!;
  };
  const lessons = [await day(rep, 'rep'), await day(manager, 'manager')];
  const { requestId } = await book.reviews.request(manager, { request: 'Teach early calls.', lessons });
  expect(await bind().improvements()).toMatchObject([{ requestId, request: 'Teach early calls.' }]);
  expect(await bind().reviews('rep')).toMatchObject({
    days: [{ outcome: 'reviewed' }],
    lessons: [{ text: 'Call early.' }],
  });
  expect(await bind().outcomes()).toEqual([]);

  const input = { requestId, answer: 'done', note: 'Skill updated.' };
  const shown = await card('closeImprovement', input);
  expect(shown.content).toContain('Teach early calls.');
  expect(shown.details).toContainEqual({ label: 'Proposed by', value: 'Title manager [manager]' });
  await expect(card('closeImprovement', { ...input, requestId: 'none' })).rejects.toThrow('does not exist');
  await expect(bind().closeImprovement(input)).rejects.toThrow('Only the host owner');
  expect(await bind({ approvedCall: true }).closeImprovement(input)).toMatchObject({ answer: { answer: 'done' } });
  expect(await bind().improvements()).toEqual([]);
  expect((await book.rules({ scopeType: 'position', scopeId: 'manager' })).revision).toBe(1);
});

it('exports the whole book only after the owner approves', async () => {
  const { book, bind, card } = await setup();
  await bind({ approvedCall: true }).setup(setupInput);
  const call = (approvedCall: boolean) => bind(approvedCall ? { approvedCall } : undefined).exportBook();
  await expect(call(false)).rejects.toThrow('Only the host owner');
  expect(await call(true)).toEqual(await book.exportAll());
  const shown = await card('exportBook', undefined);
  expect(shown.title).toBe('Export all objectives');
  expect(shown.details).toContainEqual({ label: 'Objectives', value: String((await book.list()).length) });
});
