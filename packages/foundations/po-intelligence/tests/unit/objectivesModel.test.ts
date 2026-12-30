import { expect, it, vi } from 'vitest';

import {
  answerNote,
  askerName,
  checkAnswer,
  correctionNote,
  correctionStatus,
  decisionDetail,
  decisionFacts,
  decisionItem,
  decisionTitle,
  makerName,
  parseItem,
  problemOf,
  sendAnswer,
  sendCorrection,
  shownTime,
  targetMove,
  viewItem,
} from '../../src/extensions/(frontend)/_lib/objectivesModel';
import type { PageDecision, PageDraft } from '../../src/types/objectivesPage';

const t = ((_key: string, text: string, values: Record<string, string> = {}) =>
  text.replaceAll(/\{(\w+)\}/gu, (_all, name: string) => values[name] ?? '')) as never;
const draft: PageDraft = {
  measure: 'Verified follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'daily', timeZone: 'UTC' },
};
const key = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' } as const;
const decision: PageDecision = {
  decisionId: 'd1',
  itemRevision: 2,
  digest: 'abc',
  change: { kind: 'change', key, draft: { ...draft, target: 14, requiredEvidence: 'None' } },
  before: draft,
  reason: 'Demand grew.',
  evidence: [{ ref: 'report-1', withheld: 'Private' }],
  author: { positionId: 'rep' },
  askedAt: 0,
  state: 'waiting',
};
const positions = [{ id: 'rep', title: 'Sales rep', workspaceId: 'sales' }];

const reply = (status: number, data?: unknown) => ({ ok: status === 200, status, error: '', data });
const client = (answer: unknown, found: unknown) => {
  const mock = { answer: vi.fn(async () => answer), decision: vi.fn(async () => found) };
  return { mock, client: mock as never };
};
const stored = (state: string, digest = 'abc') => reply(200, { decision: { ...decision, state, digest } });

it('opens the same item from its link and the list from a damaged one', () => {
  expect(parseItem(decisionItem('a:b/c'))).toEqual({ kind: 'decision', decisionId: 'a:b/c' });
  expect(parseItem(viewItem('p:1', 'today'))).toEqual({ kind: 'view', positionId: 'p:1', viewId: 'today' });
  for (const damaged of [undefined, '', 'decision', 'decision:', 'decision:a:b', 'view:a', 'view:a:b:c', 'view:%:b'])
    expect(parseItem(damaged)).toBeUndefined();
});

it('names the assistant that did the work, and never its replacement', () => {
  const held = [{ ...positions[0]!, holder: { name: 'Mira', tenure: 2 } }];
  expect(decisionTitle(t, held, decision)).toBe('Raise the target for Mira?');
  expect(askerName(t, held, { positionId: 'rep', tenure: 2 })).toBe('Mira');
  expect(makerName(t, held, { positionId: 'rep', tenure: 2 })).toBe('Mira, Sales rep');
  for (const author of [{ positionId: 'rep', tenure: 1 }, { positionId: 'rep' }]) {
    expect(askerName(t, held, author)).toBe('Sales rep');
    expect(makerName(t, held, author)).toBe('Sales rep');
  }
  expect(makerName(t, held, { positionId: 'gone', tenure: 2 })).toBe('A removed position');
});

it('shows every field that changes, not only the target', () => {
  expect(decisionTitle(t, positions, decision)).toBe('Raise the target for Sales rep?');
  expect(targetMove(t, decision, 'en')).toEqual({ now: '10 calls a day', next: '14 calls a day' });
  const { window: _window, ...open } = draft;
  const dated = {
    change: { kind: 'change', key, draft: { ...open, target: 14, deadline: '2026-12-31' } },
    before: draft,
  } as const;
  expect(targetMove(t, dated, 'en')).toEqual({ now: '10 calls a day', next: '14 calls by 2026-12-31' });
  const facts = decisionFacts(t, positions, decision, 'en');
  expect(facts.find(({ id }) => id === 'proof')?.value).toBe('Call record, then None');
  expect(facts.find(({ id }) => id === 'why')?.value).toBe('Demand grew.');
  expect(facts.find(({ id }) => id === 'evidence-0')?.value).toContain('Not shared: Private');
  expect(new Set(facts.map(({ id }) => id)).size).toBe(facts.length);
});

