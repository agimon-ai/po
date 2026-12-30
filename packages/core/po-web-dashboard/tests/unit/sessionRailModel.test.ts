import {
  COORDINATOR_SESSION_PROVENANCE,
  VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionSummary } from '../../src/types/hub';
import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import {
  activityWaitingCount,
  nodeTeamActivity,
  teammateSessions,
  buildPinnedRailSessions,
  buildRailWorkspaces,
  coordinatorHostTargets,
  isRegularSessionPinnable,
  isSessionPinnable,
  LEGACY_WORKSPACE_ID,
  liveSessionOptions,
  pendingSetupView,
  railSessionStatus,
  railShortcutOrder,
  reuseRailWorkspaces,
  type SessionRailModelInput,
  workspaceName,
  sessionMoveTarget,
  sessionSetupActionFor,
} from '../../src/web/lib/sessionRailModel';
import {
  applySessionsSnapshot,
  applySessionUpsert,
  resetSessions,
  railParentIds,
  railViaWorkflowStepIds,
  sessionsStore,
  setActiveSession,
} from '../../src/web/stores/sessionsStore';
import { dropSessionStore, sessionPortraits, sessionStoreFor } from '../../src/web/stores/sessionStore';
import { applyWorkspacesSnapshot, resetWorkspaces, workspacesStore } from '../../src/web/stores/workspacesStore';

it('keeps home coordinator targets independent per host, including a Worker-only default', () => {
  const hostId = '11111111-1111-1111-1111-111111111111';
  const home = {
    id: 'home',
    kind: 'session' as const,
    name: 'Home',
    root: '/',
    available: true,
    legacy: false,
    sessions: [railSession({ id: 'home-coordinator', coordinator: true })],
  };
  const cloud = { ...home, id: `${hostId}/workspace`, kind: undefined };
  expect(coordinatorHostTargets([home, cloud], undefined, { [hostId]: 'Po Cloud' })).toEqual([
    { label: 'This computer', coordinated: true },
    { hostId, label: 'Po Cloud', coordinated: false },
  ]);
  expect(coordinatorHostTargets([{ ...home, id: `${hostId}/home` }], hostId, { [hostId]: 'This Worker' })).toEqual([
    { hostId, label: 'This Worker', coordinated: true },
  ]);
});

const NOW = Date.parse('2026-08-24T00:10:00.000Z');

it("lists the default host's sessions as the page's own when the page has only a remote host", () => {
  const hostId = '11111111-1111-1111-1111-111111111111';
  const id = `${hostId}/s1`;
  const sessions = {
    order: [id],
    byId: { [id]: { summary: summary(id, '2026-08-24T00:00:00.000Z'), attach: 'attached' as const } },
  };
  expect(liveSessionOptions(sessions, {}, null, undefined, NOW)).toEqual([]);
  setDefaultHostId(hostId);
  try {
    expect(liveSessionOptions(sessions, {}, null, undefined, NOW).map((option) => option.id)).toEqual([id]);
  } finally {
    setDefaultHostId(undefined);
  }
});

function summary(id: string, createdAt: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    name: id,
    cwd: `/Users/dev/workspace/${id}`,
    createdAt,
    updatedAt: createdAt,
    phase: 'idle',
    phaseSince: createdAt,
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    ...overrides,
  };
}

/** The model built from the real stores, the way the rail hook builds it. */
function model(overrides: Partial<SessionRailModelInput> = {}) {
  const sessions = sessionsStore.state;
  const workspaces = workspacesStore.state;
  return buildRailWorkspaces({
    order: sessions.order,
    byId: sessions.byId,
    activeId: sessions.activeId,
    workspaceOrder: workspaces.order,
    workspacesById: workspaces.byId,
    nested: railParentIds(sessions.byId, sessions.order),
    now: NOW,
    restarts: {},
    avatarUrls: {},
    ...overrides,
  });
}

function session(id: string, overrides: Partial<SessionRailModelInput> = {}) {
  const found = model(overrides)
    .flatMap((workspace) => workspace.sessions)
    .find((candidate) => candidate.id === id);
  expect(found).toBeDefined();
  return found!;
}

beforeEach(() => {
  resetSessions();
  resetWorkspaces();
});

