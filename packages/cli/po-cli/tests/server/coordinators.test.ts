import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import {
  COORDINATOR_STARTS_PER_HOUR,
  createCoordinatorService,
  type CoordinatorCreateRequest,
  type CoordinatorServiceOptions,
  workspaceSlug,
} from '@agimon-ai/po-session';
import { describe, expect, it, vi } from 'vitest';

import { bindCoordinatorMoves } from '../../src/builders/server/runtime';

const HOME = { id: 'home-ws', kind: 'session' as const, root: '/po/session-workspace' };
const SITE = { id: 'site-ws', root: '/code/site', name: 'My Site' };
const PERSONA = { profile: 'ada', model: 'openai/gpt-5', name: 'ada' };

type Live = {
  id: string;
  bot?: OpenSessionRecord['bot'];
  name?: string;
  workspaceId?: string;
  sessionProvenance?: string;
  createdAt: string;
  profile?: { name: string };
  parentSessionId?: string;
};

/** A fake host: creating or reviving a session makes it live and records it, like the runtime does. */
function fakeHost(
  initial: {
    workspaces?: ReturnType<CoordinatorServiceOptions['workspaces']>;
    beforeCommit?: () => void;
    records?: OpenSessionRecord[];
    defaultProfile?: string | null;
    promptError?: string;
    /** The started session has Goal, so it takes its brief as a slash command. */
    goal?: boolean;
  } = {},
) {
  const workspaces = (initial.workspaces ?? [HOME, SITE]).map((workspace) => ({ ...workspace }));
  const records = new Map((initial.records ?? []).map((record) => [record.sessionId, record]));
  const live: Live[] = [];
  const created: { workspaceId: string; request: CoordinatorCreateRequest }[] = [];
  const prompts: { sessionId: string; text: string }[] = [];
  const notices: string[] = [];
  let next = 0;
  let clock = 1_000_000;
  const open = async (workspaceId: string, request: CoordinatorCreateRequest) => {
    await Promise.resolve();
    next += 1;
    const sessionId = `s${next}`;
    const createdAt = new Date(clock + next).toISOString();
    created.push({ workspaceId, request });
    live.push({
      id: sessionId,
      workspaceId,
      createdAt,
      ...(request.sessionProvenance ? { sessionProvenance: request.sessionProvenance, bot: {} } : {}),
    });
    records.set(sessionId, {
      sessionId,
      workspaceId,
      cwd: `/cwd/${sessionId}`,
      name: request.name,
      createdAt,
      ...(request.sessionProvenance ? { sessionProvenance: request.sessionProvenance, bot: {} } : {}),
    });
    return { sessionId };
  };
  const revive = vi.fn(async (record: OpenSessionRecord) => {
    live.push({
      id: record.sessionId,
      workspaceId: record.workspaceId,
      sessionProvenance: record.sessionProvenance,
      bot: record.bot,
      createdAt: record.createdAt,
    });
  });
  /** As the runtime: close and reopen under the same id, which rewrites the record's provenance. */
  const reopen = vi.fn(async (sessionId: string, role: Parameters<CoordinatorServiceOptions['reopen']>[1]) => {
    const index = live.findIndex((session) => session.id === sessionId);
    const { sessionProvenance: _old, ...session } = live[index]!;
    live[index] = {
      ...session,
      bot: role.assistant ?? undefined,
      ...(role.sessionProvenance === undefined ? {} : { sessionProvenance: role.sessionProvenance }),
      ...(role.profile === undefined ? {} : { profile: { name: role.profile } }),
    };
    const { sessionProvenance: _recorded, ...record } = records.get(sessionId)!;
    records.set(sessionId, {
      ...record,
      bot: role.assistant ?? undefined,
      ...(role.sessionProvenance === undefined ? {} : { sessionProvenance: role.sessionProvenance }),
    });
  });
  const coordinatorService = createCoordinatorService({
    liveSessions: () => live,
    records: () => [...records.values()],
    saveRecord: (record) => {
      records.set(record.sessionId, record);
      return true;
    },
    workspaces: () => workspaces,
    revive,
    createGeneral: (request) => open(HOME.id, request),
    createInWorkspace: (workspace, request, assertCommit) => {
      initial.beforeCommit?.();
      assertCommit?.();
      return open(workspace.id, request);
    },
    prompt: async (sessionId, text) => {
      prompts.push({ sessionId, text });
      if (initial.promptError) throw new Error(initial.promptError);
      return initial.goal ? { handledCommand: true } : {};
    },
    defaultProfile: () => (initial.defaultProfile === null ? undefined : (initial.defaultProfile ?? 'grace')),
    reopen,
    now: () => clock,
    notice: (message) => notices.push(message),
  });
  const service = bindCoordinatorMoves(coordinatorService, async (sessionId, workspaceId) => {
    const record = records.get(sessionId)!;
    if (
      record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
      [...records.values()].some(
        (entry) => entry.workspaceId === workspaceId && entry.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
      )
    )
      throw new Error('The destination already has a coordinator.');
    // Destination validation and durable snapshots yield before ownership is published.
    await Promise.resolve();
    records.set(sessionId, { ...record, workspaceId });
    const session = live.find((entry) => entry.id === sessionId);
    if (session !== undefined) session.workspaceId = workspaceId;
  });
  return {
    service,
    workspaces,
    records,
    live,
    created,
    prompts,
    notices,
    revive,
    reopen,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

it('permits only direct repository starts and rechecks the reporting line at commit', async () => {
  const anchor = { id: 'repo', root: '/code/repo' };
  const direct = ['docs', 'tools', 'qa'].map((id) => ({ ...anchor, id, reportsTo: { workspaceId: anchor.id } }));
  let revoke: (() => void) | undefined;
  const host = fakeHost({ workspaces: [HOME, SITE, anchor, ...direct], beforeCommit: () => revoke?.() });
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  const repo = (await host.service.ensureCoordinator(anchor.id, PERSONA)).sessionId;
  const request = { name: 'Review handbook', brief: 'Check the new instructions', workspaceId: 'docs' };
  await expect(host.service.startSession(home, request)).rejects.toThrow('repository coordinator');
  await expect(host.service.startSession(repo, { ...request, workspaceId: SITE.id })).rejects.toThrow(
    'home coordinator',
  );
  await expect(host.service.startSession(repo, request)).resolves.toMatchObject({ sessionId: expect.any(String) });
  const before = host.created.length;
  revoke = () => {
    const member = host.workspaces.find(({ id }) => id === 'tools')!;
    Object.assign(member, { reportsTo: { workspaceId: anchor.id, suspended: true } });
  };
  await expect(host.service.startSession(repo, { ...request, workspaceId: 'tools' })).rejects.toThrow(
    'repository coordinator',
  );
  expect(host.created).toHaveLength(before);
  await expect(host.service.startSession(home, { ...request, workspaceId: 'tools' })).rejects.toThrow(
    'repository coordinator',
  );
});

it('lets Home start in an uncoordinated workspace but not bypass an assigned live or dormant coordinator', async () => {
  const host = fakeHost();
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  const started = await host.service.startSession(home, {
    name: 'Fix site',
    brief: 'Ship the fix',
    workspaceId: SITE.id,
  });
  expect(host.created.at(-1)?.workspaceId).toBe(SITE.id);
  expect(host.prompts.at(-1)).toEqual({ sessionId: started.sessionId, text: '/goal -- Ship the fix' });
  const guide = (await host.service.ensureCoordinator(SITE.id, PERSONA)).sessionId;
  await expect(host.service.startSession(home, { name: 'Blocked', brief: 'No', workspaceId: SITE.id })).rejects.toThrow(
    'has a coordinator',
  );
  await expect(host.service.startSession(guide, { name: 'Escape', brief: 'No', workspaceId: HOME.id })).rejects.toThrow(
    'Only the home coordinator',
  );
  host.live.splice(
    host.live.findIndex((entry) => entry.id === guide),
    1,
  );
  await expect(
    host.service.startSession(home, { name: 'Still blocked', brief: 'No', workspaceId: SITE.id }),
  ).rejects.toThrow('has a coordinator');
  await host.service.setRole(guide, false);
  await expect(
    host.service.startSession(home, { name: 'Allowed again', brief: 'Yes', workspaceId: SITE.id }),
  ).resolves.toHaveProperty('sessionId');
});

it('refuses missing, unavailable and sandbox targets without consuming a start', async () => {
  const host = fakeHost();
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  await expect(
    host.service.startSession(home, { name: 'Task', brief: 'Do it', workspaceId: 'unknown' }),
  ).rejects.toThrow('unavailable');
  for (const state of [{ available: false }, { available: true, sandbox: 'container' }]) {
    Object.assign(
      host.workspaces.find((entry) => entry.id === SITE.id)!,
      state,
    );
    await expect(
      host.service.startSession(home, { name: 'Task', brief: 'Do it', workspaceId: SITE.id }),
    ).rejects.toThrow('unavailable');
    await expect(host.service.ensureCoordinator(SITE.id, PERSONA)).rejects.toThrow('cannot have a coordinator');
  }
  expect(host.created).toHaveLength(1);
});

it('uses the live role instead of a stale saved coordinator role', async () => {
  const host = fakeHost();
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  const record = dormantCoordinator('demoted', SITE.id, '2020-01-01T00:00:00.000Z');
  host.records.set(record.sessionId, record);
  host.live.push({ id: record.sessionId, workspaceId: SITE.id, createdAt: record.createdAt });
  await expect(
    host.service.startSession(home, { name: 'Task', brief: 'Do it', workspaceId: SITE.id }),
  ).resolves.toHaveProperty('sessionId');
});

it('shares the start quota across Home and targeted workspaces', async () => {
  const host = fakeHost();
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  for (let index = 0; index < COORDINATOR_STARTS_PER_HOUR; index += 1)
    await host.service.startSession(home, {
      name: 'Task',
      brief: 'Do it',
      workspaceId: index % 2 ? SITE.id : undefined,
    });
  for (const workspaceId of [undefined, SITE.id])
    await expect(host.service.startSession(home, { name: 'Extra', brief: 'No', workspaceId })).rejects.toThrow('hour');
});
it.each([true, false])('refuses nested coordinator promotion before changing any role (live=%s)', async (isLive) => {
  const host = fakeHost();
  const coordinator = await host.service.ensureCoordinator(SITE.id, PERSONA);
  const record: OpenSessionRecord = {
    sessionId: 'child',
    name: 'Child',
    cwd: '/child',
    workspaceId: SITE.id,
    createdAt: 'now',
    parentSessionId: 'parent',
  };
  host.records.set('child', record);
  if (isLive) host.live.push({ id: 'child', workspaceId: SITE.id, createdAt: 'now', parentSessionId: 'parent' });
  await expect(host.service.setRole('child', true)).rejects.toThrow('nested');
  expect(host.reopen).not.toHaveBeenCalled();
  expect(host.revive).not.toHaveBeenCalled();
  expect(host.records.get(coordinator.sessionId)?.sessionProvenance).toBe(COORDINATOR_SESSION_PROVENANCE);
});

it('returns committed session ids on prompt failure without retrying creation or refunding quota', async () => {
  const host = fakeHost({ promptError: 'Initial prompt failed' });
  const home = (await host.service.ensureCoordinator('home', PERSONA)).sessionId;
  for (let count = 0; count < COORDINATOR_STARTS_PER_HOUR; count++) {
    const result = await host.service.startSession(home, { name: 'Task', brief: 'Do it' });
    expect(result).toEqual({ sessionId: `s${count + 2}`, promptError: 'Initial prompt failed' });
    expect(host.records.has(result.sessionId)).toBe(true);
  }
  expect(host.created).toHaveLength(COORDINATOR_STARTS_PER_HOUR + 1);
  await expect(host.service.startSession(home, { name: 'Extra', brief: 'No' })).rejects.toThrow('hour');
});

const dormantCoordinator = (
  sessionId: string,
  workspaceId: string,
  createdAt: string,
  extra: Partial<OpenSessionRecord> = {},
): OpenSessionRecord => ({
  sessionId,
  workspaceId,
  cwd: `/cwd/${sessionId}`,
  name: sessionId,
  createdAt,
  sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
  ...extra,
});

describe('coordinator move admission', () => {
  it.each(['move', 'add', 'promote'] as const)('orders a move against concurrent %s admission', async (admission) => {
    const other = { id: 'other-ws', root: '/code/other', name: 'Other' };
    const host = fakeHost({ workspaces: [HOME, SITE, other] });
    const first = await host.service.ensureCoordinator('home', PERSONA);
    const second = await host.service.ensureCoordinator(other.id, PERSONA);
    if (admission === 'promote') {
      host.records.set('regular', {
        sessionId: 'regular',
        name: 'Regular',
        workspaceId: SITE.id,
        cwd: SITE.root,
        createdAt: 'now',
      });
      host.live.push({ id: 'regular', workspaceId: SITE.id, createdAt: 'now' });
    }
    const outcomes = await Promise.allSettled([
      host.service.moveSession(first.sessionId, SITE.id),
      admission === 'move'
        ? host.service.moveSession(second.sessionId, SITE.id)
        : admission === 'add'
          ? host.service.add(SITE.id)
          : host.service.setRole('regular', true),
    ]);
    expect(outcomes[0]?.status).toBe('fulfilled');
    if (admission === 'move') {
      expect(outcomes[1]).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('already has a coordinator') }),
      });
      expect(host.records.get(second.sessionId)?.workspaceId).toBe(other.id);
    } else if (admission === 'add') {
      expect(outcomes[1]).toEqual({
        status: 'fulfilled',
        value: { sessionId: first.sessionId, created: false },
      });
    } else {
      expect(outcomes[1]?.status).toBe('fulfilled');
      expect(host.records.get(first.sessionId)?.sessionProvenance).toBeUndefined();
    }
    expect(
      [...host.records.values()].filter(
        (record) => record.workspaceId === SITE.id && record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
      ),
    ).toHaveLength(1);
  });
});

