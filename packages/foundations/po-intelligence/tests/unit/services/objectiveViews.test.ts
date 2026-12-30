import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { validateIntelligenceDeltaBatch, type IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { afterEach, expect, it, vi } from 'vitest';

import type { ObjectiveViewInput } from '../../../src/schemas/objectiveViews';
import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createCorrectionWake } from '../../../src/services/objectiveBook/correctionWake';
import { followCorrections } from '../../../src/services/objectiveBook/holderWake';
import type { BookCaller, ObjectiveBook, ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { viewDocument } from '../../../src/services/objectiveBook/viewDocument';
import { KEPT_VERSIONS, MAX_VIEWS } from '../../../src/services/objectiveBook/views';
import { createObjectiveDutyContributor } from '../../../src/services/objectiveIntelligence/duties';
import { createObjectivesApi } from '../../../src/services/objectivesApi';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const NOW = Date.UTC(2026, 11, 22, 9);
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
const key = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'calls' });
const draft: ObjectiveDraft = {
  measure: 'Verified follow-ups',
  unit: 'calls',
  kind: 'level',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'daily', timeZone: 'UTC' },
};
const as = (id: string): BookCaller => ({ sessionId: id + '-session', main: true });
const page = (objectives: ObjectiveKey[], html = '<h1>Anything</h1>'): ObjectiveViewInput => ({
  viewId: 'today',
  title: 'Today',
  html,
  objectives,
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

interface Company {
  readonly book: ObjectiveBook;
  readonly chart: Map<string, PoPosition>;
  readonly place: (id: string, reportsTo?: string) => void;
  readonly get: (
    path: string,
    headers?: Record<string, string>,
    body?: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
}

/** manager > rep, and a peer of the manager. */
async function company(): Promise<Company> {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const chart = new Map<string, PoPosition>();
  const place = (id: string, reportsTo?: string) =>
    chart.set(id, {
      id,
      title: id,
      workspaceId: 'sales',
      role: 'member',
      holderSessionId: id + '-session',
      tenure: 1,
      tenureOpen: true,
      revision: 1,
      createdAt: NOW,
      ...(reportsTo === undefined ? {} : { reportsTo }),
    });
  place('manager');
  place('rep', 'manager');
  place('peer');
  const positions = {
    list: () => [...chart.values()],
    route: (id: string) => {
      const above = chart.get(id)?.reportsTo;
      const steps =
        above === undefined
          ? []
          : [{ workspaceId: 'sales', positionId: above, sessionId: 'x', tenure: 1, state: 'live' as const }];
      return { steps, skipped: [], endedBy: 'top' as const };
    },
    verifyCaller: ({ sessionId }: { sessionId: string }) => {
      const found = [...chart.values()].find(({ holderSessionId }) => holderSessionId === sessionId);
      return found ? { ok: true, position: found } : { ok: false, reason: 'not-assigned' };
    },
    onChanged: () => () => {},
  } as Partial<PoPositionsService> as PoPositionsService;
  const book = createObjectiveBook({ connection, positions: () => positions, now: () => NOW });
  await book.apply(
    ['manager', 'rep', 'peer'].map((id) => ({ kind: 'create' as const, key: key(id), draft })),
    owner,
  );
  const get: Company['get'] = async (path, headers = LOCAL, sent) => {
    const response = await createObjectivesApi(
      () => ({ ...book, alerts: { read: async () => [] } }),
      () => [...chart.values()],
      () => undefined,
    ).fetch(
      new Request('http://po' + path, {
        headers,
        ...(sent === undefined ? {} : { method: 'POST', body: JSON.stringify(sent) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { book, chart, place, get };
}

it('stores any page as given, adds a version for each change and nothing for a repeat', async () => {
  const { book } = await company();
  const html = '<style>p{color:red}</style><p>Free <b>layout</b><script>1</script>';
  expect(await book.views.publish(as('manager'), page([key('rep')], html))).toMatchObject({ version: 1, html });
  expect((await book.views.publish(as('manager'), page([key('rep')], html))).version).toBe(1);
  expect((await book.views.publish(as('manager'), page([], '<p>Other</p>'))).version).toBe(2);
  expect(await book.views.list()).toMatchObject([{ positionId: 'manager', html: '<p>Other</p>' }]);
});

it('refuses numbers outside the team, assistants without a position, unknown objectives and paused rules', async () => {
  const { book } = await company();
  const refused = (id: string, keys: ObjectiveKey[]) => expect(book.views.publish(as(id), page(keys))).rejects;
  await refused('rep', [key('manager')]).toMatchObject({ fault: 'not-allowed' });
  await refused('manager', [key('peer')]).toMatchObject({ fault: 'not-allowed' });
  await refused('stranger', []).toMatchObject({ fault: 'not-allowed' });
  await refused('rep', [{ ...key('rep'), objectiveId: 'gone' }]).toMatchObject({ fault: 'missing' });
  await book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, { paused: true } as never);
  await refused('rep', [key('rep')]).toMatchObject({ fault: 'paused' });
  expect(await book.views.list()).toEqual([]);
});

it('checks the chart again on every read and never shows a missing number as zero', async () => {
  const { book, place } = await company();
  const view = await book.views.publish(as('manager'), page([key('manager'), key('rep')]));
  const before = await book.views.data(view);
  expect(before.unavailable).toEqual([]);
  expect(before.objectives).toHaveLength(2);
  for (const status of before.objectives) {
    expect(status.state).toBe('unknown');
    expect(status).not.toHaveProperty('value');
  }
  place('rep', 'peer');
  expect(await book.views.data(view)).toMatchObject({
    objectives: [{ objective: { key: key('manager') } }],
    unavailable: [key('rep')],
  });
});

it('keeps a view with its position, so only the assistant that fills it now may change it', async () => {
  const { book, chart } = await company();
  await book.views.publish(as('rep'), page([key('rep')]));
  chart.set('rep', { ...chart.get('rep')!, holderSessionId: 'next-session', tenure: 2 });
  await expect(book.views.remove(as('rep'), 'today')).rejects.toMatchObject({ fault: 'not-allowed' });
  expect(await book.views.list('rep')).toHaveLength(1);
  expect(await book.views.remove(as('next'), 'today')).toBe(true);
  expect(await book.views.remove(as('next'), 'today')).toBe(false);
  expect(await book.views.read('rep', 'today')).toBeUndefined();
  expect(await book.views.publish(as('next'), page([key('rep')]))).toMatchObject({ version: 3, tenure: 2 });
});

it('limits how many views and old versions a position keeps', async () => {
  const { book } = await company();
  for (let n = 0; n < MAX_VIEWS; n += 1)
    await book.views.publish(as('rep'), { ...page([]), viewId: 'view-' + String(n) });
  await expect(book.views.publish(as('rep'), page([]))).rejects.toMatchObject({ fault: 'too-many-views' });
  for (let n = 0; n < KEPT_VERSIONS + 5; n += 1)
    await book.views.publish(as('rep'), { ...page([], '<p>' + String(n)), viewId: 'view-0' });
  const { tables } = await book.exportAll();
  expect(tables['views']!.filter((row) => (row as { view_id: string }).view_id === 'view-0')).toHaveLength(
    KEPT_VERSIONS,
  );
});

it('gives the owner a list without content and one closed document', async () => {
  const { book, get } = await company();
  await book.views.publish(as('manager'), page([key('rep')]));
  expect((await get('/views')).body).toEqual({
    views: [{ positionId: 'manager', viewId: 'today', version: 1, tenure: 1, title: 'Today', createdAt: NOW }],
    positions: ['manager', 'rep', 'peer'].map((id) => ({ id, title: id, workspaceId: 'sales' })),
  });
  const opened = await get('/views/manager/today?theme=dark');
  expect(opened.status).toBe(200);
  expect(opened.body['document']).toContain('color-scheme:dark');
  const framed = (await get('/views/manager/today?theme=dark&frame=host')).body['document'];
  expect(framed).toContain('<h1>Anything</h1>');
  expect(framed).toContain("connect-src 'none'");
  expect(framed).not.toContain('<iframe');
  expect((await get('/views/manager/today?frame=other')).status).toBe(404);
  expect((await get('/views/manager/other')).status).toBe(404);
  expect((await get('/views/manager/today?theme=blue')).status).toBe(404);
  expect((await get('/views/manager/today', {})).status).toBe(403);
  expect((await get('/views', { ...LOCAL, 'x-po-voice-actor': 'someone' })).status).toBe(403);
});

it('closes the page off, and no title, content or number can break out of its frame', () => {
  const hostile = '</script><script>alert(1)</script>"></iframe>';
  const document = viewDocument(
    { title: hostile, html: hostile },
    { at: NOW, objectives: [], unavailable: [{ ...key('rep'), objectiveId: hostile }] },
    'light',
  );
  expect(document.match(/<iframe/gu)).toHaveLength(1);
  expect(document.match(/<\/iframe>/gu)).toHaveLength(1);
  expect(document).not.toMatch(/<script/u);
  expect(document).toContain('sandbox="allow-scripts"');
  expect(document).toContain("connect-src 'none'");
  expect(document).toContain('frame-src about:');
  expect(document).toContain('\\u003c/script>');
});

const fix = { correctionId: 'correction-1', version: 1, text: 'The total is wrong.' };

it('keeps a correction open through a new version, a removal and a replacement until the current assistant answers', async () => {
  const { book, chart } = await company();
  await book.views.publish(as('rep'), page([key('rep')]));
  await book.corrections.write('rep', 'today', fix);
  await book.views.publish(as('rep'), page([key('rep')], '<p>New</p>'));
  await book.views.remove(as('rep'), 'today');
  chart.set('rep', { ...chart.get('rep')!, holderSessionId: 'next-session', tenure: 2 });
  expect(await book.corrections.open('rep')).toMatchObject([{ version: 1, title: 'Today', text: fix.text }]);
  const reply = { correctionId: fix.correctionId, text: 'Fixed the total.' };
  await expect(book.corrections.answer(as('rep'), reply)).rejects.toMatchObject({ fault: 'not-allowed' });
  await expect(book.corrections.answer(as('manager'), reply)).rejects.toMatchObject({ fault: 'correction-missing' });
  expect(await book.corrections.answer(as('next'), reply)).toMatchObject({ answer: { text: reply.text, tenure: 2 } });
  expect(await book.corrections.open('rep')).toEqual([]);
});

it('saves a repeated correction or answer once and refuses different words under the same ID', async () => {
  const { book } = await company();
  await book.views.publish(as('rep'), page([key('rep')]));
  await book.corrections.write('rep', 'today', fix);
  await book.corrections.write('rep', 'today', fix);
  expect(await book.corrections.list('rep', 'today')).toHaveLength(1);
  await expect(book.corrections.write('rep', 'today', { ...fix, text: 'Other' })).rejects.toMatchObject({
    fault: 'changed',
  });
  const reply = { correctionId: fix.correctionId, text: 'Done.' };
  await book.corrections.answer(as('rep'), reply);
  await book.corrections.answer(as('rep'), reply);
  await expect(book.corrections.answer(as('rep'), { ...reply, text: 'No.' })).rejects.toMatchObject({
    fault: 'changed',
  });
});

it('refuses a correction of a page version that never existed', async () => {
  const { book } = await company();
  await expect(book.corrections.write('rep', 'today', fix)).rejects.toMatchObject({ fault: 'view-missing' });
});

it('takes a correction only from the owner, on a verified device when remote, and shows it with its answer', async () => {
  const { book, get } = await company();
  await book.views.publish(as('rep'), page([key('rep')]));
  const path = '/views/rep/today/corrections';
  const remote = { 'x-po-api-caller-locality': 'remote', 'x-po-api-caller-access': 'owner' };
  expect((await get(path, { ...remote, 'x-po-api-caller-step-up': 'required' }, fix)).status).toBe(403);
  expect((await get(path, { ...LOCAL, 'x-po-voice-actor': 'someone' }, fix)).status).toBe(403);
  expect((await get(path)).status).toBe(405);
  expect((await get('/views/rep/today', LOCAL, fix)).status).toBe(405);
  expect((await get(path, LOCAL, { ...fix, text: '  ' })).status).toBe(400);
  expect((await get(path, LOCAL, { ...fix, version: 9 })).status).toBe(404);
  expect(await book.corrections.open('rep')).toEqual([]);
  expect((await get(path, LOCAL, fix)).status).toBe(200);
  expect((await get(path, LOCAL, fix)).status).toBe(200);
  await book.corrections.answer(as('rep'), { correctionId: fix.correctionId, text: 'Fixed.' });
  expect((await get('/views/rep/today')).body).toMatchObject({
    corrections: [{ text: fix.text, answer: { text: 'Fixed.' } }],
  });
});

it('offers an open correction again to a replacement and stops once it is answered', async () => {
  const { book, chart } = await company();
  await book.views.publish(as('rep'), page([key('rep')]));
  const wake = createCorrectionWake(async () => ({
    tenure: chart.get('rep')!.tenure,
    corrections: await book.corrections.open('rep'),
  }));
  expect(await wake.records(NOW, 0)).toEqual([]);
  const told = vi.fn();
  book.corrections.onChanged(told);
  await book.corrections.write('rep', 'today', fix);
  await book.corrections.write('rep', 'today', fix);
  expect(told).toHaveBeenCalledTimes(1);
  const [first] = await wake.records(NOW, 0);
  expect(first).toMatchObject({ due: true });
  chart.set('rep', { ...chart.get('rep')!, holderSessionId: 'next-session', tenure: 2 });
  expect(await first!.isCurrent!()).toBe(false);
  const [second] = await wake.records(NOW, 0);
  expect(second!.deliveryKey).not.toBe(first!.deliveryKey);
  await book.corrections.answer(as('next'), { correctionId: fix.correctionId, text: 'Fixed.' });
  expect(await second!.isCurrent!()).toBe(false);
  expect(await wake.records(NOW, 0)).toEqual([]);
});

it('wakes whoever holds the position now for each new correction, and nobody for an answer or an empty seat', async () => {
  const { book, chart } = await company();
  await book.views.publish(as('rep'), page([]));
  const wakeSoon = vi.fn(async () => undefined);
  cleanup.push(
    followCorrections({
      corrections: book.corrections,
      positions: () => ({ list: () => [...chart.values()] }),
      wake: () => ({ wakeSoon }),
      onError: (error) => {
        throw error;
      },
    }),
  );
  await book.corrections.write('rep', 'today', fix);
  await book.corrections.write('rep', 'today', fix);
  expect(wakeSoon).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'sales', sessionId: 'rep-session' });
  await book.corrections.answer(as('rep'), { correctionId: fix.correctionId, text: 'Fixed.' });
  chart.set('rep', { ...chart.get('rep')!, tenureOpen: false });
  await book.corrections.write('rep', 'today', { ...fix, correctionId: 'correction-2' });
  expect(wakeSoon).toHaveBeenCalledOnce();
});

it('gives a wake decision an open correction it can cite, unchanged when read again, until it is answered', async () => {
  const { book } = await company();
  await book.views.publish(as('rep'), page([]));
  const contributor = createObjectiveDutyContributor([
    {
      provider: createCorrectionWake(async () => ({ tenure: 1, corrections: await book.corrections.open('rep') })),
      action: 'Fix the page and answer.',
      benefit: 'The owner gets an answer.',
      ownerRequested: true,
    },
  ]);
  const read = async (at: number) => {
    const batch = await contributor.collect({
      authority: { lane: 'private', constituency: 'personal', partitionKey: 'p' } as IntelligenceAuthorityContext,
      now: new Date(at).toISOString(),
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(batch)).toMatchObject({ ok: true });
    return batch.items.map((item) => ({ ...item, observedAt: '' }));
  };
  expect(await read(NOW + 1)).toEqual([]);
  await book.corrections.write('rep', 'today', fix);
  const first = await read(NOW + 1);
  expect(first).toMatchObject([
    { kind: 'signal', state: 'due' },
    { kind: 'opportunity', intent: 'act', evidenceRefs: [first[0]!.id] },
  ]);
  for (const { references } of first)
    expect(references).toContainEqual(expect.objectContaining({ resourceType: 'owner-request' }));
  expect(JSON.stringify(first)).not.toContain(fix.text);
  expect(await read(NOW + 60_000)).toEqual(first);
  await book.corrections.answer(as('rep'), { correctionId: fix.correctionId, text: 'Fixed.' });
  expect(await read(NOW + 60_000)).toEqual([]);
});