describe('rail workspaces', () => {
  it.each([
    { label: 'ordinary', workspace: {}, session: {}, eligible: true, add: true },
    { label: 'unavailable', workspace: { available: false }, session: {}, eligible: false, add: false },
    { label: 'sandboxed', workspace: { sandbox: 'sandbox' }, session: {}, eligible: false, add: false },
    {
      label: 'Home',
      workspace: { kind: 'session' as const, available: false },
      session: {},
      eligible: true,
      add: false,
    },
    { label: 'nested', workspace: {}, session: { parentSessionId: 'parent' }, eligible: false, add: true },
    { label: 'worktree', workspace: {}, session: { sessionProvenance: 'worktree' }, eligible: false, add: true },
    {
      label: 'workflow',
      workspace: {},
      session: { sessionProvenance: 'workflow-session' },
      eligible: false,
      add: true,
    },
    {
      label: 'coordinator',
      workspace: {},
      session: { sessionProvenance: COORDINATOR_SESSION_PROVENANCE },
      eligible: true,
      add: false,
    },
    {
      label: 'dormant coordinator',
      workspace: {},
      session: { sessionProvenance: COORDINATOR_SESSION_PROVENANCE, dormant: true },
      eligible: true,
      add: false,
    },
  ])('computes coordinator hints for $label', ({ workspace, session: overrides, eligible, add }) => {
    applyWorkspacesSnapshot({ workspaces: [{ id: 'one', root: '/one', available: true, ...workspace }] });
    applySessionsSnapshot({
      sessions: [summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one', ...overrides })],
    });
    expect(model()[0]).toMatchObject({ canAddCoordinator: add, sessions: [{ coordinatorEligible: eligible }] });
  });

  it('refuses coordinator hints for legacy and visually flat child sessions', () => {
    applyWorkspacesSnapshot({ workspaces: [{ id: 'one', root: '/one' }] });
    applySessionsSnapshot({
      sessions: [
        summary('legacy', '2026-08-24T00:00:10.000Z'),
        summary('child', '2026-08-24T00:00:20.000Z', { workspaceId: 'one', parentSessionId: 'missing-parent' }),
      ],
    });
    expect(session('child')).toMatchObject({ nested: false, coordinatorEligible: false });
    expect(model().at(-1)).toMatchObject({
      legacy: true,
      canAddCoordinator: false,
      sessions: [{ coordinatorEligible: false }],
    });
  });

  it('keeps coordinator presence scoped to qualified workspace ids, including filtered coordinators', () => {
    const a = '11111111-1111-1111-1111-111111111111/workspace';
    const b = '22222222-2222-2222-2222-222222222222/workspace';
    applyWorkspacesSnapshot({
      workspaces: [
        { id: a, root: '/one' },
        { id: b, root: '/two' },
      ],
    });
    applySessionsSnapshot({
      sessions: [
        summary('guide', '2026-08-24T00:00:10.000Z', {
          workspaceId: a,
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
          dormant: true,
        }),
      ],
    });
    expect(model({ order: [] }).map(({ id, canAddCoordinator }) => [id, canAddCoordinator])).toEqual([
      [a, false],
      [b, true],
    ]);
  });

  it('updates coordinator hints and sibling move destinations when a workspace becomes unavailable', () => {
    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'one', root: '/one' },
        { id: 'two', root: '/two' },
      ],
    });
    applySessionsSnapshot({
      sessions: [
        summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' }),
        summary('b', '2026-08-24T00:00:20.000Z', { workspaceId: 'two' }),
      ],
    });
    const before = model();
    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'one', root: '/one', available: false },
        { id: 'two', root: '/two' },
      ],
    });
    const after = reuseRailWorkspaces(before, model());
    expect(after[0]).not.toBe(before[0]);
    expect(after[0]?.sessions[0]).toMatchObject({ coordinatorEligible: false });
    expect(after[1]?.sessions[0]?.move?.destinations).toEqual([]);
    expect(before[1]?.sessions[0]?.move?.destinations).toEqual([{ id: 'one', name: 'one', root: '/one' }]);
  });

  it('keeps admitted workspaces without sessions and names them by chosen name or folder', () => {
    applyWorkspacesSnapshot({
      type: 'workspaces_snapshot',
      workspaces: [
        { id: 'one', root: '/Users/dev/workspace/one/', available: true },
        { id: 'notes', root: '/Users/dev/.po/workspace/notes', name: 'My notes', available: false },
      ],
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' })],
    });

    expect(
      model().map(({ id, name, available, sessions }) => ({ id, name, available, count: sessions.length })),
    ).toEqual([
      { id: 'one', name: 'one', available: true, count: 1 },
      { id: 'notes', name: 'My notes', available: false, count: 0 },
    ]);
    expect(workspaceName({ root: '/' })).toBe('/');
  });

  it('puts classified session scopes first without legacy fallback and keeps the global ordinals', () => {
    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'project', root: '/project', available: true },
        { id: 'internal', root: '/server/general', kind: 'session', available: false },
        { id: 'empty-internal', root: '/server/empty', kind: 'session' },
      ],
    });
    applySessionsSnapshot({
      sessions: [
        summary('project-session', '2026-08-24T00:00:10.000Z', { workspaceId: 'project' }),
        summary('general', '2026-08-24T00:00:20.000Z', { workspaceId: 'internal', dormant: true }),
        summary('legacy', '2026-08-24T00:00:30.000Z'),
      ],
    });
    const groups = model();
    expect(groups.map(({ id }) => id)).toEqual(['internal', 'project', LEGACY_WORKSPACE_ID]);
    expect(groups[0]).toMatchObject({ kind: 'session', available: false, legacy: false });
    expect(groups[0]?.sessions.map(({ id, ordinal }) => ({ id, ordinal }))).toEqual([{ id: 'general', ordinal: 2 }]);
    expect(groups[1]?.sessions[0]?.ordinal).toBe(1);
    expect(workspacesStore.state.byId.internal?.kind).toBe('session');
    expect(workspacesStore.state.byId['empty-internal']).toBeDefined();
  });

  it('tracks wakeable jobs across idle, active, handoff and finished snapshots', () => {
    const done = summary('build', new Date(NOW - 600000).toISOString(), {
      everPrompted: true,
      backgroundWorkActive: false,
    });
    const test = { name: 'Test', since: NOW - 60000 };
    const busy = {
      ...done,
      backgroundWorkActive: true,
      backgroundJobs: [test, { name: 'Build', since: NOW - 240000 }],
    };
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [busy] });
    expect(session('build')).toMatchObject({
      running: false,
      status: 'background · 4m',
      backgroundJobs: ['Test', 'Build'],
      clock: { label: 'background', since: NOW - 240000 },
    });
    applySessionUpsert({ session: { ...busy, phase: 'turn' } });
    expect(session('build')).toMatchObject({ running: true, status: 'running · 10m' });
    expect(session('build').backgroundJobs).toBeUndefined();
    applySessionUpsert({ session: { ...busy, backgroundWorkActive: false, backgroundJobs: [test] } });
    expect(session('build')).toMatchObject({ running: false, status: 'background · 1m', backgroundJobs: ['Test'] });
    applySessionUpsert({ session: { ...busy, backgroundJobs: [] } });
    expect(session('build').status).toBe('done');
    applySessionUpsert({ session: done });
    expect(session('build').backgroundJobs).toBeUndefined();
    expect(session('build').clock).toBeUndefined();
  });

  it('gives a single-session surface the same status and clock as the card', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('run', '2026-08-24T00:00:10.000Z', { phase: 'turn', everPrompted: true }),
        summary('done', '2026-08-24T00:00:20.000Z', { everPrompted: true, lastSettledAt: '2026-08-24T00:05:00.000Z' }),
      ],
    });

    for (const id of ['run', 'done']) {
      const { status, clock, running } = session(id);
      expect(railSessionStatus(sessionsStore.state.byId[id]!, NOW)).toEqual({
        status,
        ...(clock ? { clock } : {}),
        running,
      });
    }
    expect(session('run').clock).toBeDefined();
  });

  it("keeps every session and workspace another session's push left unchanged as the same object", () => {
    applyWorkspacesSnapshot({
      type: 'workspaces_snapshot',
      workspaces: [
        { id: 'one', root: '/Users/dev/workspace/one', available: true },
        { id: 'two', root: '/Users/dev/workspace/two', available: true },
      ],
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' }),
        summary('b', '2026-08-24T00:00:20.000Z', { workspaceId: 'one' }),
        summary('c', '2026-08-24T00:00:30.000Z', { workspaceId: 'two' }),
      ],
    });
    const before = model();
    applySessionUpsert({
      type: 'session_upsert',
      session: summary('b', '2026-08-24T00:00:20.000Z', { workspaceId: 'one', phase: 'turn', everPrompted: true }),
    });
    const after = reuseRailWorkspaces(before, model());

    const [one, two] = after;
    expect(two).toBe(before[1]);
    expect(one).not.toBe(before[0]);
    expect(one!.sessions[0]).toBe(before[0]!.sessions[0]);
    expect(one!.sessions[1]).not.toBe(before[0]!.sessions[1]);
    expect(one!.sessions[1]!.status).toMatch(/^running/u);
    expect(reuseRailWorkspaces(after, model())).toEqual(after);
    expect(reuseRailWorkspaces(after, model())[0]).toBe(one);
  });

  it('keeps the global ordinal across groups and puts ungrouped sessions in a trailing legacy group', () => {
    applyWorkspacesSnapshot({
      type: 'workspaces_snapshot',
      workspaces: [
        { id: 'one', root: '/one', available: true },
        { id: 'two', root: '/two', available: true },
      ],
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' }),
        summary('b', '2026-08-24T00:00:20.000Z', { workspaceId: 'two' }),
        summary('loose', '2026-08-24T00:00:30.000Z'),
      ],
    });

    const workspaces = model();
    expect(workspaces.map((workspace) => workspace.id)).toEqual(['one', 'two', LEGACY_WORKSPACE_ID]);
    expect(workspaces.at(-1)).toMatchObject({ legacy: true, available: false, name: 'loose' });
    expect(session('a').ordinal).toBe(1);
    expect(session('b').ordinal).toBe(2);
    expect(session('loose').ordinal).toBe(3);
  });

  it('keeps a child whose parent is in another workspace flat in its own group', () => {
    applyWorkspacesSnapshot({
      type: 'workspaces_snapshot',
      workspaces: [
        { id: 'one', root: '/one', available: true },
        { id: 'two', root: '/two', available: true },
      ],
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('parent', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' }),
        summary('child', '2026-08-24T00:00:30.000Z', {
          workspaceId: 'two',
          parentSessionId: 'parent',
          sessionProvenance: 'worktree',
        }),
      ],
    });

    expect(model()[1]!.sessions.map((entry) => entry.id)).toEqual(['child']);
    expect(session('child')).toMatchObject({ nested: false });
    expect(session('child')).not.toHaveProperty('provenance');
  });

  it('keeps the Voice orchestrator internal without losing history or keyboard ordinals', () => {
    applyWorkspacesSnapshot({
      type: 'workspaces_snapshot',
      workspaces: [
        { id: 'one', root: '/one', available: true },
        { id: 'voice', root: '/voice', name: 'Voice', available: true },
      ],
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('a', '2026-08-24T00:00:10.000Z', { workspaceId: 'one' }),
        summary('voice', '2026-08-24T00:00:20.000Z', {
          workspaceId: 'voice',
          sessionProvenance: VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
        }),
      ],
    });

    expect(model().map((workspace) => workspace.id)).toEqual(['one']);
    expect(session('a').ordinal).toBe(1);
    expect(sessionsStore.state.order).toEqual(['a']);
    expect(sessionsStore.state.byId.voice).toBeDefined();
    applySessionUpsert({
      type: 'session_upsert',
      session: summary('normal', '2026-08-24T00:00:30.000Z', { workspaceId: 'voice' }),
    });
    expect(model().map((workspace) => workspace.id)).toEqual(['one', 'voice']);
  });

  describe('shared workspace branch', () => {
    const main = { branch: 'main', dirty: true };
    const workspaceGit = (sessions: Partial<SessionSummary>[], kind?: 'session') => {
      applyWorkspacesSnapshot({
        workspaces: [{ id: 'one', root: '/one', available: true, ...(kind ? { kind } : {}) }],
      });
      applySessionsSnapshot({
        sessions: sessions.map((overrides, index) =>
          summary(`s${index}`, `2026-08-24T00:00:0${index}.000Z`, { workspaceId: 'one', ...overrides }),
        ),
      });
      return model()[0]?.git;
    };

    it('shows the branch once when every top-level session matches', () => {
      expect(workspaceGit([{ git: main }, { git: main }])).toEqual(main);
    });

    it('keeps the shared branch while modified reports converge', () => {
      const clean = { branch: 'main', dirty: false };
      expect(workspaceGit([{ git: main }, { git: clean }])).toEqual(main);
      expect(workspaceGit([{ git: clean }, { git: main }])).toEqual(main);
      expect(workspaceGit([{ git: clean }, { git: clean }])).toEqual(clean);
    });

    it.each([
      ['branches differ', [{ git: main }, { git: { branch: 'feature', dirty: true } }]],
      ['one has no git', [{ git: main }, { git: main }, {}]],
      ['a single session', [{ git: main }]],
    ])('keeps no summary when %s', (_name, sessions) => {
      expect(workspaceGit(sessions)).toBeUndefined();
    });

    it('ignores a nested session that differs', () => {
      expect(
        workspaceGit([
          { git: main },
          { git: { branch: 'feature', dirty: false }, parentSessionId: 's0', sessionProvenance: 'worktree' },
          { git: main },
        ]),
      ).toEqual(main);
    });

    it('skips a session scope, which has no header', () => {
      expect(workspaceGit([{ git: main }, { git: main }], 'session')).toBeUndefined();
    });
  });
});

