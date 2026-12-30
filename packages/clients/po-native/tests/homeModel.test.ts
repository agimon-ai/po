import type { HomeSnapshot } from '@agimon-ai/po-core/native';
import type { InstalledHomeContribution } from '@agimon-ai/po-web-dashboard/core';
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import type { SessionSummary } from '@agimon-ai/po-web-dashboard/types';
import { describe, expect, it } from 'vitest';

import {
  healthSnapshot,
  homeOverview,
  homeSummary,
  keepEqual,
  mergeHomeOverviews,
  needsYou,
  type HomeOverview,
} from '../src/screens/homeModel';

const workspace = (sessions: ReturnType<typeof railSession>[]) => [
  { id: 'po', name: 'po', root: '/po', available: true, legacy: false, sessions },
];

describe('structural sharing', () => {
  it('keeps equal roots and nested rows without mutating inputs', () => {
    const previous = {
      rows: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B' },
      ],
      counts: { running: 1 },
    };
    expect(keepEqual(previous, structuredClone(previous))).toBe(previous);
    const next = {
      rows: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'Changed' },
      ],
      counts: { running: 1 },
    };
    const shared = keepEqual(previous, next);
    expect(shared).toEqual(next);
    expect(shared).not.toBe(previous);
    expect(shared.rows[0]).toBe(previous.rows[0]);
    expect(shared.rows[1]).not.toBe(previous.rows[1]);
    expect(shared.counts).toBe(previous.counts);
    expect(next.rows[0]).not.toBe(previous.rows[0]);
    expect(previous.rows[1]?.title).toBe('B');
  });

  it('handles removals, nulls, array lengths and missing versus undefined keys', () => {
    expect(keepEqual({ a: 1 }, {})).toEqual({});
    expect(keepEqual<unknown>(null, { a: 1 })).toEqual({ a: 1 });
    expect(keepEqual<unknown>([1], { 0: 1 })).toEqual({ 0: 1 });
    expect(keepEqual([1, 2], [1])).toEqual([1]);
    const previous = {};
    expect(keepEqual(previous, { a: undefined })).not.toBe(previous);
    expect(keepEqual(1, 2)).toBe(2);
    const date = new Date(0);
    expect(keepEqual(new Date(0), date)).toBe(date);
  });
});

describe('Home model', () => {
  it('keeps session requests but omits backing workspace labels and unavailable-workspace housekeeping', () => {
    const internal = [
      {
        ...workspace([railSession({ id: 'asked', awaitingInput: true })])[0]!,
        kind: 'session' as const,
        available: false,
      },
    ];
    expect(needsYou(internal)[0]).toMatchObject({ workspaceName: '', kind: 'input' });
    expect(homeOverview({ supported: false, loading: false }, [], internal, []).rows).toEqual([]);
  });
  it('lists questions before failures and leaves finished and running sessions to the session list', () => {
    const items = needsYou(
      workspace([
        railSession({ id: 'failed', status: 'workflow failed · test' }),
        railSession({ id: 'done', status: 'done' }),
        railSession({ id: 'running', status: 'running · 3m' }),
        railSession({ id: 'asked', status: 'waiting for your input', awaitingInput: true }),
      ]),
    );
    expect(items.map((item) => [item.session.id, item.kind])).toEqual([
      ['asked', 'input'],
      ['failed', 'failed'],
    ]);
  });

  it('leads with what needs the person, then what Po is doing', () => {
    expect(homeSummary([])).toMatch(/^Start a session/);
    expect(homeSummary(workspace([railSession({ id: 'a', awaitingInput: true })]))).toMatch(/^One session/);
    expect(homeSummary(workspace([railSession({ id: 'a', status: 'running · 1m' })]))).toBe(
      'Po is working on one session. Nothing needs you right now.',
    );
    expect(homeSummary(workspace([railSession({ id: 'a' })]))).toBe('Nothing needs you right now.');
  });
});

