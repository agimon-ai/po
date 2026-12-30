import { afterEach, describe, expect, it, vi } from 'vitest';

import bundles from '../../../generated/migrations';
import { draft, scopeFixture } from './calendarScopeTestSupport';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const f = await scopeFixture();
  cleanup.push(() => f.store.close());
  return f;
}

describe('Calendar scoped contract', () => {
  it('writes a reviewed update only at the reviewed revision, and never through the unguarded central path', async () => {
    const call = vi.fn(async () => ({}));
    let enabled = false;
    const f = await scopeFixture({
      enabled: () => enabled,
      call,
      prepare: async (event) => event as never,
    });
    cleanup.push(() => f.store.close());
    const event = await f.session.create(draft);
    enabled = true;
    await expect(f.session.update(event.id, { title: 'Stale' }, event.revision + 1)).rejects.toThrow('reviewed');
    expect((await f.store.get(event.id))?.title).toBe(event.title);
    const updated = await f.session.update(event.id, { title: 'Reviewed' }, event.revision);
    expect(updated.revision).toBe(event.revision + 1);
    await expect(f.session.update(event.id, { title: 'Replay' }, event.revision)).rejects.toThrow('reviewed');
    await expect(f.session.update('central-only', { title: 'x' }, 1)).rejects.toMatchObject({ status: 409 });
    expect(call).not.toHaveBeenCalled();
  });

  it('creates new source events centrally but preserves local source mutations and fails closed', async () => {
    let enabled = false;
    const call = vi.fn(async () => ({ id: 'central-event' }));
    const prepare = vi.fn(async (event: import('../../../src/types/calendar').CalendarEventInput) => event);
    const f = await scopeFixture({ enabled: () => enabled, call, prepare });
    cleanup.push(() => f.store.close());
    const source = { packageName: 'plugin', externalId: 'old' };
    const old = await f.session.writeSourced(source, draft, 'create');
    enabled = true;
    expect((await f.session.writeSourced({ ...source, externalId: 'new' }, draft, 'create')).id).toBe('central-event');
    expect(call).toHaveBeenCalledWith('writeSourced', [{ ...source, externalId: 'new' }, expect.any(Object), 'create']);
    expect((await f.session.writeSourced(source, { ...draft, title: 'changed' }, 'upsert')).id).toBe(old.id);
    await f.session.action(old.id, 'pause');
    expect((await f.store.get(old.id))?.status).toBe('paused');
    expect(call).toHaveBeenCalledTimes(1);
    call.mockRejectedValueOnce(new Error('Calendar consent denied.'));
    await expect(f.session.create(draft)).rejects.toThrow('consent denied');
    expect(await f.store.list()).toHaveLength(1);
  });
  it('records the server-derived creator, refuses a supplied one, and keeps it through update and upsert', async () => {
    const f = await fixture();
    const maker = f.scope({ level: 'workspace', workspaceId: 'workspace' }, undefined, () => ({
      workspaceId: 'workspace',
      sessionId: 'session',
      profile: 'ops',
    }));
    const creator = { hostId: f.store.hostId, workspaceId: 'workspace', sessionId: 'session', profile: 'ops' };
    const spoof = { hostId: 'h', sessionId: 'other' };
    await expect(maker.create({ ...draft, createdBy: spoof })).rejects.toMatchObject({ status: 400 });
    const event = await maker.create(draft);
    expect(event.createdBy).toEqual(creator);
    expect(event.owner.level).toBe('workspace');
    await expect(maker.update(event.id, { createdBy: spoof })).rejects.toMatchObject({ status: 400 });
    expect((await maker.update(event.id, { title: 'Renamed' })).createdBy).toEqual(creator);
    const source = { packageName: 'plugin', externalId: 'a' };
    const first = await maker.writeSourced(source, draft, 'create');
    const other = f.scope({ level: 'workspace', workspaceId: 'workspace' }, undefined, () => ({ sessionId: 'x' }));
    expect((await other.writeSourced(source, { ...draft, title: 'Changed' }, 'upsert')).createdBy).toEqual(
      first.createdBy,
    );
    expect((await f.workspace.create(draft)).createdBy).toBeUndefined();
  });
  it('derives ownership from the route and rejects supplied ownership on creates and patches', async () => {
    const f = await fixture();
    const event = await f.session.create(draft);
    expect(event.owner).toEqual(f.session.owner);
    await expect(f.session.create({ ...draft, owner: { level: 'global' } })).rejects.toMatchObject({ status: 400 });
    await expect(f.session.update(event.id, { owner: { level: 'global' } })).rejects.toMatchObject({ status: 400 });
    await expect(f.session.update(event.id, { id: 'forged' })).rejects.toMatchObject({ status: 400 });
    expect(await f.store.get('forged')).toBeUndefined();
    expect((await f.store.get(event.id))?.owner).toEqual(f.session.owner);
  });

  it('isolates sessions and workspaces, and broad reads never grant writes', async () => {
    const f = await fixture();
    const own = await f.session.create(draft);
    const sibling = await f
      .scope({
        level: 'session',
        workspaceId: 'workspace',
        sessionId: 'sibling',
      })
      .create({
        ...draft,
        target: { kind: 'existingSession', sessionId: 'sibling' },
      });
    const foreign = await f.scope({ level: 'workspace', workspaceId: 'other' }).create({
      ...draft,
      target: { kind: 'existingSession', sessionId: 'foreign' },
    });
    expect((await f.session.list(0, 200000)).events.map((e) => e.id)).toEqual([own.id]);
    expect((await f.workspace.list(0, 200000)).events.map((e) => e.id).sort()).toEqual([own.id, sibling.id].sort());
    expect((await f.global.list(0, 200000)).events).toHaveLength(3);
    for (const action of ['pause', 'resume', 'cancel', 'run-now'] as const) {
      await expect(f.session.action(sibling.id, action)).rejects.toMatchObject({
        status: 404,
      });
      await expect(f.workspace.action(foreign.id, action)).rejects.toMatchObject({ status: 404 });
      await expect(f.workspace.action(own.id, action)).rejects.toMatchObject({
        status: 403,
      });
      await expect(f.global.action(own.id, action)).rejects.toMatchObject({
        status: 403,
      });
    }
    await expect(f.global.update(own.id, { title: 'Stolen' })).rejects.toMatchObject({ status: 403 });
    await expect(f.session.history(sibling.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(await f.workspace.history(own.id)).toEqual({ occurrences: [] });
    expect(f.scheduler.runNow).not.toHaveBeenCalled();
    expect((await f.session.targets()).sessions).toEqual([
      {
        sessionId: 'session',
        workspaceId: 'workspace',
        name: 'Live planning session',
        asleep: false,
      },
    ]);
    expect((await f.workspace.targets()).sessions.map((s) => s.sessionId)).toEqual(['session', 'sibling', 'sleeping']);
  });

  it('checks existing and new-session target membership including admitted checkouts', async () => {
    const f = await fixture();
    for (const sessionId of ['sibling', 'foreign'])
      await expect(
        f.session.create({
          ...draft,
          target: { kind: 'existingSession', sessionId },
        }),
      ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.workspace.create({
        ...draft,
        target: { kind: 'existingSession', sessionId: 'missing' },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.workspace.create({
        ...draft,
        target: { kind: 'existingSession', sessionId: 'sleeping' },
      }),
    ).resolves.toMatchObject({ owner: f.workspace.owner });
    for (const cwd of ['/repo/subdir', '/checkout'])
      await expect(
        f.session.create({
          ...draft,
          target: { kind: 'newSession', workspaceId: 'workspace', cwd },
        }),
      ).resolves.toMatchObject({ owner: f.session.owner });
    for (const cwd of ['/repo/../escape', '/repository', 'relative', '/repo/escape'])
      await expect(
        f.session.create({
          ...draft,
          target: { kind: 'newSession', workspaceId: 'workspace', cwd },
        }),
      ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.session.create({
        ...draft,
        target: { kind: 'newSession', workspaceId: 'other', cwd: '/other' },
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.global.create({
        ...draft,
        target: {
          kind: 'newSession',
          workspaceId: 'inactive',
          cwd: '/inactive',
        },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  // 402 durable writes; the default 5s is too tight when the whole suite runs in parallel.
  it('bounds ranges to 62 days and paginates events and durable occurrence history without duplicates', async () => {
    const f = await fixture();
    for (const [from, to] of [
      [0, 0],
      [-1, 1],
      [0, 62 * 86400000 + 1],
      [NaN, 1],
      [0, Infinity],
      [0.5, 1],
    ])
      await expect(f.session.list(from!, to!)).rejects.toMatchObject({
        status: 400,
      });
    await expect(f.session.list(0, 62 * 86400000)).resolves.toEqual({
      events: [],
      total: 0,
      matched: 0,
    });
    for (let i = 0; i < 201; i++) await f.session.create(draft);
    const first = await f.session.list(0, 200000);
    const second = await f.session.list(0, 200000, first.cursor);
    expect(first.events).toHaveLength(200);
    expect(first.cursor).toBe(`${first.events.at(-1)?.projectedDueAt}:${first.events.at(-1)?.id}`);
    expect(first).toMatchObject({ total: 201, matched: 201 });
    expect(second.events).toHaveLength(1);
    expect(second.cursor).toBeUndefined();
    expect(new Set([...first.events, ...second.events].map((e) => e.id)).size).toBe(201);
    const id = first.events[0]!.id;
    for (let i = 0; i < 201; i++) await f.store.runNow(id, f.now() + i);
    const history = await f.session.history(id);
    const rest = await f.session.history(id, history.cursor);
    expect(history.occurrences).toHaveLength(200);
    expect(history.cursor).toBe(history.occurrences.at(-1)?.id);
    expect(rest.occurrences).toHaveLength(1);
    expect(rest.cursor).toBeUndefined();
    expect(new Set([...history.occurrences, ...rest.occurrences].map((o) => o.id)).size).toBe(201);
  }, 20_000);

  it('filters on the server before paging, and refuses bad filters and cursors', async () => {
    const f = await fixture();
    await f.global.create({ ...draft, title: 'Deploy notes' });
    const review = await f.global.create({ ...draft, title: 'Review PRs' });
    await f.global.create({
      ...draft,
      title: 'Review docs',
      schedule: { kind: 'cron', expr: '* * * * *', tz: 'UTC' },
    });
    await f.global.action(review.id, 'pause');
    const titles = async (filters: unknown, cursor?: string) => {
      const page = await f.global.list(0, 200000, cursor, undefined, filters);
      return { ...page, events: page.events.map((e) => e.title).sort() };
    };
    expect(await titles({ q: 'REVIEW' })).toMatchObject({
      events: ['Review PRs', 'Review docs'],
      total: 3,
      matched: 2,
    });
    expect((await titles({ status: 'paused' })).events).toEqual(['Review PRs']);
    expect((await titles({ kind: 'cron' })).events).toEqual(['Review docs']);
    expect((await titles({ workspace: 'other' })).matched).toBe(0);
    const first = await titles({ limit: 2 });
    expect(first.events).toHaveLength(2);
    const rest = await titles({ limit: 2 }, first.cursor);
    expect(rest.events).toHaveLength(1);
    expect(rest.cursor).toBeUndefined();
    for (const bad of [{ status: 'nope' }, { limit: 0 }, { limit: 201 }, { extra: 1 }, { q: 'x'.repeat(201) }])
      await expect(f.global.list(0, 200000, undefined, undefined, bad)).rejects.toMatchObject({ status: 400 });
    await expect(f.global.list(0, 200000, 'garbage')).rejects.toMatchObject({
      status: 400,
    });
  });
  it('projects a delayed cron tick on the day it actually fires, not the previous nominal day', async () => {
    const f = await fixture();
    const midnight = Date.parse('2026-03-05T00:00:00Z');
    f.setNow(midnight - 3600_000);
    const event = await f.store.create(
      {
        ...draft,
        owner: f.session.owner,
        schedule: { kind: 'cron', expr: '59 23 * * *', tz: 'UTC', randomDelaySeconds: 3600 },
      },
      'cross-midnight',
    );
    expect(event.nominalDueAt).toBe(midnight - 60_000);
    expect(event.nextDueAt!).toBeGreaterThan(midnight);
    expect((await f.session.list(midnight - 3600_000, midnight, undefined, 'UTC')).events).toEqual([]);
    expect((await f.session.list(midnight, midnight + 3600_000, undefined, 'UTC')).events).toEqual([
      expect.objectContaining({ id: event.id, projectedDueAt: event.nextDueAt, occurrences: [event.nextDueAt] }),
    ]);
  });

  it('projects cron on each requested day in its timezone across daylight saving changes', async () => {
    const f = await fixture();
    f.setNow(Date.parse('2026-03-01T00:00:00Z'));
    const event = await f.session.create({
      ...draft,
      schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'America/New_York' },
    });
    for (const [day, expected] of [
      ['2026-03-07', '2026-03-07T14:00:00Z'],
      ['2026-03-08', '2026-03-08T13:00:00Z'],
      ['2026-03-09', '2026-03-09T13:00:00Z'],
    ]) {
      const from = Date.parse(`${day}T00:00:00Z`);
      expect((await f.session.list(from, from + 86400000)).events).toEqual([
        expect.objectContaining({
          id: event.id,
          projectedDueAt: Date.parse(expected!),
          cronLabel: 'Daily at 9:00 am New York time',
        }),
      ]);
    }
  });

  it('lists the first run of each local day in a timezone, for day grids', async () => {
    const f = await fixture();
    f.setNow(Date.parse('2026-03-01T00:00:00Z'));
    const event = await f.session.create({
      ...draft,
      schedule: { kind: 'cron', expr: '0 9,17 * * *', tz: 'America/New_York' },
    });
    // Local midnights in New York, across the spring-forward night.
    const from = Date.parse('2026-03-07T05:00:00Z');
    const to = Date.parse('2026-03-10T04:00:00Z');
    expect((await f.session.list(from, to, undefined, 'America/New_York')).events).toEqual([
      expect.objectContaining({
        id: event.id,
        occurrences: ['2026-03-07T14:00:00Z', '2026-03-08T13:00:00Z', '2026-03-09T13:00:00Z'].map(Date.parse),
        cronLabel: 'Custom recurrence New York time',
      }),
    ]);
    expect((await f.session.list(from, to)).events[0]).not.toHaveProperty('occurrences');
    await expect(f.session.list(from, to, undefined, 'Invalid/Zone')).rejects.toMatchObject({ status: 400 });
    await f.session.action(event.id, 'cancel');
    expect((await f.session.list(from, to, undefined, 'America/New_York')).events[0]).not.toHaveProperty('occurrences');
  });
});

it('updates schedules and targets only after validation, and projects paused interval history', async () => {
  const f = await fixture();
  f.setNow(Date.now());
  const event = await f.workspace.create(draft);
  const future = Date.now() + 86400000;
  const updated = await f.workspace.update(event.id, {
    title: 'Updated',
    target: { kind: 'existingSession', sessionId: 'sleeping' },
    schedule: { kind: 'once', at: future, tz: 'UTC' },
  });
  expect(updated).toMatchObject({
    title: 'Updated',
    revision: 2,
    target: { sessionId: 'sleeping' },
  });
  await expect(
    f.workspace.update(event.id, {
      target: { kind: 'existingSession', sessionId: 'foreign' },
    }),
  ).rejects.toMatchObject({ status: 403 });
  for (const schedule of [
    { kind: 'once', at: 1, tz: 'UTC' },
    { kind: 'cron', expr: 'invalid', tz: 'UTC' },
    { kind: 'cron', expr: '* * * * *', tz: 'Invalid/Zone' },
  ])
    await expect(f.workspace.update(event.id, { schedule })).rejects.toMatchObject({ status: 400 });
  expect((await f.store.get(event.id))?.revision).toBe(2);
  expect((await f.workspace.list(future, future + 1)).events).toEqual([
    expect.objectContaining({ id: event.id, projectedDueAt: future }),
  ]);
  const interval = await f.workspace.create(draft);
  await f.workspace.action(interval.id, 'pause');
  const from = f.now() + 3 * 86400000;
  const projected = (await f.workspace.list(from, from + 86400000)).events.find((e) => e.id === interval.id)!;
  expect(projected.status).toBe('paused');
  expect(projected.projectedDueAt).toBeGreaterThanOrEqual(from);
  expect(projected.projectedDueAt! - from).toBeLessThan(30000);
  expect((await f.global.targets()).sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId: 'foreign', asleep: false }),
      expect.objectContaining({ sessionId: 'sleeping', asleep: true }),
    ]),
  );
  // Inactive workspaces are listed for their names; they still refuse new sessions (see membership test).
  expect((await f.global.targets()).workspaces.map((w) => w.id)).toEqual(['workspace', 'other', 'inactive']);
});

it('refuses every change to a cancelled event so pause and resume cannot reopen it', async () => {
  const f = await fixture();
  const event = await f.workspace.create(draft);
  await f.workspace.action(event.id, 'cancel');
  for (const action of ['pause', 'resume', 'run-now', 'cancel'] as const)
    await expect(f.workspace.action(event.id, action)).rejects.toMatchObject({
      status: 409,
    });
  await expect(f.workspace.update(event.id, { title: 'Reopened' })).rejects.toMatchObject({ status: 409 });
  expect((await f.store.get(event.id))?.status).toBe('cancelled');
  expect(await f.workspace.history(event.id)).toEqual({ occurrences: [] });
});

it('keys plugin events by owner, package and external id, and lets people only pause, run or cancel them', async () => {
  const f = await fixture();
  const source = {
    packageName: '@agimon-ai/po-agiflow',
    externalId: 'standup',
  };
  await expect(f.global.writeSourced(source, draft, 'upsert')).rejects.toMatchObject({ status: 403 });
  const event = await f.session.writeSourced(source, draft, 'create');
  expect(event.source).toEqual(source);
  await expect(f.session.writeSourced(source, draft, 'create')).rejects.toMatchObject({ status: 409 });
  expect((await f.session.writeSourced(source, draft, 'upsert')).revision).toBe(event.revision);
  expect((await f.session.writeSourced(source, { ...draft, title: 'Renamed' }, 'upsert')).title).toBe('Renamed');
  expect(await f.workspace.listSourced(source.packageName)).toEqual([]);
  await expect(f.session.update(event.id, { title: 'Mine' })).rejects.toMatchObject({ status: 403 });
  expect((await f.session.action(event.id, 'pause')).status).toBe('paused');
  expect((await f.session.cancelSourced(source))?.status).toBe('cancelled');
  expect(f.abort).toHaveBeenCalledWith(event.id);
  expect(await f.session.cancelSourced({ ...source, externalId: 'missing' })).toBeUndefined();
});

it('checks plugin actions only where they can run and reports busy run-now as a conflict', async () => {
  const f = await fixture();
  const action = { launcherId: 'agiflow.sync', input: { board: 'main' } };
  const { prompt: _prompt, ...base } = draft;
  await expect(f.workspace.create({ ...base, action })).rejects.toMatchObject({
    status: 409,
  });
  const validate = vi.fn(async (next: { input: Record<string, unknown> }) => {
    if (next.input.board !== 'main') throw new Error('board must be main');
  });
  const session = f.scope(f.session.owner, validate);
  await expect(session.create({ ...base, action: { ...action, input: { board: 'x' } } })).rejects.toMatchObject({
    status: 400,
  });
  const event = await session.create({ ...base, action });
  expect(event.action).toEqual(action);
  await expect(session.create({ ...draft, action })).rejects.toMatchObject({
    status: 400,
  });
  validate.mockClear();
  await f.session.update(event.id, { title: 'Renamed', action });
  expect(validate).not.toHaveBeenCalled();
  f.scheduler.runNow.mockResolvedValueOnce({ state: 'skipped' });
  await expect(session.action(event.id, 'run-now')).rejects.toMatchObject({
    status: 409,
  });
});

it('roundtrips workflow text inputs, its own prompt and assignment, preserving omitted fields and clearing nulls', async () => {
  const f = await fixture();
  const { prompt: _prompt, ...base } = draft;
  const workflow = {
    key: 'daily/check',
    inputs: { board: 'main', count: '2' },
    prompt: 'Review this board',
  };
  const assignment = {
    profile: 'focused',
    domains: ['coding'],
    preset: 'copilot',
    modes: ['help'],
  };
  const event = await f.session.create({
    ...base,
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' },
    workflow,
    assignment,
  });
  expect(await f.store.get(event.id)).toEqual(event);
  expect(event).toMatchObject({ workflow, assignment });
  const renamed = await f.session.update(event.id, { title: 'Renamed' });
  expect(renamed).toMatchObject({ workflow, assignment });
  const cleared = await f.session.update(event.id, { assignment: null });
  expect(cleared).not.toHaveProperty('assignment');
  expect(cleared.workflow).toEqual(workflow);
  const promptEvent = await f.session.update(event.id, {
    workflow: null,
    prompt: 'Plain reminder',
  });
  expect(promptEvent).not.toHaveProperty('workflow');
  expect(promptEvent.prompt).toBe('Plain reminder');
  expect(await f.store.get(event.id)).toEqual(promptEvent);
});

it('requires exactly one strict execution and new-session targets for workflows or assignments', async () => {
  const f = await fixture();
  const { prompt: _prompt, ...base } = draft;
  const target = { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' };
  const workflow = { key: 'daily/check' };
  const action = { launcherId: 'sync', input: {} };
  for (const execution of [
    {},
    { prompt: 'Check', workflow },
    { prompt: 'Check', action },
    { workflow, action },
    { prompt: 'Check', workflow, action },
    { workflow: { ...workflow, inputs: { count: 2 } } },
    { workflow: { ...workflow, extra: true } },
    { prompt: 'Check', assignment: { extra: true } },
  ]) {
    await expect(f.session.create({ ...base, target, ...execution })).rejects.toMatchObject({ status: 400 });
  }
  await expect(f.session.create({ ...base, workflow })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.session.create({ ...draft, assignment: { profile: 'focused' } })).rejects.toMatchObject({
    status: 400,
  });
  expect(await f.store.list()).toEqual([]);
});

it('rejects invalid merged candidates without changing the event or queued work', async () => {
  const f = await fixture();
  const { prompt: _prompt, ...base } = draft;
  const event = await f.session.create({
    ...base,
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' },
    workflow: { key: 'daily/check' },
    assignment: { profile: 'focused' },
  });
  const queued = await f.store.runNow(event.id, f.now());
  f.scheduler.changed.mockClear();
  for (const patch of [
    { workflow: null },
    { prompt: 'Second driver' },
    { target: draft.target },
    { workflow: null, prompt: 'Check', target: draft.target },
  ]) {
    await expect(f.session.update(event.id, patch)).rejects.toMatchObject({
      status: 400,
    });
    expect(await f.store.get(event.id)).toEqual(event);
    expect(await f.store.getOccurrence(queued.occurrence.id)).toEqual(queued.occurrence);
  }
  expect(f.scheduler.changed).not.toHaveBeenCalled();
});

it('compares unchanged action values independently of nested key order without requiring a validator', async () => {
  const f = await fixture();
  const { prompt: _prompt, ...base } = draft;
  const validate = vi.fn(async () => undefined);
  const session = f.scope(f.session.owner, validate);
  const event = await session.create({
    ...base,
    action: {
      launcherId: 'sync',
      input: { board: 'main', options: { first: 1, second: 2 } },
    },
  });
  validate.mockClear();
  await expect(
    f.session.update(event.id, {
      title: 'Renamed',
      action: {
        input: { options: { second: 2, first: 1 }, board: 'main' },
        launcherId: 'sync',
      },
    }),
  ).resolves.toMatchObject({ title: 'Renamed' });
  expect(validate).not.toHaveBeenCalled();
  await expect(
    f.session.update(event.id, {
      action: { launcherId: 'sync', input: { board: 'other' } },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await f.store.get(event.id))?.action?.input.board).toBe('main');
});

it('hands an owned event change to a new session in its workspace and refuses other levels', async () => {
  const f = await fixture();
  const event = await f.global.create({
    ...draft,
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' },
  });
  await expect(f.global.ask(event.id, { request: '  Move it to 10am  ' })).resolves.toEqual({ sessionId: 'change' });
  const change = f.startChange.mock.calls[0]![0];
  expect(change).toMatchObject({
    eventId: event.id,
    workspaceId: 'workspace',
    cwd: '/repo',
    name: 'Change: Check',
  });
  expect(change.prompt).toContain('Move it to 10am');
  expect(change.prompt).toContain(`calendar.update('${event.id}'`);
  await expect(f.global.ask(event.id, { request: ' ' })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.workspace.ask(event.id, { request: 'x' })).rejects.toMatchObject({ status: 404 });
  const own = await f.session.create(draft);
  await expect(f.session.ask(own.id, { request: 'x' })).resolves.toEqual({
    sessionId: 'change',
  });
  expect(f.startChange.mock.calls[1]![0]).toMatchObject({
    workspaceId: 'workspace',
    cwd: '/repo',
  });
  await f.session.action(own.id, 'cancel');
  await expect(f.session.ask(own.id, { request: 'x' })).rejects.toMatchObject({
    status: 409,
  });
  expect(f.startChange).toHaveBeenCalledTimes(2);
});

it('asks for a change even when every session in the workspace sleeps', async () => {
  const f = await fixture();
  const event = await f.store.create({
    ...draft,
    owner: { level: 'global' },
    target: { kind: 'newSession', workspaceId: 'inactive', cwd: '/inactive' },
  });
  await expect(f.global.ask(event.id, { request: 'Move it' })).resolves.toEqual({ sessionId: 'change' });
  expect(f.startChange.mock.calls[0]![0]).toMatchObject({
    workspaceId: 'inactive',
    cwd: '/inactive',
  });
});

it('pages the catalogue by id, filters, and shows peers as busy only when asked', async () => {
  const f = await fixture();
  const own = await f.session.create({
    ...draft,
    title: 'Mine',
    prompt: 'secret mine',
  });
  const sibling = f.scope({
    level: 'session',
    workspaceId: 'workspace',
    sessionId: 'sibling',
  });
  const peer = await sibling.create({
    ...draft,
    title: 'Theirs',
    prompt: 'secret theirs',
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  const foreign = f.scope({
    level: 'session',
    workspaceId: 'other',
    sessionId: 'foreign',
  });
  await foreign.create({
    ...draft,
    title: 'Far',
    target: { kind: 'existingSession', sessionId: 'foreign' },
  });

  const mine = await f.session.page();
  expect(mine.events.map((e) => e.id)).toEqual([own.id]);
  expect(mine.events[0]).toMatchObject({ view: 'full', prompt: 'secret mine', scheduleLabel: 'Every 30s' });

  const seen = await f.session.page({}, true);
  expect(seen.events.map((e) => e.id).sort()).toEqual([own.id, peer.id].sort());
  const busy = seen.events.find((e) => e.id === peer.id)!;
  expect(busy).toEqual({
    view: 'busy',
    id: peer.id,
    title: 'Theirs',
    nextDueAt: peer.nextDueAt,
    status: 'active',
    schedule: 'Every 30s',
    owner: { sessionId: 'sibling', name: 'Workspace session' },
  });
  expect(JSON.stringify(busy)).not.toContain('secret');
  await sibling.update(peer.id, { title: 'secret theirs' });
  await sibling.update(peer.id, { prompt: 'new private prompt' });
  const peerPage = await f.session.page({ sessionId: 'sibling' }, true);
  expect(peerPage.events).toMatchObject([{ view: 'busy', title: 'Scheduled event' }]);
  expect(JSON.stringify(peerPage)).not.toContain('secret');
  expect(JSON.stringify(peerPage)).not.toContain('new private prompt');
  await sibling.update(peer.id, { title: 'Team sync' });
  expect((await f.session.page({ sessionId: 'sibling' }, true)).events).toMatchObject([
    { view: 'busy', title: 'Team sync' },
  ]);
  // Simulate an older event whose current title could have come from an earlier prompt.
  await f.db.run(
    `UPDATE ${bundles[0].prefix}_events SET data = json_remove(data, '$.peerTitleSafe') WHERE id = ?`,
    peer.id,
  );
  await sibling.update(peer.id, { prompt: 'another private prompt' });
  expect((await f.session.page({ sessionId: 'sibling' }, true)).events).toMatchObject([
    { view: 'busy', title: 'Scheduled event' },
  ]);
  expect((await f.workspace.page({}, true)).events.every((e) => e.view === 'full')).toBe(true);

  const all = await f.global.page({ limit: 2 });
  expect(all.events).toHaveLength(2);
  expect(all.events.map((e) => e.id)).toEqual(all.events.map((e) => e.id).sort());
  const next = await f.global.page({ limit: 2, cursor: all.cursor });
  expect(next.events).toHaveLength(1);
  expect(next.cursor).toBeUndefined();
  expect((await f.global.page({ workspaceId: 'other' })).events).toHaveLength(1);
  expect((await f.global.page({ sessionId: 'sibling' })).events.map((e) => e.id)).toEqual([peer.id]);
  expect((await f.global.page({ status: 'paused' })).events).toHaveLength(0);

  // Search and schedule kind narrow the same page.
  expect((await f.session.page({ q: 'SECRET MINE' })).events.map((e) => e.id)).toEqual([own.id]);
  expect((await f.global.page({ kind: 'interval' })).events).toHaveLength(3);
  expect((await f.global.page({ kind: 'cron' })).events).toHaveLength(0);
  // A peer's busy row matches only what it shows: never its prompt, nor a title it hides.
  expect((await f.session.page({ q: 'another private' }, true)).events).toEqual([]);
  expect((await f.session.page({ q: 'team' }, true)).events).toEqual([]);
  expect((await f.session.page({ q: 'scheduled event' }, true)).events.map((e) => e.id)).toEqual([peer.id]);
});

it('labels a one-off event in its own timezone, never in UTC', async () => {
  const f = await fixture();
  // 22:30 UTC on 30 November is 09:30 on 1 December in Sydney (daylight time).
  const once = await f.session.create({
    ...draft,
    title: 'Morning check',
    schedule: { kind: 'once', at: Date.UTC(2099, 10, 30, 22, 30), tz: 'Australia/Sydney' },
  });
  expect((await f.session.page({ kind: 'once' })).events).toMatchObject([
    { id: once.id, scheduleLabel: 'Once at 2099-12-01 09:30 (Australia/Sydney)' },
  ]);
});

it('filters by owner level and a next-run range given as epoch ms or ISO time with an offset', async () => {
  const f = await fixture();
  const once = await f.session.create({
    ...draft,
    title: 'Morning check',
    schedule: { kind: 'once', at: Date.UTC(2099, 10, 30, 22, 30), tz: 'Australia/Sydney' },
  });
  const team = await f.workspace.create({ ...draft, title: 'Team' });
  const ids = async (filters: Record<string, unknown>) => (await f.global.page(filters)).events.map((e) => e.id);
  expect(await ids({ ownerLevel: 'workspace' })).toEqual([team.id]);
  expect(await ids({ ownerLevel: 'session' })).toEqual([once.id]);
  // The Sydney day 1 December 2099 holds the one-off; the interval event runs long before it.
  expect(await ids({ from: '2099-12-01T00:00+11:00', to: '2099-12-02T00:00+11:00' })).toEqual([once.id]);
  expect(await ids({ to: Date.UTC(2099, 10, 30, 22, 30) })).toEqual([team.id]);
  expect(await ids({ from: Date.UTC(2099, 10, 30, 22, 31) })).toEqual([]);
  // A time without an offset would depend on the server's zone, so it is refused.
  for (const bad of [{ from: '2099-12-01T00:00' }, { from: 'tomorrow' }, { from: 2, to: 1 }, { ownerLevel: 'host' }])
    await expect(f.global.page(bad)).rejects.toMatchObject({ status: 400 });
});
it('rejects unknown filters, bad cursors, and scope escapes', async () => {
  const f = await fixture();
  await expect(f.global.page({ role: 'admin' })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.global.page({ limit: 201 })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.global.page({ kind: 'weekly' })).rejects.toMatchObject({ status: 400 });
  await expect(f.global.page({ q: 'x'.repeat(201) })).rejects.toMatchObject({ status: 400 });
  await expect(f.global.page({ cursor: '!!' })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.workspace.page({ workspaceId: 'other' })).rejects.toMatchObject({ status: 403 });
  await expect(f.session.page({ sessionId: 'sibling' })).rejects.toMatchObject({
    status: 403,
  });
  await expect(f.session.page({ sessionId: 'sibling' }, true)).resolves.toMatchObject({ events: [] });
});