describe('rail session cards', () => {
  it('nests a child right after its parent with the next ordinal and its provenance', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('parent', '2026-08-24T00:00:10.000Z'),
        summary('orphan', '2026-08-24T00:00:15.000Z', { parentSessionId: 'gone', sessionProvenance: 'worktree' }),
        summary('child', '2026-08-24T00:00:20.000Z', { parentSessionId: 'parent', sessionProvenance: 'worktree' }),
      ],
    });

    const ids = model()[0]!.sessions.map((entry) => entry.id);
    expect(ids.indexOf('child')).toBe(ids.indexOf('parent') + 1);
    expect(session('child')).toMatchObject({
      nested: true,
      provenance: 'worktree',
      ordinal: session('parent').ordinal + 1,
    });
    expect(session('parent').nested).toBe(false);
    expect(session('orphan')).toMatchObject({ nested: false });
    expect(session('orphan')).not.toHaveProperty('provenance');
  });

  it('nests a running workflow step under its workflow without taking a digit', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('flow', '2026-08-24T00:00:10.000Z'),
        summary('step', '2026-08-24T00:00:20.000Z', { parentSessionId: 'flow', sessionProvenance: 'workflow' }),
        summary('later', '2026-08-24T00:00:30.000Z'),
      ],
    });

    expect(session('step')).toMatchObject({ nested: true, parentId: 'flow', provenance: 'workflow', ordinal: 0 });
    expect(session('later').ordinal).toBe(session('flow').ordinal + 1);
    expect(railShortcutOrder(sessionsStore.state.order, sessionsStore.state.byId)).toEqual(['flow', 'later']);
  });

  it('uses the session settings portrait for Po even when the rail has no icon metadata', () => {
    const id = 'home-po';
    const icon = 'data:image/png;base64,iVBORw0KGgo=';
    const identity = { profile: 'po', name: 'Po', icon };
    const row = summary(id, '2026-08-24T00:00:10.000Z', {
      name: 'Po',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    applySessionsSnapshot({ sessions: [row, { ...row, id: 'other' }] });
    const store = sessionStoreFor(id);
    const options = () => ({ activeId: id, portraits: sessionPortraits.state });
    try {
      store.setState((state) => ({ ...state, profileIdentity: identity, profileIdentityKnown: true }));
      expect(session(id, options()).profile).toBeUndefined();
      store.setState((state) => ({ ...state, statuses: { 'po-profile': 'po' } }));
      expect(session(id, options()).profile?.avatarUrl).toBe(icon);
      expect(session('other', options()).profile).toBeUndefined();
      applySessionUpsert({ session: { ...row, profile: { name: 'po' } } });
      expect(session(id, { ...options(), activeId: 'other' }).profile?.avatarUrl).toBe(icon);
      expect(session(id, { ...options(), avatarUrls: { [id]: 'blob:current' } }).profile?.avatarUrl).toBe(
        'blob:current',
      );
      applySessionUpsert({ session: { ...row, profile: { name: 'different' } } });
      expect(session(id, options()).profile?.avatarUrl).toBeUndefined();
      applySessionUpsert({ session: { ...row, profile: { name: 'po' }, dormant: true } });
      expect(session(id, options()).profile?.avatarUrl).toBeUndefined();
      store.setState((state) => ({ ...state, statuses: { 'po-profile': '' } }));
      expect(sessionPortraits.state.has(id)).toBe(false);
      store.setState((state) => ({
        ...state,
        statuses: { 'po-profile': 'po' },
        profileIdentity: { ...identity, icon: 'https://invalid.example/avatar.png' },
      }));
      expect(sessionPortraits.state.has(id)).toBe(false);
      store.setState((state) => ({ ...state, profileIdentity: identity }));
      expect(sessionPortraits.state.has(id)).toBe(true);
    } finally {
      dropSessionStore(id);
    }
    expect(sessionPortraits.state.has(id)).toBe(false);
  });

  it('carries the branch and profile, with initials and the loaded avatar', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('a', '2026-08-24T00:00:10.000Z', {
          git: { branch: 'main', dirty: true },
          profile: { name: 'ponytail', displayName: 'Pony Tail', iconVersion: 'abc' },
        }),
        summary('b', '2026-08-24T00:00:20.000Z', { profile: { name: 'reviewer' } }),
        summary('c', '2026-08-24T00:00:30.000Z'),
      ],
    });

    expect(session('a', { avatarUrls: { a: 'blob:avatar' } })).toMatchObject({
      git: { branch: 'main', dirty: true },
      profile: { name: 'ponytail', label: 'Pony Tail', initials: 'PT', avatarUrl: 'blob:avatar' },
    });
    expect(session('b').profile).toEqual({ name: 'reviewer', label: 'reviewer', initials: 'RE' });
    expect(session('c')).not.toHaveProperty('git');
    expect(session('c')).not.toHaveProperty('profile');
  });

  it('says a dormant card is idle, a restarting one is restarting, and keeps a restart error', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('live', '2026-08-24T00:00:10.000Z', { awaitingInput: true }),
        summary('asleep', '2026-08-24T00:00:20.000Z', { dormant: true }),
      ],
    });

    expect(session('asleep').status).toContain('idle');
    expect(session('live')).toMatchObject({ status: 'waiting for your input', awaitingInput: true });
    const restarting = session('live', { restarts: { live: { restarting: true } } });
    expect(restarting).toMatchObject({ status: 'restarting…', awaitingInput: false, restarting: true });
    expect(session('live', { restarts: { live: { restarting: false, error: 'no hub' } } }).error).toBe('no hub');
  });

  it('keeps an attached operation running until settlement even when the directory still says done', () => {
    const id = 'working';
    const saved = summary(id, '2026-08-24T00:00:00.000Z', { everPrompted: true });
    applySessionsSnapshot({ sessions: [saved] });
    const live = { activeId: id, activeOperation: true };
    expect(session(id, live)).toMatchObject({ status: 'running', running: true, restartBlocked: true });
    expect(session(id, live)).not.toHaveProperty('clock');
    expect(session(id, { ...live, activeOperation: false }).status).toBe('done');
    expect(session(id, { ...live, activeId: 'other' }).status).toBe('done');
    applySessionsSnapshot({ sessions: [{ ...saved, awaitingInput: true }] });
    expect(session(id, live).status).toBe('waiting for your input');
    applySessionsSnapshot({ sessions: [{ ...saved, dormant: true }] });
    expect(session(id, live).status).toBe('idle');
  });

  it('marks running from facts, and never while restarting', () => {
    applySessionsSnapshot({
      sessions: [
        summary('turn', '2026-08-24T00:00:10.000Z', { phase: 'turn', phaseSince: 'not-a-date' }),
        summary('background', '2026-08-24T00:00:20.000Z', { everPrompted: true, backgroundWorkActive: true }),
        summary('asking', '2026-08-24T00:00:30.000Z', { phase: 'turn', awaitingInput: true }),
        summary('idle', '2026-08-24T00:00:40.000Z', { everPrompted: true }),
      ],
    });

    expect(session('turn')).toMatchObject({ status: 'running', running: true });
    expect(session('turn')).not.toHaveProperty('clock');
    expect(session('background').running).toBe(true);
    expect(session('asking').running).toBe(false);
    expect(session('idle').running).toBe(false);
    expect(session('turn', { restarts: { turn: { restarting: true } } }).running).toBe(false);
  });

  it('blocks restart while a turn runs, because restarting would abort it', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('busy', '2026-08-24T00:00:10.000Z', { phase: 'turn' }),
        summary('quiet', '2026-08-24T00:00:20.000Z'),
      ],
    });

    expect(session('busy').restartBlocked).toBe(true);
    expect(session('quiet').restartBlocked).toBe(false);
  });

  it('shows a published activity line, and marks it like a question while the agent is idle', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('working', '2026-08-24T00:00:10.000Z', { activity: { label: 'workflow · build' } }),
        summary('failed', '2026-08-24T00:00:20.000Z', {
          activity: { label: 'workflow failed · test', attention: true },
        }),
        summary('busy', '2026-08-24T00:00:30.000Z', {
          phase: 'turn',
          activity: { label: 'workflow failed · test', attention: true },
        }),
      ],
    });

    expect(session('working')).toMatchObject({ status: 'workflow · build', awaitingInput: false });
    expect(session('failed')).toMatchObject({ status: 'workflow failed · test', awaitingInput: true });
    // The agent's own turn outranks the line, and is not blocked on the reader.
    expect(session('busy').awaitingInput).toBe(false);
    expect(session('busy').status).toContain('running');
  });

  it('counts everything waiting on the person, and the Activity face counts only what it holds', () => {
    const waiting = summary('waiting', '2026-08-24T00:00:10.000Z', {
      awaitingInput: true,
      pendingApprovalCount: 2,
      activity: { label: 'workflow failed · test', attention: true },
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [waiting, summary('quiet', '2026-08-24T00:00:20.000Z')],
    });

    expect(session('waiting')).toMatchObject({ awaitingInput: true, waitingCount: 4 });
    // The question is answered in the conversation, so Activity holds the approvals and the failed run.
    expect(activityWaitingCount(waiting)).toBe(3);
    expect(session('waiting', { attentionCounts: new Map([['waiting', 4]]) }).waitingCount).toBe(4);
    expect(session('waiting', { attentionCounts: new Map([['waiting', 5]]) }).waitingCount).toBe(5);
    expect(session('quiet', { attentionCounts: new Map([['quiet', 2]]) }).waitingCount).toBe(2);
    expect(session('quiet')).not.toHaveProperty('waitingCount');
    expect(activityWaitingCount(undefined)).toBe(0);
    // A restarting card describes the restart, so it carries no count.
    expect(session('waiting', { restarts: { waiting: { restarting: true } } })).not.toHaveProperty('waitingCount');
  });

  it('counts one pendingAsk as 1 in rail for idle, busy, dormant, and alongside a running workflow', () => {
    const workflow = { label: 'workflow · build', tone: 'running' as const };
    const idle = summary('idle-ask', '2026-08-24T00:00:10.000Z', {
      pendingAsks: { review: 1 },
      activity: workflow,
    });
    const busy = summary('busy-ask', '2026-08-24T00:00:11.000Z', {
      phase: 'turn',
      pendingAsks: { review: 1 },
      activity: workflow,
    });
    const dormant = summary('dormant-ask', '2026-08-24T00:00:12.000Z', {
      dormant: true,
      pendingAsks: { review: 1 },
      activity: workflow,
    });
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [idle, busy, dormant],
    });

    for (const item of [idle, busy, dormant]) {
      expect(activityWaitingCount(item)).toBe(1);
      expect(session(item.id)).toMatchObject({ awaitingInput: true, waitingCount: 1 });
      expect(session(item.id, { attentionCounts: new Map([[item.id, 1]]) })).toMatchObject({
        awaitingInput: true,
        waitingCount: 1,
      });
    }
  });

  it('carries when the session last moved, for the phone list ordered by latest change', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [summary('moved', '2026-08-24T00:00:10.000Z'), summary('odd', 'not a date')],
    });

    expect(session('moved')).toMatchObject({ lastActivityAt: Date.parse('2026-08-24T00:00:10.000Z') });
    expect(session('odd')).not.toHaveProperty('lastActivityAt');
  });
});