const contribution: InstalledHomeContribution = {
  pluginId: 'workflow',
  id: 'home',
  order: 0,
  mount: { scope: 'host' },
  data: { version: 1, source: 'workflow_runs', label: 'Workflows', destination: 'workflow' },
};
const counts = { decision: 0, failure: 1, blocked: 0, paused: 0, running: 4, queued: 1, completed: 0 };
const snapshot: HomeSnapshot = {
  version: 1,
  observedAt: '2026-01-01T00:00:00Z',
  total: 1,
  counts,
  sources: [{ source: 'workflow_runs', workspaceId: 'po', coverage: 'ready', counts }],
  items: [
    {
      id: 'run-1',
      kind: 'failure',
      source: 'workflow_runs',
      workspaceId: 'po',
      title: 'Build failed',
      updatedAt: '2026-01-01T00:00:00Z',
      sessionId: 'a',
    },
  ],
};
const session: SessionSummary = {
  id: 'a',
  workspaceId: 'po',
  name: 'Release',
  cwd: '/po',
  createdAt: snapshot.observedAt,
  updatedAt: snapshot.observedAt,
  phase: 'idle',
  phaseSince: snapshot.observedAt,
  attach: 'attached',
  pendingMessageCount: 0,
  everPrompted: true,
  awaitingInput: true,
  activity: { label: 'Release failed', attention: true },
};

describe('contributed Home facts', () => {
  it('keeps actual input requests first without duplicating generic package attention', () => {
    const model = homeOverview({ supported: true, loading: false, snapshot }, [session], workspace([]), [contribution]);
    expect(model.rows.map((row) => row.kind)).toEqual(['decision', 'failure']);
    expect(model.rows[1]?.destination).toBe('workflow');
    expect(model.working).toEqual([{ label: 'Workflows', running: 4, queued: 1 }]);
    expect(model.total).toBe(2);
  });

  it('never equates incomplete, failed refresh or old host coverage with healthy', () => {
    for (const state of [
      { supported: false, loading: false },
      { supported: true, loading: true },
      { supported: true, loading: false, snapshot, error: 'offline' },
      { supported: true, loading: false, snapshot: { ...snapshot, sources: [] } },
    ]) {
      const model = homeOverview(state, [], workspace([]), [contribution]);
      expect(model.complete).toBe(false);
    }
    const model = homeOverview({ supported: false, loading: false }, [session], workspace([]), []);
    expect(model.rows[0]?.kind).toBe('decision');
  });

  it('does not show undeclared package payloads or infer failure from display strings', () => {
    const model = homeOverview(
      { supported: true, loading: false, snapshot },
      [{ ...session, awaitingInput: false, activity: { label: 'possibly failed', attention: false } }],
      workspace([]),
      [],
    );
    expect(model.rows).toEqual([]);
    expect(model.total).toBe(0);
  });

  it.each([false, true])('lists a counted approval as a decision when dormant=%s', (dormant) => {
    const model = homeOverview(
      { supported: false, loading: false },
      [{ ...session, dormant, awaitingInput: dormant, pendingApprovalCount: 2 }],
      workspace([]),
      [],
    );
    expect(model.rows).toMatchObject([{ id: 'approval:a', kind: 'decision', detail: 'Waiting for approval · 2' }]);
  });

  it('does not surface stale dormant questions or activity without a durable approval', () => {
    const model = homeOverview(
      { supported: false, loading: false },
      [{ ...session, dormant: true }],
      workspace([]),
      [],
    );
    expect(model.rows).toEqual([]);
  });
});