describe('coordinator service', () => {
  it('gives concurrent ensure calls one session', async () => {
    const host = fakeHost();
    const [a, b] = await Promise.all([
      host.service.ensureCoordinator('home', PERSONA),
      host.service.ensureCoordinator('home', PERSONA),
    ]);
    expect(a).toEqual({ sessionId: 's1', created: true });
    expect(b).toBe(a);
    expect(host.created).toHaveLength(1);
    expect(host.created[0]?.request).toEqual({
      name: 'ada',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      selection: { profile: 'ada' },
      model: 'openai/gpt-5',
    });
    expect(host.records.get('s1')?.coordinator).toEqual({ profile: 'ada', model: 'openai/gpt-5', name: 'ada' });
    expect(await host.service.ensureCoordinator('home', PERSONA)).toEqual({ sessionId: 's1', created: false });
  });

  it('revives a dormant coordinator instead of creating another', async () => {
    const host = fakeHost({ records: [dormantCoordinator('old', HOME.id, '2020-01-01T00:00:00.000Z')] });
    expect(await host.service.ensureCoordinator('home', PERSONA)).toEqual({ sessionId: 'old', created: false });
    expect(host.revive).toHaveBeenCalledTimes(1);
    expect(host.created).toHaveLength(0);
    expect(await host.service.ensureCoordinator('home', PERSONA)).toEqual({ sessionId: 'old', created: false });
    expect(host.revive).toHaveBeenCalledTimes(1);
  });

  it('picks the oldest of duplicate coordinators and warns', async () => {
    const host = fakeHost({
      records: [
        dormantCoordinator('newer', SITE.id, '2021-01-01T00:00:00.000Z'),
        dormantCoordinator('older', SITE.id, '2020-01-01T00:00:00.000Z'),
      ],
    });
    expect(await host.service.ensureCoordinator(SITE.id, PERSONA)).toEqual({ sessionId: 'older', created: false });
    expect(host.notices.some((notice) => notice.includes('2 coordinators'))).toBe(true);
  });

  it('ensures only the home coordinator, idempotently, leaving workspaces to it', async () => {
    const host = fakeHost();
    expect(await host.service.ensureHome(PERSONA)).toEqual({ sessionId: 's1', created: true });
    expect(host.created.map((entry) => [entry.workspaceId, entry.request.name])).toEqual([[HOME.id, 'ada']]);
    expect(await host.service.ensureHome(PERSONA)).toEqual({ sessionId: 's1', created: false });
    expect(host.created).toHaveLength(1);
    await expect(host.service.ensureCoordinator('missing', PERSONA)).rejects.toThrow("Workspace 'missing' not found.");
    await expect(host.service.ensureCoordinator(HOME.id, PERSONA)).rejects.toThrow('home coordinator');
  });

  it('refuses startSession from a non-coordinator', async () => {
    const host = fakeHost();
    host.live.push({ id: 'plain', workspaceId: SITE.id, createdAt: '2020-01-01T00:00:00.000Z' });
    await expect(host.service.startSession('plain', { name: 'x', brief: 'do it' })).rejects.toThrow(
      'Only a coordinator can start sessions.',
    );
    expect(host.created).toHaveLength(0);
  });

  it('starts a briefed session without a parent in the coordinator workspace', async () => {
    const host = fakeHost();
    const { sessionId: coordinator } = await host.service.ensureCoordinator(SITE.id, PERSONA);
    const { sessionId, goal } = await host.service.startSession(coordinator, {
      name: 'fix login',
      brief: 'Fix the login bug.',
    });
    const started = host.created.at(-1);
    expect(started).toEqual({ workspaceId: SITE.id, request: { name: 'fix login' } });
    // Without Goal the session still reads the brief, behind the command it did not run.
    expect(host.prompts).toEqual([{ sessionId, text: '/goal -- Fix the login bug.' }]);
    expect(goal).toBe(false);

    const { sessionId: home } = await host.service.ensureCoordinator('home', PERSONA);
    await host.service.startSession(home, { name: 'errand', brief: 'Plan the week.' });
    expect(host.created.at(-1)).toEqual({ workspaceId: HOME.id, request: { name: 'errand' } });
  });

  it('starts a session under its brief as a goal, and refuses a brief a goal cannot hold', async () => {
    const host = fakeHost({ goal: true });
    const { sessionId: coordinator } = await host.service.ensureCoordinator(SITE.id, PERSONA);
    const brief = 'status: "red"\n\nFix the two failing tests.';
    await expect(host.service.startSession(coordinator, { name: 'fix', brief })).resolves.toEqual({
      sessionId: expect.any(String),
      goal: true,
    });
    expect(host.prompts.at(-1)?.text).toBe(`/goal -- ${brief}`);

    const created = host.created.length;
    for (let attempt = 0; attempt < COORDINATOR_STARTS_PER_HOUR + 1; attempt += 1)
      await expect(host.service.startSession(coordinator, { name: 'long', brief: 'x'.repeat(4_001) })).rejects.toThrow(
        'at most 4000 characters, and this one is 4001',
      );
    // Nothing was created, and the refusals spent no start.
    expect(host.created).toHaveLength(created);
    await expect(host.service.startSession(coordinator, { name: 'next', brief: 'go' })).resolves.toHaveProperty('goal');
  });

  it('shares the source quota between local and remote starts and charges retries once', async () => {
    const host = fakeHost();
    const { sessionId } = await host.service.ensureCoordinator(SITE.id, PERSONA);
    const service = bindCoordinatorMoves(host.service, async () => {});
    const request = { name: 'work', brief: 'go' };
    const reserve = (attemptId: string, workspaceId = SITE.id) =>
      service.reserveRemoteStart!(sessionId, { ...request, attemptId, workspaceId });
    await expect(reserve('bad', HOME.id)).rejects.toThrow();
    const before = host.created.length;
    expect(await Promise.all([reserve('a'), reserve('a'), reserve('b')])).toEqual([SITE.id, SITE.id, SITE.id]);
    expect(host.created).toHaveLength(before);
    for (let i = 0; i < 3; i++) await service.startSession(sessionId, request);
    expect(await reserve('a')).toBe(SITE.id);
    await expect(reserve('c')).rejects.toThrow('hour');
    await expect(service.startSession(sessionId, request)).rejects.toThrow('hour');
    host.advance(3600000);
    expect(await reserve('c')).toBe(SITE.id);
  });

  it('caps starts per coordinator over a rolling hour', async () => {
    const host = fakeHost();
    const { sessionId: coordinator } = await host.service.ensureCoordinator(SITE.id, PERSONA);
    for (let index = 0; index < COORDINATOR_STARTS_PER_HOUR; index += 1)
      await host.service.startSession(coordinator, { name: `job ${index}`, brief: 'go' });
    await expect(host.service.startSession(coordinator, { name: 'one more', brief: 'go' })).rejects.toThrow(
      'at most 5 sessions an hour',
    );
    host.advance(60 * 60 * 1000 - 1);
    await expect(host.service.startSession(coordinator, { name: 'too early', brief: 'go' })).rejects.toThrow(
      'at most 5 sessions an hour',
    );
    host.advance(1);
    const contenders = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        host.service.startSession(coordinator, { name: `later ${index}`, brief: 'go' }),
      ),
    );
    expect(contenders.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    expect(contenders.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { message: expect.stringContaining('at most 5 sessions an hour') } },
    ]);
  });

  it('adds only a home coordinator with the default profile when none exists', async () => {
    const host = fakeHost();
    expect(await host.service.add()).toEqual({ sessionId: 's1', created: true });
    expect(host.created.map((entry) => [entry.workspaceId, entry.request.name])).toEqual([[HOME.id, 'grace']]);
  });

  it('adds a workspace coordinator without a home one, reusing the home persona when there is one', async () => {
    const host = fakeHost();
    await host.service.add(SITE.id);
    expect(host.created).toEqual([
      {
        workspaceId: SITE.id,
        request: {
          name: 'grace-my-site',
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
          selection: { profile: 'grace' },
        },
      },
    ]);
    const other = { id: 'other-ws', root: '/code/other' };
    host.workspaces.push(other);
    await host.service.ensureCoordinator('home', PERSONA);
    await host.service.add(other.id);
    expect(host.created.at(-1)?.request.name).toBe('ada-other');
    await expect(host.service.add('missing')).rejects.toThrow("Workspace 'missing' not found.");
  });

  it('refuses to add a coordinator without any profile to give it', async () => {
    const host = fakeHost({ defaultProfile: null });
    await expect(host.service.add(SITE.id)).resolves.toEqual({
      profileRequired: true,
      error: 'Choose a profile before adding a coordinator.',
    });
    expect(host.created).toHaveLength(0);
  });

  it('promotes a session in place, keeping its profile and demoting the old coordinator', async () => {
    const host = fakeHost();
    const { sessionId: old } = await host.service.ensureCoordinator(SITE.id, PERSONA);
    host.live.push({
      id: 'p',
      name: 'plain',
      workspaceId: SITE.id,
      createdAt: '2030-01-01T00:00:00.000Z',
      profile: { name: 'ada' },
    });
    host.records.set('p', {
      sessionId: 'p',
      workspaceId: SITE.id,
      cwd: '/cwd/p',
      name: 'plain',
      createdAt: '2030-01-01T00:00:00.000Z',
    });
    await expect(host.service.setRole('p', true, { workspaceId: SITE.id, coordinatorSessionIds: [] })).resolves.toEqual(
      {
        conflict: expect.stringContaining('seat changed'),
      },
    );
    expect(host.reopen).not.toHaveBeenCalled();
    expect(host.revive).not.toHaveBeenCalled();
    await expect(
      host.service.setRole('p', true, { workspaceId: SITE.id, coordinatorSessionIds: [old] }),
    ).resolves.toBeUndefined();
    expect(host.reopen.mock.calls).toEqual([
      [old, { assistant: null }],
      ['p', { sessionProvenance: COORDINATOR_SESSION_PROVENANCE, assistant: {} }],
    ]);
    expect(host.records.get(old)?.sessionProvenance).toBeUndefined();
    expect(host.records.get(old)?.coordinator).toBeUndefined();
    expect(host.records.get('p')?.coordinator).toEqual({ profile: 'ada', name: 'plain' });
    await host.service.setRole('p', true);
    expect(host.reopen).toHaveBeenCalledTimes(2);
  });

  it('gives a promoted session without a profile the default one', async () => {
    const host = fakeHost();
    host.live.push({ id: 'p', name: 'plain', workspaceId: SITE.id, createdAt: '2030-01-01T00:00:00.000Z' });
    host.records.set('p', {
      sessionId: 'p',
      workspaceId: SITE.id,
      cwd: '/cwd/p',
      name: 'plain',
      createdAt: '2030-01-01T00:00:00.000Z',
    });
    await host.service.setRole('p', true);
    expect(host.reopen).toHaveBeenCalledWith('p', {
      assistant: {},
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      profile: 'grace',
    });
  });

  it('only an explicit reapplication enables Assistant for a legacy Home coordinator', async () => {
    const old = dormantCoordinator('legacy', HOME.id, 'now', { coordinator: PERSONA });
    const host = fakeHost({ records: [old] });
    await host.service.ensureHome(PERSONA);
    expect(host.records.get('legacy')?.bot).toBeUndefined();
    await expect(
      host.service.setRole('legacy', true, { workspaceId: HOME.id, coordinatorSessionIds: [] }),
    ).resolves.toHaveProperty('conflict');
    expect(host.reopen).not.toHaveBeenCalled();
    await host.service.setRole('legacy', true, { workspaceId: HOME.id, coordinatorSessionIds: ['legacy'] });
    expect(host.records.get('legacy')).toMatchObject({ ...old, bot: {} });
    expect(host.reopen).toHaveBeenCalledExactlyOnceWith('legacy', {
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      assistant: {},
    });
  });

  it.each([HOME, SITE])('keeps assistant settings until explicit demotion to Session in $id', async ({ id }) => {
    const settings = { wakeMinPeriodMs: 900000, wakeMaxPeriodMs: 3600000 };
    const host = fakeHost({
      records: [
        { sessionId: 'a', name: 'A', cwd: '/repo', workspaceId: id, createdAt: 'now', bot: settings, botRevision: 3 },
      ],
    });
    await host.service.setRole('a', true);
    expect(host.records.get('a')).toMatchObject({ bot: settings, sessionProvenance: COORDINATOR_SESSION_PROVENANCE });
    await host.service.setRole('a', false, undefined, true);
    expect(host.records.get('a')?.sessionProvenance).toBeUndefined();
    expect(host.records.get('a')?.bot).toEqual(settings);
    await host.service.setRole('a', true);
    await host.service.setRole('a', false, undefined, false);
    expect(host.records.get('a')?.sessionProvenance).toBeUndefined();
    expect(host.records.get('a')?.bot).toBeUndefined();
    await host.service.setRole('a', false, undefined, true);
    expect(host.records.get('a')?.bot).toEqual({});
    await host.service.setRole('a', false, undefined, false);
    expect(host.records.get('a')?.bot).toBeUndefined();
  });

  it('restores the incumbent when assigning a replacement fails', async () => {
    const old = dormantCoordinator('old', SITE.id, 'now', {
      coordinator: PERSONA,
      bot: { wakePeriodMs: 3600000 },
      botRevision: 3,
    });
    const host = fakeHost({
      records: [old, { sessionId: 'new', name: 'New', cwd: '/repo', workspaceId: SITE.id, createdAt: 'now' }],
    });
    host.reopen.mockRejectedValueOnce(new Error('assignment failed'));
    await expect(host.service.setRole('new', true)).rejects.toThrow('assignment failed');
    expect(host.records.get('old')).toEqual(old);
    expect(host.records.get('new')?.bot).toBeUndefined();
    await host.service.setRole('old', false);
    expect(host.records.get('old')?.botRevision).toBe(4);
    expect(host.records.get('old')?.bot).toBeUndefined();
  });

  it('demotes a dormant coordinator by rewriting its record only', async () => {
    const host = fakeHost({
      records: [dormantCoordinator('old', SITE.id, '2020-01-01T00:00:00.000Z', { coordinator: PERSONA })],
    });
    await expect(
      host.service.setRole('old', false, { workspaceId: SITE.id, coordinatorSessionIds: ['old'] }),
    ).resolves.toBeUndefined();
    expect(host.reopen).not.toHaveBeenCalled();
    expect(host.revive).not.toHaveBeenCalled();
    expect(host.records.get('old')).toEqual({
      sessionId: 'old',
      workspaceId: SITE.id,
      cwd: '/cwd/old',
      name: 'old',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
  });

  it('revives a dormant session before promoting it', async () => {
    const host = fakeHost({
      records: [
        { sessionId: 'd', workspaceId: SITE.id, cwd: '/cwd/d', name: 'd', createdAt: '2020-01-01T00:00:00.000Z' },
      ],
    });
    await expect(
      host.service.setRole('d', true, { workspaceId: SITE.id, coordinatorSessionIds: [] }),
    ).resolves.toBeUndefined();
    expect(host.revive).toHaveBeenCalledTimes(1);
    expect(host.records.get('d')?.sessionProvenance).toBe(COORDINATOR_SESSION_PROVENANCE);
  });

  it('refuses to promote a session whose provenance gives it another role', async () => {
    const host = fakeHost();
    host.live.push({
      id: 'w',
      workspaceId: SITE.id,
      sessionProvenance: 'worktree',
      createdAt: '2030-01-01T00:00:00.000Z',
    });
    await expect(host.service.setRole('w', true)).rejects.toThrow('A worktree session cannot become a coordinator.');
    await expect(host.service.setRole('nope', true)).rejects.toThrow('Session not found.');
    expect(host.reopen).not.toHaveBeenCalled();
  });
  it('slugs a workspace name, else its folder', () => {
    expect(workspaceSlug({ name: '  Po Studio! ', root: '/x' })).toBe('po-studio');
    expect(workspaceSlug({ root: '/code/My_App/' })).toBe('my-app');
    expect(workspaceSlug({ name: '!!!', root: '/' })).toBe('workspace');
  });
});

it('uses an explicit request-local profile over inherited and default personas', async () => {
  const host = fakeHost();
  await host.service.ensureCoordinator('home', PERSONA);
  await host.service.add(SITE.id, 'lin');
  expect(host.created.at(-1)?.request.selection).toEqual({ profile: 'lin' });
  expect(host.records.get('s1')?.coordinator).toEqual(PERSONA);
});

it('recovers without a default and reuses the coordinator on retries', async () => {
  const host = fakeHost({ defaultProfile: null });
  await expect(host.service.add()).resolves.toHaveProperty('profileRequired', true);
  expect(host.created).toHaveLength(0);
  await expect(host.service.add(undefined, 'lin')).resolves.toEqual({ sessionId: 's1', created: true });
  await expect(host.service.add()).resolves.toEqual({ sessionId: 's1', created: false });
  expect(host.created).toHaveLength(1);
});