describe('pending setups', () => {
  it('describes provisioning, failure, and interruption with recovery copy only when needed', () => {
    expect(pendingSetupView({ id: 's', name: 'docs', createdAt: 'now', setupKind: 'managed-worktree' })).toEqual({
      id: 's',
      name: 'docs',
      status: 'automatic worktree provisioning',
      failed: false,
    });
    expect(
      pendingSetupView({ id: 's', name: 'docs', createdAt: 'now', setupKind: 'managed-worktree', status: 'failed' }),
    ).toMatchObject({
      status: 'automatic worktree setup failed',
      failed: true,
      recovery: expect.stringContaining('Git'),
    });
    expect(
      pendingSetupView({
        id: 's',
        name: 'docs',
        createdAt: 'now',
        setupKind: 'existing-directory',
        status: 'interrupted',
      }),
    ).toMatchObject({
      status: 'conversation directory setup interrupted',
      failed: false,
      recovery: expect.stringContaining('Retry'),
    });
  });
});

describe('background session status', () => {
  it('uses summaries for unfocused work and clears it when ownership ends', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: ['agents', 'runners'].map((id) =>
        summary(id, '2026-08-24T00:00:00.000Z', { everPrompted: true, backgroundWorkActive: true }),
      ),
    });
    setActiveSession('agents');
    expect(session('runners')).toMatchObject({ active: false, status: 'running' });
    setActiveSession('runners');
    expect(session('agents')).toMatchObject({ active: false, status: 'running' });

    for (const id of ['agents', 'runners']) {
      applySessionUpsert({
        type: 'session_upsert',
        session: summary(id, '2026-08-24T00:00:00.000Z', { everPrompted: true, backgroundWorkActive: false }),
      });
      expect(session(id).status).toBe('done');
    }
  });

  it('keeps unknown distinct from empty or legacy summaries through updates and reconnect', () => {
    const state = (backgroundWorkActive?: boolean | null) =>
      summary('agents', '2026-08-24T00:00:00.000Z', { everPrompted: true, backgroundWorkActive });
    applySessionsSnapshot({ sessions: [state(true)] });
    expect(session('agents').status).toBe('running');
    applySessionUpsert({ session: state(null) });
    expect(session('agents').status).toBe('status unavailable');
    applySessionsSnapshot({ sessions: [state(false)] });
    expect(session('agents').status).toBe('done');
    applySessionsSnapshot({ sessions: [state()] });
    expect(session('agents').status).toBe('done');
  });

  it('preserves refusal, dormant, input and restart priorities over background work', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [
        summary('input', '2026-08-24T00:00:00.000Z', { awaitingInput: true, backgroundWorkActive: true }),
        summary('dormant', '2026-08-24T00:00:00.000Z', { dormant: true, backgroundWorkActive: true }),
        summary('refused', '2026-08-24T00:00:00.000Z', { attach: 'refused', backgroundWorkActive: true }),
      ],
    });
    expect(session('input').status).toBe('waiting for your input');
    expect(session('dormant').status).toBe('idle');
    expect(session('refused').status).toBe('another cockpit holds this session');
    expect(session('input', { restarts: { input: { restarting: true } } }).status).toBe('restarting…');
  });
});