describe('one Home over several computers', () => {
  const overview = (rows: HomeOverview['rows'], extra: Partial<HomeOverview> = {}): HomeOverview => ({
    rows,
    total: rows.length,
    summary: '',
    coverage: '1 of 1 sources checked',
    complete: true,
    working: [{ label: 'Sessions', running: 1, queued: 0 }],
    ...extra,
  });
  const row = (id: string, kind: HomeOverview['rows'][number]['kind'], sessionId?: string) => ({
    id,
    title: id,
    detail: '',
    kind,
    updatedAt: '2026-10-25T09:00:00Z',
    ...(sessionId ? { sessionId } : {}),
  });
  const qualify = (hostId: string, sessionId: string) => `${hostId}/${sessionId}`;

  it('keeps same-id rows from two computers apart, tags each and routes each to its own computer', () => {
    const merged = mergeHomeOverviews(
      [
        { hostId: 'a', label: 'MacBook Pro', online: true, overview: overview([row('input:s', 'attention', 's')]) },
        { hostId: 'b', label: 'Studio Mac', online: true, overview: overview([row('input:s', 'decision', 's')]) },
      ],
      qualify,
    );
    expect(merged.rows.map(({ id, sessionId, hostLabel }) => [id, sessionId, hostLabel])).toEqual([
      ['["b","input:s"]', 'b/s', 'Studio Mac'],
      ['["a","input:s"]', 'a/s', 'MacBook Pro'],
    ]);
    expect(merged.working).toEqual([{ label: 'Sessions', running: 2, queued: 0 }]);
    expect(merged.complete).toBe(true);
  });

  it('never reads as an all-clear while a computer is offline, and names it', () => {
    const merged = mergeHomeOverviews(
      [
        { hostId: 'a', label: 'MacBook Pro', online: true, overview: overview([]) },
        { hostId: 'b', label: 'Studio Mac', online: false, overview: overview([], { complete: false }) },
      ],
      qualify,
    );
    expect(merged.complete).toBe(false);
    expect(merged.summary).toBe('Here is what Po can see so far.');
    expect(merged.coverage).toBe('MacBook Pro checked · Studio Mac is offline, so its items are missing.');
  });

  it('separates approvals/questions from workflow items in summary and flags partial coverage', () => {
    const merged = mergeHomeOverviews(
      [
        {
          hostId: 'a',
          label: 'MacBook Pro',
          online: true,
          overview: overview([row('approval:s1', 'decision', 's1'), row('wf:1', 'paused', 'owner-1')]),
        },
        { hostId: 'b', label: 'Studio Mac', online: false, overview: overview([], { complete: false }) },
      ],
      qualify,
    );
    expect(merged.summary).toBe(
      '1 approval or question and 1 workflow item would like your eye, whenever you are ready. Some sources could not be fully checked.',
    );
  });
});

it('keeps autonomous blockers and objective risks out of personal attention including unpaged totals', () => {
  const sources = ['blockers', 'operational-health'];
  const model = homeOverview(
    {
      supported: true,
      loading: false,
      snapshot: {
        ...snapshot,
        sources: sources.map((source) => ({ source, coverage: 'ready', counts: { ...counts, blocked: 3 } })),
        items: sources.map((source) => ({ ...snapshot.items[0]!, source })),
      },
    },
    [],
    [],
    sources.map((source) => ({ ...contribution, data: { ...contribution.data, source } })),
  );
  expect(model.rows).toEqual([]);
  expect(model.total).toBe(0);
});

it('only supplies health facts to the contributing plugin on a successful read', () => {
  const source = 'operational-health';
  const read = {
    label: 'Mac',
    loading: false,
    contributions: [{ ...contribution, data: { ...contribution.data, source } }],
    snapshot: {
      ...snapshot,
      sources: [...snapshot.sources, { ...snapshot.sources[0]!, source }],
      items: [...snapshot.items, { ...snapshot.items[0]!, source }],
    },
  };
  expect(healthSnapshot(read, 'other')).toBeUndefined();
  expect(healthSnapshot({ ...read, error: 'offline' }, contribution.pluginId)).toBeUndefined();
  expect(healthSnapshot(read, contribution.pluginId)?.items.map((item) => item.source)).toEqual([source]);
});