it('says whom a decision affects and how to undo it, for each kind of change', () => {
  const facts = (change: object) =>
    new Map(
      decisionFacts(t, positions, { ...decision, change } as PageDecision, 'en').map(({ id, value }) => [id, value]),
    );
  const kept = facts(decision.change);
  expect([...kept.values()].join()).toContain('Sales rep');
  expect(kept.get('undo')).toBe('Change it back. Results already counted stay.');
  expect(facts({ kind: 'create', key, draft }).get('undo')).toBe('Stop the objective. Its history stays.');
  expect(facts({ kind: 'retire', key, expectedRevision: 1 }).get('undo')).toBe(
    'Add it again. Its history stays either way.',
  );
  const parent = { ownerType: 'organization', ownerId: 'org', objectiveId: 'revenue' };
  // A child also changes the number of the objective above it.
  expect(facts({ kind: 'create', key, draft: { ...draft, parent } }).get('affects')).toContain('revenue');
});

it("says why a decision is the owner's, and never shows a move over the limit as equal to it", () => {
  const yours = (ownerReason?: PageDecision['ownerReason']) =>
    decisionFacts(t, positions, { ...decision, ownerReason }, 'en').find(({ id }) => id === 'yours')?.value;
  const limit = { kind: 'limit', positionId: 'rep', direction: 'raise', allowed: 20 } as const;
  expect(yours({ ...limit, asked: 100 })).toBe('Sales rep may raise a target by up to 20%. This is 100%.');
  expect(yours({ ...limit, asked: 20.001 })).toBe('Sales rep may raise a target by up to 20%. This is 20.01%.');
  expect(yours({ kind: 'unanswered', positionId: 'gone' })).toBe(
    'A removed position was asked and did not answer in time.',
  );
  expect(yours()).toBe('No position above may decide this under your rules, or none answered in time.');
});

it('sends the exact version the owner reviewed', async () => {
  const { mock, client: api } = client(reply(200, {}), undefined);
  expect(await sendAnswer(api, decision, 'approve')).toBe('approved');
  expect(mock.answer).toHaveBeenCalledWith({
    params: { id: 'd1' },
    headers: { 'if-match': '"abc"' },
    body: { itemRevision: 2, answer: 'approve' },
  });
  expect(mock.decision).not.toHaveBeenCalled();
});

it('asks what was saved after a lost reply before anything can be sent again', async () => {
  const after = (found: unknown) => sendAnswer(client(reply(0), found).client, decision, 'approve');
  expect(await after(stored('applied'))).toBe('approved');
  expect(await after(stored('declined'))).toBe('declined');
  expect(await after(stored('waiting'))).toBe('not-sent');
  expect(await after(stored('waiting', 'other'))).toBe('changed');
  expect(await after(stored('cancelled'))).toBe('changed');
  expect(await after(reply(0))).toBe('unknown');
  expect(await after(reply(503))).toBe('unknown');
  expect(await checkAnswer(client(undefined, reply(404)).client, decision)).toBe('changed');
});

it('says it is checking only after a reply was lost', async () => {
  const lost = vi.fn();
  await sendAnswer(client(reply(200, {}), undefined).client, decision, 'approve', lost);
  await sendAnswer(client(reply(412), undefined).client, decision, 'approve', lost);
  expect(lost).not.toHaveBeenCalled();
  expect(await sendAnswer(client(reply(0), stored('waiting')).client, decision, 'approve', lost)).toBe('not-sent');
  expect(lost).toHaveBeenCalledOnce();
  expect(answerNote(t, 'approved', '14 calls a day')).toBe('Approved. The target is now 14 calls a day.');
  expect(answerNote(t, 'approved')).toBe('Approved. The change is saved.');
});