describe('move destination policy shared by web and native', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const source = { id: `${hostId}/source`, root: '/source', available: true };
  const destination = { id: `${hostId}/destination`, name: 'Destination', root: '/dest', available: true };
  const spaces = [
    source,
    destination,
    { ...destination, id: `${hostId}/missing`, available: false },
    { ...destination, id: `${hostId}/container`, sandbox: 'docker' },
    { ...destination, id: `${hostId}/internal`, kind: 'session' as const },
    { ...destination, id: 'local' },
    { ...destination, id: '22222222-2222-4222-8222-222222222222/other' },
  ];
  const byId = Object.fromEntries(spaces.map((workspace) => [workspace.id, workspace]));
  const order = spaces.map((workspace) => workspace.id);
  const idle = summary(`${hostId}/s`, '2026-08-24', { workspaceId: source.id, phase: 'idle' });
  it('only offers other available registered non-container workspaces on the source computer', () => {
    expect(sessionMoveTarget(idle, byId, order)).toEqual({
      workspaceName: 'source',
      blocked: false,
      destinations: [{ id: destination.id, name: 'Destination', root: '/dest' }],
    });
  });
  it('blocks active sessions, but allows dormant sessions', () => {
    expect(sessionMoveTarget({ ...idle, phase: 'turn' }, byId, order)?.blocked).toBe(true);
    expect(sessionMoveTarget({ ...idle, dormant: true }, byId, order)?.blocked).toBe(false);
  });
  it('hides moves for missing, unavailable or container sources and retains an empty picker', () => {
    expect(sessionMoveTarget({ ...idle, workspaceId: 'unknown' }, byId, order)).toBeUndefined();
    expect(sessionMoveTarget(idle, { ...byId, [source.id]: { ...source, sandbox: 'docker' } }, order)).toBeUndefined();
    expect(sessionMoveTarget(idle, { ...byId, [source.id]: { ...source, available: false } }, order)).toBeUndefined();
    expect(sessionMoveTarget(idle, byId, [source.id])?.destinations).toEqual([]);
  });
});

describe('sessionSetupActionFor', () => {
  const setup = { id: 's', name: 'docs', createdAt: 'now' };
  const remove = async () => undefined;

  it('picks the first well-formed contribution that claims the setup', () => {
    const owner = { claims: () => true, remove };
    expect(
      sessionSetupActionFor([undefined, { claims: () => true }, { claims: () => false, remove }, owner], setup),
    ).toBe(owner);
  });

  it('treats a throwing claim check as not owning the setup', () => {
    const owner = { claims: () => true, remove };
    const broken = {
      claims: () => {
        throw new Error('bad');
      },
      remove,
    };
    expect(sessionSetupActionFor([broken, owner], setup)).toBe(owner);
    expect(sessionSetupActionFor([broken], setup)).toBeUndefined();
  });
});

