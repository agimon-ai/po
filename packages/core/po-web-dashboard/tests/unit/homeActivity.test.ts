import type { HomeSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { describe, expect, it } from 'vitest';

import type { SessionSummary } from '../../src/types/hub';
import {
  homeActivity,
  homeTime,
  pageOf,
  type HomeHostRead,
  type HomeSessionInput,
} from '../../src/web/lib/homeActivity';
import type { InstalledHomeContribution } from '../../src/web/lib/pluginRegistry';

const NOW = new Date(2026, 10, 12, 10, 0).getTime();
const at = (hour: number, minute: number, day = 12) => new Date(2026, 10, day, hour, minute).toISOString();

function session(id: string, overrides: Partial<SessionSummary> = {}): HomeSessionInput {
  return {
    id,
    entry: {
      attach: 'attached',
      summary: {
        id,
        name: id,
        cwd: '/repo',
        createdAt: at(8, 0),
        updatedAt: at(9, 0),
        phase: 'idle',
        phaseSince: at(9, 0),
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: true,
        awaitingInput: false,
        profile: { name: 'ponytail', displayName: 'Ponytail' },
        git: { branch: 'main', dirty: true },
        ...overrides,
      } as SessionSummary,
    },
  };
}

const tasks: InstalledHomeContribution = {
  pluginId: 'tasks',
  id: 'home',
  order: 0,
  data: { version: 1, label: 'Tasks', source: 'task_graph', destination: 'tasks' },
  mount: { scope: 'host' },
};
const workflows: InstalledHomeContribution = {
  ...tasks,
  pluginId: 'workflows',
  data: { version: 1, label: 'Workflows', source: 'workflow_runs', destination: 'workflows' },
};

function snapshot(overrides: Partial<HomeSnapshot> = {}): HomeSnapshot {
  return {
    version: 1,
    observedAt: at(9, 59),
    sources: [
      { source: 'task_graph', coverage: 'ready' },
      { source: 'workflow_runs', coverage: 'ready' },
    ],
    items: [],
    total: 0,
    counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
    ...overrides,
  };
}

const host = (read: Partial<HomeHostRead> = {}): HomeHostRead => ({
  label: 'This host',
  loading: false,
  snapshot: snapshot(),
  contributions: [tasks, workflows],
  ...read,
});

describe('homeActivity', () => {
  it('shows only the published Team work beside tasks and workflows in Today', () => {
    const now = new Date(2026, 10, 12, 10).getTime();
    const result = homeActivity({
      now,
      showEarlier: false,
      sessions: [],
      hosts: [
        {
          label: 'This computer',
          loading: false,
          contributions: [
            {
              pluginId: 'team',
              id: 'home',
              order: 0,
              mount: { scope: 'host' },
              data: { version: 1, label: 'Team', source: 'subagent_runs', destination: 'agents' },
            },
            {
              pluginId: 'tasks',
              id: 'home',
              order: 1,
              mount: { scope: 'host' },
              data: { version: 1, label: 'Tasks', source: 'task_graph', destination: 'tasks' },
            },
            {
              pluginId: 'workflows',
              id: 'home',
              order: 2,
              mount: { scope: 'host' },
              data: { version: 1, label: 'Workflows', source: 'workflow_runs', destination: 'workflows' },
            },
          ],
          snapshot: {
            version: 1,
            observedAt: new Date(now).toISOString(),
            sources: [{ source: 'subagent_runs', coverage: 'ready' }],
            total: 1,
            counts: { decision: 0, failure: 0, blocked: 0, running: 1, queued: 0, paused: 0, completed: 2 },
            items: [
              {
                id: 'w',
                sessionId: 'parent',
                title: 'Deploy',
                kind: 'running',
                source: 'workflow_runs',
                updatedAt: new Date(now - 60000).toISOString(),
              },
            ],
            recent: [
              {
                id: 'm',
                sessionId: 'parent',
                title: 'Manual review',
                kind: 'completed',
                source: 'subagent_runs',
                updatedAt: new Date(now - 120000).toISOString(),
              },
              {
                id: 't',
                sessionId: 'parent',
                title: 'Notes',
                kind: 'completed',
                source: 'task_graph',
                updatedAt: new Date(now - 180000).toISOString(),
              },
            ],
          },
        },
      ],
    });
    expect(result.activity.map((row) => [row.name, row.at])).toEqual([
      ['Deploy', '09:59'],
      ['Manual review', '09:58'],
      ['Notes', '09:57'],
    ]);
    expect(result.summary).toBe('Po finished 2 things today. Nothing needs you right now.');
  });

  it('lists today newest first with rail copy, and keeps older rows behind Show earlier', () => {
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [
        // Resent after it settled: the row keeps the time it settled.
        session('ios', { updatedAt: at(9, 58), lastSettledAt: at(9, 54) }),
        session('desktop', { updatedAt: at(9, 51), phase: 'turn', phaseSince: at(9, 51) }),
        session('old', { updatedAt: at(15, 0, 10), lastSettledAt: at(15, 0, 10) }),
      ],
      hosts: [
        host({
          snapshot: snapshot({
            recent: [
              {
                id: 't1',
                kind: 'completed',
                title: 'Release notes',
                updatedAt: at(9, 40),
                sessionId: 'ios',
                source: 'task_graph',
              },
            ],
          }),
        }),
      ],
    });
    expect(model.activity.map((row) => [row.at, row.name, row.outcome])).toEqual([
      ['09:54', 'ios', 'Done'],
      ['09:51', 'desktop', 'Running · 9m'],
      ['09:40', 'Release notes', 'Finished'],
    ]);
    expect(model.activity[0]).toMatchObject({ actor: { name: 'Ponytail' }, branch: 'main', tone: 'green' });
    expect(model.activity[2]).toMatchObject({ source: 'Tasks', target: { sessionId: 'ios', destination: 'tasks' } });
    expect(model.earlier).toBe(true);
    const all = homeActivity({
      now: NOW,
      showEarlier: true,
      sessions: [session('old', { updatedAt: at(15, 0, 10) })],
      hosts: [],
    });
    expect(all.activity[0]?.at).toBe(homeTime(Date.parse(at(15, 0, 10)), NOW));
    expect(all.earlier).toBe(false);
  });

  it('asks only what the person can answer: questions, then a failed setup', () => {
    const item = (id: string, kind: 'failure' | 'blocked' | 'paused' | 'decision', title: string) => ({
      id,
      kind,
      title,
      updatedAt: at(9, 30),
      sessionId: 'polo',
      source: 'workflow_runs',
    });
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [
        session('polo', { lastSettledAt: at(9, 50) }),
        session('asking', { awaitingInput: true, updatedAt: at(9, 46) }),
        session('approving', { pendingApprovalCount: 2, updatedAt: at(15, 0, 10) }),
        session('watching', { activity: { label: 'workflow failed · deploy', attention: true } }),
        session('setup', {
          pendingSetups: [{ id: 'p', name: 'billing-fix', createdAt: at(7, 0), status: 'failed' }],
        }),
        session('stopped', { dormant: true, awaitingInput: true }),
      ],
      hosts: [
        host({
          snapshot: snapshot({
            items: [
              { ...item('w1', 'failure', 'Preview deploy'), detail: 'Test step failed' },
              item('w2', 'blocked', 'Nightly build'),
              item('w3', 'paused', 'Import'),
              item('w4', 'decision', 'Pick a region'),
            ],
            total: 4,
          }),
        }),
      ],
    });
    expect(model.waiting.map((row) => [row.name, row.detail, row.failed ?? false, row.waited])).toEqual([
      ['asking', 'Waiting for your input', false, '14m'],
      ['Pick a region', 'Workflows · Waiting for your answer', false, '30m'],
      ['billing-fix', 'Session setup failed', true, '3h 00m'],
    ]);
    // A failed, blocked or paused item is Po's work: it stays in Today.
    expect(
      model.activity.filter((row) => row.source === 'Workflows').map((row) => [row.name, row.outcome, row.tone]),
    ).toEqual([
      ['Preview deploy', 'Failed: Test step failed', 'red'],
      ['Nightly build', 'Blocked', 'yellow'],
      ['Import', 'Paused', 'yellow'],
      ['Pick a region', 'Waiting for your answer', 'magenta'],
    ]);
    // Approvals have their own card: counted, never listed, and their session stays in Today however old.
    expect(model.activity.at(-1)).toMatchObject({ name: 'approving', outcome: 'Waiting for approval · 2' });
    expect(model.summary).toBe(
      'Po finished one thing today. 2 approvals, 3 questions and 3 workflow items would like your eye, whenever you are ready.',
    );
  });

  it('pages rows, and shows the last page when rows shrink under it', () => {
    expect(pageOf([1, 2, 3, 4, 5, 6, 7], 1, 5)).toEqual({ page: 1, pages: 2, first: 5, shown: [6, 7] });
    expect(pageOf([1, 2], 3, 5)).toEqual({ page: 0, pages: 1, first: 0, shown: [1, 2] });
    expect(pageOf([], 0, 5)).toEqual({ page: 0, pages: 1, first: 0, shown: [] });
  });

  it('reads calm when nothing waits, and invites a first session when there is nothing at all', () => {
    expect(
      homeActivity({
        now: NOW,
        showEarlier: false,
        sessions: [session('fresh', { everPrompted: false })],
        hosts: [host()],
      }).summary,
    ).toBe('Po has things in hand. Nothing needs you right now.');
    const empty = homeActivity({ now: NOW, showEarlier: false, sessions: [], hosts: [host()] });
    expect(empty.summary).toBe('Start a session and Po will keep track of it here.');
    expect(empty.activity).toEqual([]);
  });

  it('says which sources were checked, and which could not be read', () => {
    const checked = (hosts: HomeHostRead[]) =>
      homeActivity({ now: NOW, showEarlier: false, sessions: [], hosts }).coverage;
    expect(checked([host()])).toBe('Each item shows its latest state. Checked 2 of 2 sources on this host at 09:59.');
    expect(
      checked([
        host({
          snapshot: snapshot({
            sources: [
              { source: 'task_graph', coverage: 'ready' },
              { source: 'workflow_runs', coverage: 'partial' },
            ],
          }),
        }),
      ]),
    ).toContain('Checked 1 of 2 sources on this host at 09:59. Workflows could not be read.');
    expect(checked([host({ snapshot: undefined, loading: true })])).toContain('Checking Tasks and Workflows.');
    expect(checked([host({ snapshot: undefined, error: 'offline' })])).toContain(
      'Tasks and Workflows could not be read.',
    );
    expect(checked([host({ contributions: [] })])).toBe('Each item shows its latest state.');
  });

  it('shows only items a contribution on that host declares', () => {
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [],
      hosts: [
        host({
          contributions: [tasks],
          snapshot: snapshot({
            recent: [
              {
                id: 'r',
                kind: 'running',
                title: 'Unadmitted run',
                updatedAt: at(9, 0),
                sessionId: 's',
                source: 'workflow_runs',
              },
            ],
          }),
        }),
      ],
    });
    expect(model.activity).toEqual([]);
  });

  it('names the computer on every row only while more than one is read, and says where one host checked', () => {
    const mac = '11111111-1111-1111-1111-111111111111';
    const studio = '22222222-2222-2222-2222-222222222222';
    const item = {
      id: 'f',
      kind: 'decision' as const,
      title: 'Nightly build',
      updatedAt: at(9, 30),
      source: 'workflow_runs',
    };
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [session(`${mac}/notes`, { awaitingInput: true })],
      hosts: [
        host({ hostId: mac, label: 'MacBook Pro' }),
        host({
          hostId: studio,
          label: 'Studio Mac',
          snapshot: snapshot({ items: [{ ...item, sessionId: `${studio}/s` }] }),
        }),
      ],
    });
    expect(model.waiting.map((row) => [row.name, row.host])).toEqual([
      ['Nightly build', 'Studio Mac'],
      [`${mac}/notes`, 'MacBook Pro'],
    ]);
    expect(model.activity.every((row) => row.host !== undefined)).toBe(true);
    const one = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [session('notes', { awaitingInput: true })],
      hosts: [host()],
      place: 'on this computer',
    });
    expect(one.waiting[0]?.host).toBeUndefined();
    expect(one.coverage).toContain('sources on this computer at 09:59.');
  });

  it('retains parked workflow + dormant pending-approval step across midnight with unit-labeled counts, blue paused owner, and partial coverage headline', () => {
    const yesterday = new Date(2026, 3, 2, 23, 50).toISOString();
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [
        session('owner', {
          updatedAt: at(9, 45),
          phase: 'idle',
          backgroundWorkActive: false,
          activity: { label: 'workflow paused', tone: 'paused' },
        }),
        session('dormant-step', {
          updatedAt: yesterday,
          dormant: true,
          pendingApprovalCount: 2,
        }),
      ],
      hosts: [
        host({
          snapshot: snapshot({
            sources: [
              { source: 'task_graph', coverage: 'ready' },
              { source: 'workflow_runs', coverage: 'partial' },
            ],
            items: [
              {
                id: 'wf-parked',
                kind: 'paused',
                title: 'Release pipeline',
                detail: 'approval needed',
                updatedAt: yesterday,
                source: 'workflow_runs',
                sessionId: 'owner',
              },
            ],
            total: 1,
          }),
        }),
      ],
    });
    expect(model.activity.find((row) => row.id === 'session:dormant-step')).toMatchObject({
      tone: 'magenta',
    });
    expect(model.activity.find((row) => row.id === 'session:owner')).toMatchObject({
      tone: 'blue',
    });
    expect(model.activity.find((row) => row.name === 'Release pipeline')).toMatchObject({
      outcome: 'Paused: approval needed',
      tone: 'yellow',
    });
    expect(model.summary).toBe(
      'Po has things in hand. 2 approvals and 1 workflow item would like your eye, whenever you are ready. Some sources could not be fully checked.',
    );
  });

  it('surfaces per-source pendingAsks with magenta tone and Needs you copy for idle, busy, dormant and running workflow', () => {
    const workflow = { label: 'workflow · build', tone: 'running' as const };
    const yesterday = at(15, 0, 10);
    const model = homeActivity({
      now: NOW,
      showEarlier: false,
      sessions: [
        session('idle-ask', { pendingAsks: { review: 1 }, activity: workflow, updatedAt: yesterday }),
        session('busy-ask', { phase: 'turn', pendingAsks: { review: 1 }, activity: workflow }),
        session('dormant-ask', { dormant: true, pendingAsks: { review: 1 }, activity: workflow, updatedAt: yesterday }),
      ],
      hosts: [host()],
    });
    for (const id of ['idle-ask', 'busy-ask', 'dormant-ask']) {
      expect(model.activity.find((row) => row.id === `session:${id}`)).toMatchObject({
        tone: 'magenta',
        outcome: 'Needs you',
      });
    }
    expect(model.summary).toContain('3 items would like your eye');
  });
});

