import { runBrowserCallback } from '@agimon-ai/po-core/web';

import type {
  ObjectivesList,
  PageCorrection,
  PageDecision,
  PageDraft,
  PageReportRow,
  PageReportSummary,
} from '../../../types/objectivesPage';

/** Story data. `request` answers like the owner's own computer, so stories run the real loading and answer code. */
export type Scenario = 'filled' | 'empty' | 'offline' | 'failed' | 'owner-only' | 'loading' | 'lost-reply';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22, 8);
export const positions = [
  { id: 'director', title: 'Director of Sales', workspaceId: 'sales', holder: { name: 'Mira', tenure: 1 } },
  { id: 'lead', title: 'Sales lead', workspaceId: 'sales' },
  { id: 'support', title: 'Support lead', workspaceId: 'support', holder: { name: 'Noor', tenure: 1 } },
];
const before: PageDraft = {
  measure: 'Verified follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 6,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'weekly', timeZone: 'Europe/Paris' },
};
export const decision: PageDecision = {
  decisionId: 'raise',
  itemRevision: 1,
  digest: 'abc',
  change: {
    kind: 'change',
    key: { ownerType: 'position', ownerId: 'director', objectiveId: 'follow-ups' },
    draft: { ...before, target: 12 },
  },
  before,
  reason: 'Twice as many customers asked for a call this week.',
  evidence: [{ ref: 'Booking list', copy: '14 call requests, copied Monday 09:10.' }],
  author: { positionId: 'director', tenure: 1 },
  ownerReason: { kind: 'limit', positionId: 'lead', direction: 'raise', allowed: 20, asked: 100 },
  askedAt: NOW - DAY,
  state: 'waiting',
};
const views = [
  { positionId: 'director', tenure: 1, viewId: 'week', title: 'Sales this week', createdAt: NOW },
  { positionId: 'support', tenure: 1, viewId: 'kept', title: 'Why customers stay', createdAt: NOW - DAY },
];
const documents: Record<string, string> = {
  week: `<meta name="viewport" content="width=device-width"><style>body{font:16px system-ui;margin:20px;background:#fff;color:#1c2430}
h1{font-size:44px;margin:0}p{margin:4px 0 24px;color:#5b6675}.b{height:12px;border-radius:6px;background:#2f7d5b;margin:6px 0 18px}</style>
<h1>6 of 10</h1><p>proven follow-ups, four days left</p><b>Mira, 4</b><div class="b" style="width:80%"></div>
<b>Noor, 2</b><div class="b" style="width:40%;background:#b8475a"></div><p>Noor waits for a price list.</p>`,
  kept: `<style>body{font:17px/1.6 Georgia,serif;margin:32px;background:#fbf7ef;color:#3b3226}td{padding:6px 18px 6px 0}</style>
<h2>They stay when someone calls back the same day.</h2><table><tr><td>Called back same day</td><td><b>97% stayed</b></td></tr>
<tr><td>No call recorded</td><td>unknown, 6 customers</td></tr></table>`,
};

export const corrections: readonly PageCorrection[] = [
  {
    correctionId: 'correction-2',
    version: 3,
    text: 'Noor got the price list on Monday. This is out of date.',
    writtenAt: NOW - DAY / 4,
  },
  {
    correctionId: 'correction-1',
    version: 2,
    text: 'Count only calls the customer answered.',
    writtenAt: NOW - DAY,
    answer: { text: 'Fixed. Two unanswered calls no longer count, so 8 became 6.', at: NOW - DAY / 2, tenure: 1 },
  },
];

export function objectivesRequest(scenario: Scenario): (input: string, init?: RequestInit) => Promise<Response> {
  let answered = false;
  return async (input, init) => {
    if (scenario === 'loading') return runBrowserCallback<Response>(() => undefined);
    if (scenario === 'offline') return new Response(null, { status: 502 });
    if (scenario === 'failed') return Response.json({ error: 'Failed' }, { status: 503 });
    if (scenario === 'owner-only') return Response.json({ error: 'Owner only' }, { status: 403 });
    const path = input.split('?')[0]!;
    if (init?.method === 'POST' && path.endsWith('/corrections')) {
      const { correctionId, version, text } = JSON.parse(init.body as string) as PageCorrection;
      return scenario === 'lost-reply'
        ? Promise.reject(new Error('Lost'))
        : Response.json({ correctionId, version, text, writtenAt: NOW });
    }
    if (init?.method === 'POST') {
      answered = true;
      return scenario === 'lost-reply' ? Promise.reject(new Error('Lost')) : Response.json({ state: 'applied' });
    }
    if (path.endsWith('/decisions'))
      return Response.json({ decisions: scenario === 'empty' ? [] : [decision], positions });
    if (path.endsWith('/views')) return Response.json({ views: scenario === 'empty' ? [] : views, positions });
    if (path.includes('/decisions/'))
      return scenario === 'lost-reply' && answered
        ? new Response(null, { status: 502 })
        : Response.json({ decision, positions });
    const view = views.find(({ viewId }) => path.endsWith('/' + viewId));
    return view
      ? Response.json({ ...view, version: 3, corrections, document: documents[view.viewId], positions })
      : Response.json({ error: 'Missing' }, { status: 404 });
  };
}

const team = (positionId: string) => (positionId === 'support' ? 'Support' : 'Sales');
const named = [
  ...positions,
  { id: 'south', title: 'Regional lead', workspaceId: 'sales', holder: { name: 'Ada', tenure: 1 } },
].map((position) => ({ ...position, workspaceName: team(position.id) }));
const monday = Date.UTC(2026, 11, 14);
export const report: PageReportSummary = {
  positionId: 'director',
  start: monday,
  end: monday + 7 * DAY,
  timeZone: 'UTC',
};
export const reportRows: readonly PageReportRow[] = [
  {
    positionId: 'director',
    title: 'Director of Sales',
    health: 'steady',
    numbers: [{ measure: 'Verified follow-ups', unit: 'calls', target: 10, value: 11 }],
  },
  {
    positionId: 'south',
    title: 'Regional lead',
    health: 'falling',
    numbers: [{ measure: 'Verified follow-ups', unit: 'calls', target: 6, value: 2 }],
  },
  {
    positionId: 'lead',
    title: 'Sales lead',
    health: 'unknown',
    numbers: [{ measure: 'New customers', unit: 'customers', target: 3 }],
  },
];
/** Everything at once: two teams with decisions, each kind of alert, reports and pages. */
export const overview: ObjectivesList = {
  positions: named,
  decisions: [
    decision,
    {
      ...decision,
      decisionId: 'support',
      change: { ...decision.change, key: { ownerType: 'position', ownerId: 'support', objectiveId: 'replies' } },
      author: { positionId: 'support', tenure: 1 },
      askedAt: NOW,
    } as PageDecision,
  ],
  alerts: [
    {
      alertId: 'a1',
      positionId: 'support',
      kind: 'blocked',
      since: NOW,
      action: 'Waiting for the price list',
      impact: 'Three customers cannot get a quote.',
      decision: 'Share the approved price list for this quarter.',
      sessionId: 'support-session',
    },
    {
      alertId: 'a2',
      positionId: 'south',
      kind: 'falling',
      since: NOW,
      number: { measure: 'Verified follow-ups', unit: 'calls', target: 6, value: 2 },
    },
    {
      alertId: 'a3',
      positionId: 'lead',
      kind: 'missed',
      since: NOW - DAY,
      number: { measure: 'New customers', unit: 'customers', target: 3, value: 1 },
    },
  ],
  reports: [report, { ...report, positionId: 'support' }],
  views,
};