describe('session pinning projection', () => {
  it('marks top-level regular and coordinator sessions as pinEligible while keeping isRegularSessionPinnable regular-only', () => {
    const parent = summary('regular', '2026-08-24T00:00:00.000Z', { workspaceId: 'ws-a' });
    const dormant = summary('dormant', '2026-08-24T00:01:00.000Z', { workspaceId: 'ws-a', dormant: true });
    const viewOnly = summary('view-only', '2026-08-24T00:02:00.000Z', {
      workspaceId: 'ws-a',
    });
    const coordinator = summary('coord', '2026-08-24T00:03:00.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const homeCoordinator = summary('home-coord', '2026-08-24T00:03:30.000Z', {
      workspaceId: 'ws-home',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const nested = summary('child', '2026-08-24T00:04:00.000Z', {
      workspaceId: 'ws-a',
      parentSessionId: 'regular',
    });
    const orphanChild = summary('orphan-child', '2026-08-24T00:04:30.000Z', {
      workspaceId: 'ws-a',
      parentSessionId: 'closed-parent',
    });
    const nestedCoordinator = summary('nested-coord', '2026-08-24T00:04:45.000Z', {
      workspaceId: 'ws-a',
      parentSessionId: 'regular',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const worktree = summary('wt', '2026-08-24T00:05:00.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: 'worktree',
    });
    const workflowStep = summary('wf-step', '2026-08-24T00:05:30.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
    });
    const workflow = summary('wf', '2026-08-24T00:06:00.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: 'workflow-session',
    });
    const voice = summary('voice', '2026-08-24T00:07:00.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
    });

    // Backward-compatible regular-only export excludes coordinators.
    expect(isRegularSessionPinnable(parent, false)).toBe(true);
    expect(isRegularSessionPinnable(dormant, false)).toBe(true);
    expect(isRegularSessionPinnable(viewOnly, false)).toBe(true);
    expect(isRegularSessionPinnable(coordinator, false)).toBe(false);
    expect(isRegularSessionPinnable(homeCoordinator, false)).toBe(false);
    expect(isRegularSessionPinnable(nested, true)).toBe(false);
    expect(isRegularSessionPinnable(nested, false)).toBe(false);
    expect(isRegularSessionPinnable(orphanChild, false)).toBe(false);
    expect(isRegularSessionPinnable(worktree, false)).toBe(false);
    expect(isRegularSessionPinnable(workflowStep, false)).toBe(false);
    expect(isRegularSessionPinnable(workflow, false)).toBe(false);
    expect(isRegularSessionPinnable(voice, false)).toBe(false);

    // Broad gate admits top-level regular and coordinator sessions, rejecting nested and other provenances.
    expect(isSessionPinnable(parent, false)).toBe(true);
    expect(isSessionPinnable(parent, true)).toBe(false);
    expect(isSessionPinnable(dormant, false)).toBe(true);
    expect(isSessionPinnable(viewOnly, false)).toBe(true);
    expect(isSessionPinnable(coordinator, false)).toBe(true);
    expect(isSessionPinnable(coordinator, true)).toBe(false);
    expect(isSessionPinnable(homeCoordinator, false)).toBe(true);
    expect(isSessionPinnable(nested, true)).toBe(false);
    expect(isSessionPinnable(nested, false)).toBe(false);
    expect(isSessionPinnable(orphanChild, false)).toBe(false);
    expect(isSessionPinnable(nestedCoordinator, true)).toBe(false);
    expect(isSessionPinnable(nestedCoordinator, false)).toBe(false);
    expect(isSessionPinnable(worktree, false)).toBe(false);
    expect(isSessionPinnable(workflowStep, false)).toBe(false);
    expect(isSessionPinnable(workflow, false)).toBe(false);
    expect(isSessionPinnable(voice, false)).toBe(false);

    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'ws-home', kind: 'session', name: 'Home', root: '/', available: true },
        { id: 'ws-a', name: 'Alpha', root: '/alpha', available: true },
      ],
    });
    applySessionsSnapshot({
      sessions: [
        parent,
        dormant,
        viewOnly,
        coordinator,
        homeCoordinator,
        nested,
        orphanChild,
        nestedCoordinator,
        worktree,
        workflowStep,
        workflow,
        voice,
      ],
    });

    const pinnedIds = new Set([
      'regular',
      'dormant',
      'view-only',
      'coord',
      'home-coord',
      'child',
      'orphan-child',
      'nested-coord',
      'wt',
      'wf-step',
      'wf',
      'voice',
    ]);
    const workspaces = model({ pinnedIds });
    const byId = new Map(workspaces.flatMap((ws) => ws.sessions).map((entry) => [entry.id, entry]));

    expect(byId.get('regular')).toMatchObject({ pinEligible: true, pinned: true });
    expect(byId.get('dormant')).toMatchObject({ pinEligible: true, pinned: true });
    expect(byId.get('view-only')).toMatchObject({ pinEligible: true, pinned: true });
    expect(byId.get('coord')).toMatchObject({ pinEligible: true, pinned: true, coordinator: true });
    expect(byId.get('home-coord')).toMatchObject({ pinEligible: true, pinned: true, coordinator: true });
    expect(byId.get('child')?.pinEligible).toBeFalsy();
    expect(byId.get('child')?.pinned).toBeFalsy();
    expect(byId.get('orphan-child')?.pinEligible).toBeFalsy();
    expect(byId.get('orphan-child')?.pinned).toBeFalsy();
    expect(byId.get('nested-coord')?.pinEligible).toBeFalsy();
    expect(byId.get('nested-coord')?.pinned).toBeFalsy();
    expect(byId.get('wt')?.pinEligible).toBeFalsy();
    expect(byId.get('wt')?.pinned).toBeFalsy();
    expect(byId.get('wf-step')?.pinEligible).toBeFalsy();
    expect(byId.get('wf-step')?.pinned).toBeFalsy();
    expect(byId.get('wf')?.pinEligible).toBeFalsy();
    expect(byId.get('wf')?.pinned).toBeFalsy();

    const pinnedList = buildPinnedRailSessions(workspaces, [
      'home-coord',
      'view-only',
      'coord',
      'regular',
      'missing',
      'dormant',
      'child',
      'orphan-child',
    ]);
    expect(pinnedList.map((entry) => entry.session.id)).toEqual([
      'home-coord',
      'view-only',
      'coord',
      'regular',
      'dormant',
    ]);
    expect(pinnedList[0]?.workspaceName).toBeUndefined();
    expect(pinnedList[1]?.workspaceName).toBe('Alpha');
    expect(pinnedList[2]?.workspaceName).toBe('Alpha');
  });

  it('orders pinned sessions ahead of base order for 1-9 shortcuts without counting duplicates, missing IDs, or workflow steps', () => {
    const coordA = summary('coord-a', '2026-08-24T00:00:00.000Z', {
      workspaceId: 'ws-a',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const coordB = summary('coord-b', '2026-08-24T00:01:00.000Z', {
      workspaceId: 'ws-b',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const regular = summary('regular', '2026-08-24T00:02:00.000Z', { workspaceId: 'ws-a' });
    const step = summary('step', '2026-08-24T00:03:00.000Z', {
      workspaceId: 'ws-a',
      parentSessionId: 'coord-a',
      sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
    });

    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'ws-a', name: 'Alpha', root: '/alpha', available: true },
        { id: 'ws-b', name: 'Beta', root: '/beta', available: true },
      ],
    });
    applySessionsSnapshot({ sessions: [coordA, coordB, regular, step] });

    // Base order puts coordinators first; workflow step takes no digit.
    expect(railShortcutOrder(sessionsStore.state.order, sessionsStore.state.byId)).toEqual([
      'coord-a',
      'coord-b',
      'regular',
    ]);

    // Personal pin order takes newest-pin-first precedence; duplicates, missing IDs, and steps consume no digit.
    const savedPins = ['regular', 'missing-id', 'coord-b', 'regular', 'step'];
    expect(railShortcutOrder(sessionsStore.state.order, sessionsStore.state.byId, savedPins)).toEqual([
      'regular',
      'coord-b',
      'coord-a',
    ]);
    const workspaces = model({ pinnedIds: savedPins });
    const ordinals = Object.fromEntries(
      workspaces.flatMap((ws) => ws.sessions.map((entry) => [entry.id, entry.ordinal])),
    );
    expect(ordinals).toEqual({
      regular: 1,
      'coord-b': 2,
      'coord-a': 3,
      step: 0,
    });
  });

  it('preserves pin projection across regular -> coordinator -> regular role changes without rewriting saved IDs', () => {
    applyWorkspacesSnapshot({ workspaces: [{ id: 'ws-a', name: 'Alpha', root: '/alpha', available: true }] });
    const savedPins = ['s1'];

    applySessionsSnapshot({ sessions: [summary('s1', '2026-08-24T00:00:00.000Z', { workspaceId: 'ws-a' })] });
    expect(session('s1', { pinnedIds: savedPins })).toMatchObject({ pinEligible: true, pinned: true });
    expect(buildPinnedRailSessions(model({ pinnedIds: savedPins }), savedPins).map((e) => e.session.id)).toEqual([
      's1',
    ]);

    applySessionsSnapshot({
      sessions: [
        summary('s1', '2026-08-24T00:00:00.000Z', {
          workspaceId: 'ws-a',
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
        }),
      ],
    });
    expect(session('s1', { pinnedIds: savedPins })).toMatchObject({
      pinEligible: true,
      pinned: true,
      coordinator: true,
    });
    expect(buildPinnedRailSessions(model({ pinnedIds: savedPins }), savedPins).map((e) => e.session.id)).toEqual([
      's1',
    ]);

    applySessionsSnapshot({ sessions: [summary('s1', '2026-08-24T00:00:00.000Z', { workspaceId: 'ws-a' })] });
    expect(session('s1', { pinnedIds: savedPins })).toMatchObject({ pinEligible: true, pinned: true });
    expect(session('s1', { pinnedIds: savedPins }).coordinator).toBeUndefined();
    expect(buildPinnedRailSessions(model({ pinnedIds: savedPins }), savedPins).map((e) => e.session.id)).toEqual([
      's1',
    ]);
  });

  it('isolates multi-host qualified IDs (including coordinators), moves pinned sessions to top of shortcut order, and reuses unchanged session objects', () => {
    const hostA = '11111111-1111-4111-8111-111111111111';
    const hostB = '22222222-2222-4222-8222-222222222222';
    const sLocal = summary('s1', '2026-08-24T00:00:00.000Z', { workspaceId: 'ws-local', name: 'Local S1' });
    const sHostA = summary(`${hostA}/s1`, '2026-08-24T00:01:00.000Z', {
      workspaceId: `${hostA}/ws-a`,
      name: 'Host A S1',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });
    const sHostB = summary(`${hostB}/s1`, '2026-08-24T00:02:00.000Z', {
      workspaceId: `${hostB}/ws-b`,
      name: 'Host B S1',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    });

    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'ws-local', name: 'Local', root: '/local', available: true },
        { id: `${hostA}/ws-a`, name: 'Alpha', root: '/a', available: true },
        { id: `${hostB}/ws-b`, name: 'Beta', root: '/b', available: true },
      ],
    });
    applySessionsSnapshot({ sessions: [sLocal, sHostA, sHostB] });

    const unpinnedWorkspaces = model();
    const pinnedWorkspaces = model({ pinnedIds: [`${hostB}/s1`] });

    const ordinals = (list: typeof pinnedWorkspaces) =>
      list.flatMap((ws) => ws.sessions.map((entry) => [entry.id, entry.ordinal]));
    // Base order puts coordinators (hostA, hostB) ahead of regular local session.
    expect(ordinals(unpinnedWorkspaces)).toEqual([
      ['s1', 3],
      [`${hostA}/s1`, 1],
      [`${hostB}/s1`, 2],
    ]);
    // Pinning hostB moves only hostB to ordinal 1; colliding raw IDs on local and hostA stay unpinned.
    expect(ordinals(pinnedWorkspaces)).toEqual([
      ['s1', 3],
      [`${hostA}/s1`, 2],
      [`${hostB}/s1`, 1],
    ]);
    expect(railShortcutOrder(sessionsStore.state.order, sessionsStore.state.byId, [`${hostB}/s1`])).toEqual([
      `${hostB}/s1`,
      `${hostA}/s1`,
      's1',
    ]);

    const pinned = buildPinnedRailSessions(
      pinnedWorkspaces,
      [`${hostB}/s1`],
      { [hostA]: 'MacBook', [hostB]: 'Linux' },
      { [`${hostA}/s1`]: hostA, [`${hostB}/s1`]: hostB },
    );
    expect(pinned.map((entry) => entry.session.id)).toEqual([`${hostB}/s1`]);
    expect(pinned[0]?.session.coordinator).toBe(true);
    expect(pinned[0]?.hostLabel).toBe('Linux');
    expect(pinned[0]?.workspaceName).toBe('Beta');

    const reusedSame = reuseRailWorkspaces(pinnedWorkspaces, model({ pinnedIds: [`${hostB}/s1`] }));
    expect(reusedSame[0]).toBe(pinnedWorkspaces[0]);
    expect(reusedSame[1]).toBe(pinnedWorkspaces[1]);
    expect(reusedSame[2]).toBe(pinnedWorkspaces[2]);
    expect(reusedSame[2]?.sessions[0]).toBe(pinnedWorkspaces[2]?.sessions[0]);

    const reusedChanged = reuseRailWorkspaces(pinnedWorkspaces, unpinnedWorkspaces);
    expect(reusedChanged).not.toBe(pinnedWorkspaces);
    expect(reusedChanged[0]).toBe(pinnedWorkspaces[0]);
    expect(reusedChanged[1]).not.toBe(pinnedWorkspaces[1]);
    expect(reusedChanged[2]).not.toBe(pinnedWorkspaces[2]);
  });
});