it('uses only admitted operational counts, without duplicating linked decisions or refused sessions', () => {
  const contributions = ['blockers', 'operational-health'].map((source) => ({
    ...tasks,
    data: { ...tasks.data, source },
  }));
  const counts = { ...snapshot().counts, blocked: 1, failure: 1 };
  const read = host({
    contributions,
    snapshot: snapshot({
      sources: [
        ...contributions.map(({ data }) => ({ source: data.source, coverage: 'ready' as const, counts })),
        { source: 'hidden', coverage: 'partial' },
      ],
      items: [
        { source: 'blockers', sessionId: 'a', id: 'linked', kind: 'decision', title: 'Duplicate', updatedAt: at(9, 0) },
      ],
    }),
  });
  const denied = session('private', { pendingApprovalCount: 9 });
  denied.entry.attach = 'refused';
  const input = {
    now: NOW,
    showEarlier: false,
    sessions: [session('a', { pendingApprovalCount: 1 }), denied],
    hosts: [read],
  };
  const result = homeActivity(input);
  expect(result.summary).toBe('0 completed · 1 blocked · 1 needs you · 1 objective at risk');
  expect(result.coverage).toContain('2 of 2 sources checked');
  expect(result.activity.map((row) => row.name)).toEqual(['a']);
  expect(result.waiting).toEqual([]);
  expect(homeActivity({ ...input, hosts: [{ ...read, error: 'denied' }] }).coverage).toContain('Coverage unavailable');
  expect(
    homeActivity({
      ...input,
      hosts: [{ ...read, snapshot: snapshot({ sources: [{ source: 'blockers', coverage: 'ready', counts }] }) }],
    }).coverage,
  ).toContain('Partial coverage');
});