it('says when a device was not verified or the decision changed', async () => {
  const sent = (status: number) => sendAnswer(client(reply(status), undefined).client, decision, 'decline');
  expect(await sent(403)).toBe('not-verified');
  expect(await sent(412)).toBe('changed');
  expect(await sent(404)).toBe('changed');
});

it('sends a correction for the version that was read, and offers a safe repeat after a lost reply', async () => {
  const page = { positionId: 'rep', viewId: 'today', version: 3 };
  const body = { correctionId: 'correction-1', text: 'Noor has the list.' };
  const saved = { ...body, version: 3, writtenAt: 1 };
  const post = (answer: unknown) => {
    const correct = vi.fn(async () => answer);
    return { correct, sent: sendCorrection({ correct } as never, page, body) };
  };
  const first = post(reply(200, saved));
  expect(await first.sent).toEqual({ state: 'sent', saved });
  expect(first.correct).toHaveBeenCalledWith({
    params: { positionId: 'rep', viewId: 'today' },
    body: { ...body, version: 3 },
  });
  expect(await Promise.all([0, 503, 403, 404].map(async (status) => (await post(reply(status)).sent).state))).toEqual([
    'not-sent',
    'not-sent',
    'not-verified',
    'changed',
  ]);
  expect(correctionNote(t, 'not-sent')).toContain('saved only once');
  expect(correctionNote(t, 'open')).toBeUndefined();
});

it('says today and yesterday, then the weekday, then the date', () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).getTime();
  const shown = (day: number, hour: number) => shownTime(t, at(day, hour), 'en-GB', at(22, 9));
  expect(shown(22, 0)).toBe('Today 00:05');
  expect(shown(21, 23)).toBe('Yesterday 23:05');
  expect(shown(19, 9)).toMatch(/^Saturday.*09:05$/);
  expect(shown(15, 9)).toMatch(/15 Dec.*09:05$/);
});

it('names an unchanged measure beside who asked, and leaves a changed one to the facts', () => {
  const asked = /^Asked by Sales rep · /;
  expect(decisionDetail(t, positions, decision, 'en-GB')).toMatch(/^Verified follow-ups · Asked by Sales rep · /);
  expect(decisionFacts(t, positions, decision, 'en').some(({ id }) => id === 'measure')).toBe(false);
  const renamed = { ...decision, change: { kind: 'change', key, draft: { ...draft, measure: 'Calls' } } } as const;
  expect(decisionDetail(t, positions, renamed, 'en-GB')).toMatch(asked);
  expect(decisionFacts(t, positions, renamed, 'en').some(({ id }) => id === 'measure')).toBe(true);
  expect(decisionDetail(t, positions, { ...decision, before: undefined }, 'en-GB')).toMatch(asked);
});

it('names who still has to answer a correction, and who did', () => {
  const held = [{ ...positions[0]!, holder: { name: 'Mira', tenure: 2 } }];
  const open = { correctionId: 'correction-1', version: 1, text: 'Wrong.', writtenAt: 0 };
  const answered = (tenure: number) => ({ ...open, answer: { text: 'Fixed.', at: 1, tenure } });
  expect(correctionStatus(t, held, 'rep', open)).toBe('Waiting for Mira to answer');
  expect(correctionStatus(t, positions, 'rep', open)).toBe('Waiting for Sales rep to answer');
  expect(correctionStatus(t, held, 'rep', answered(2))).toBe('Mira answered');
  expect(correctionStatus(t, held, 'rep', answered(1))).toBe('Sales rep answered');
});

it('tells offline, owner-only, missing and failed apart', () => {
  expect([0, 502, 504, 403, 404, 503, 500].map((status) => problemOf({ status }))).toEqual([
    'offline',
    'offline',
    'offline',
    'owner-only',
    'missing',
    'failed',
    'failed',
  ]);
});