describe('Step 3 paused tone, dormant approval visibility, and viaWorkflowStep lineage', () => {
  it('projects paused workflow activity as statusTone paused with running=false and zero waiting count', () => {
    const owner = summary('wf-owner', '2026-08-24T00:00:00.000Z', {
      workspaceId: 'ws-a',
      backgroundWorkActive: true,
      activity: { label: 'workflow paused · migrate', tone: 'paused' },
    });
    const status = railSessionStatus({ summary: owner, attach: 'attached' }, Date.now());
    expect(status).toEqual({
      status: 'workflow paused · migrate',
      running: false,
      statusTone: 'paused',
    });
    expect(activityWaitingCount(owner)).toBe(0);
    const workspaces = buildRailWorkspaces({
      order: ['wf-owner'],
      byId: { 'wf-owner': { summary: owner, attach: 'attached' } },
      activeId: null,
      workspaceOrder: ['ws-a'],
      workspacesById: { 'ws-a': { id: 'ws-a', root: '/repo', name: 'Repo', available: true } },
      nested: new Map(),
      now: Date.now(),
      restarts: {},
      avatarUrls: {},
    });
    const row = workspaces[0]?.sessions[0];
    expect(row?.running).toBe(false);
    expect(row?.awaitingInput).toBe(false);
    expect(row?.waitingCount).toBeUndefined();
    expect(row?.statusTone).toBe('paused');
  });

  it('keeps dormant workflow steps with pending approvals visible and sets viaWorkflowStep on reparented descendants', () => {
    resetSessions();
    applySessionsSnapshot({
      sessions: [
        summary('owner', '2026-08-24T00:00:00.000Z', { workspaceId: 'ws-a' }),
        summary('step-done', '2026-08-24T00:01:00.000Z', {
          workspaceId: 'ws-a',
          parentSessionId: 'owner',
          sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
          dormant: true,
        }),
        summary('step-approval', '2026-08-24T00:02:00.000Z', {
          workspaceId: 'ws-a',
          parentSessionId: 'owner',
          sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
          dormant: true,
          pendingApprovalCount: 1,
        }),
        summary('worktree-child', '2026-08-24T00:03:00.000Z', {
          workspaceId: 'ws-a',
          parentSessionId: 'step-done',
          sessionProvenance: 'worktree',
        }),
      ],
    });
    const { order, byId } = sessionsStore.state;
    expect(order).toContain('step-approval');
    expect(order).not.toContain('step-done');
    expect(railParentIds(byId, order).get('worktree-child')).toBe('owner');
    const viaStep = railViaWorkflowStepIds(byId, order);
    expect(viaStep.has('worktree-child')).toBe(true);
    expect(viaStep.has('step-approval')).toBe(false);
  });
});

describe('assistant rail cues', () => {
  function railFor(overrides: Partial<SessionSummary>) {
    const one = {
      id: 'one',
      root: '/Users/dev/workspace/one',
      available: true,
    };
    return buildRailWorkspaces({
      order: ['s'],
      byId: {
        s: {
          summary: summary('s', '2026-08-24T00:00:10.000Z', {
            workspaceId: 'one',
            ...overrides,
          }),
          attach: 'attached',
        },
      },
      activeId: null,
      workspaceOrder: ['one'],
      workspacesById: {
        one,
      } as unknown as SessionRailModelInput['workspacesById'],
      nested: new Map(),
      now: NOW,
      restarts: {},
      avatarUrls: {},
    })[0]!.sessions[0]!;
  }

  it('marks an assistant with its wake period', () => {
    const card = railFor({ bot: { wakePeriodMs: 3_600_000 } });
    expect(card).toMatchObject({ assistant: true, wakePeriodMs: 3_600_000 });
    expect(card.coordinator).toBeUndefined();
  });

  it('marks a coordinator that is not an assistant', () => {
    const card = railFor({ sessionProvenance: COORDINATOR_SESSION_PROVENANCE });
    expect(card.coordinator).toBe(true);
    expect(card.assistant).toBeUndefined();
  });

  it('marks a session that is both assistant and coordinator', () => {
    expect(railFor({ bot: {}, sessionProvenance: COORDINATOR_SESSION_PROVENANCE })).toMatchObject({
      assistant: true,
      coordinator: true,
    });
  });

  it('leaves a plain session and an older host without assistant cues', () => {
    for (const card of [railFor({}), railFor({ bot: undefined, dormant: undefined })]) {
      expect(card.assistant).toBeUndefined();
      expect(card.dormant).toBeUndefined();
      expect(card.wakePeriodMs).toBeUndefined();
    }
  });

  it('marks a dormant assistant', () => {
    expect(railFor({ bot: {}, dormant: true })).toMatchObject({
      assistant: true,
      dormant: true,
    });
  });
});

it('filters named grants by host and subject without treating visibility as activity', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const sessionId = id + '/room';
  const team = { issuer: 'https://issuer.test', id: 'org' };
  const access = {
    level: 'own',
    owner: { issuer: team.issuer, org: team.id },
    view: ['alex'],
    interact: ['alex', 'sam'],
  };
  const load = (result: typeof access) =>
    nodeTeamActivity(
      [{ id, name: 'node' }],
      [{ id: sessionId, name: 'Room', workspaceId: id + '/workspace' }],
      team,
      async () => result,
      new AbortController().signal,
    );
  const [host] = await load(access);
  expect(teammateSessions(host!, 'alex')).toHaveLength(1);
  expect(teammateSessions(host!, 'sam')).toHaveLength(1);
  expect(teammateSessions(host!, 'other')).toEqual([]);
  expect(teammateSessions({ ...host!, hostId: 'other' }, 'alex')).toEqual([]);
  expect(
    teammateSessions(
      { ...host!, kind: 'cloud', sessions: [{ id: sessionId, name: 'Room', subjects: new Set(['sam']) }] },
      'alex',
    ),
  ).toEqual([]);
  expect(await load({ ...access, level: 'view' })).toEqual([]);
  expect(await load({ ...access, owner: { ...access.owner, org: 'other' } })).toEqual([]);
  expect(access.view).toEqual(['alex']);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const other = '22222222-2222-2222-2222-222222222222';
    const hosts = [id, other].map((id) => ({ id, name: 'node' }));
    const result = await nodeTeamActivity(
      hosts,
      [id + '/first', id + '/failed', other + '/room'].map((id) => ({
        id,
        name: 'Room',
        workspaceId: id.split('/')[0] + '/workspace',
      })),
      team,
      async (session) => {
        if (session.endsWith('/failed')) throw new Error('private access details');
        return access;
      },
      new AbortController().signal,
    );
    expect(result.map((host) => host.hostId)).toEqual([other]);
    expect(warn).toHaveBeenCalledWith('Team activity omitted because a host access read failed.');
  } finally {
    warn.mockRestore();
  }
});

it('only labels confirmed assistant-off sessions', () => {
  applySessionsSnapshot({ sessions: [summary('one', '2026-08-24T00:00:00Z')] });
  expect(session('one').assistantOff).toBeUndefined();
  expect(session('one', { assistantOff: new Set(['one']) }).assistantOff).toBe(true);
});

it('projects independent voicePresence without faking running state or clobbering status priority', () => {
  const idleLive = summary('live-idle', '2026-08-24T00:00:00Z', {
    phase: 'idle',
    backgroundWorkActive: false,
    voicePresence: { mode: 'live', state: 'active' },
  });
  const approvalLive = summary('live-approval', '2026-08-24T00:00:00Z', {
    phase: 'idle',
    awaitingInput: true,
    pendingApprovalCount: 2,
    voicePresence: { mode: 'live', state: 'muted' },
  });
  const plain = summary('plain', '2026-08-24T00:00:00Z', { phase: 'idle' });
  applySessionsSnapshot({ sessions: [idleLive, approvalLive, plain] });
  const idleRow = session('live-idle');
  expect(idleRow.voicePresence).toEqual({ mode: 'live', state: 'active' });
  expect(idleRow.running).toBe(false);
  expect(idleRow.clock).toBeUndefined();
  const approvalRow = session('live-approval');
  expect(approvalRow.voicePresence).toEqual({ mode: 'live', state: 'muted' });
  expect(approvalRow.awaitingInput).toBe(true);
  expect(approvalRow.waitingCount).toBe(3);
  expect(session('plain').voicePresence).toBeUndefined();
});
