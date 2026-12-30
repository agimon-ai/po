import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { CALENDAR_HOST_SQL } from '../../../src/constants/calendar';
import { createCalendarCloudAuthority, createCalendarRemoteRoot } from '../../../src/exports/edge';
import type { CalendarCloudRequest, CalendarCloudSessions } from '../../../src/services/calendarCloud/type';
import { CALENDAR_HOST_INDEX_SQL } from '../../../src/services/calendarSql';
import { createCalendarWakeProvider } from '../../../src/services/calendarWake';
import { fixtureDatabase } from './calendarTestSupport';

const SESSION = { level: 'session' as const, workspaceId: 'w', sessionId: 's1' };

async function cloudFixture(tracked = false) {
  const f = fixtureDatabase();
  onTestFinished(() => f.poDb.close());
  if (tracked) {
    await f.db.exec([...CALENDAR_HOST_SQL, ...CALENDAR_HOST_INDEX_SQL].join(';'));
    await f.db.exec('UPDATE calendar_queue_sequence SET value = 48');
  }
  const rows = [{ sessionId: 's1', workspaceId: 'w', name: 'One', live: false }];
  const row = (id: string) => rows.find((entry) => entry.sessionId === id)!;
  const sessions = {
    workspaces: () => [{ id: 'w', name: 'Work' }],
    sessions: () => rows,
    create: vi.fn(async ({ workspaceId, name }: { workspaceId: string; name: string }) => {
      rows.push({ sessionId: 'created', workspaceId, name, live: false });
      return { sessionId: 'created' };
    }),
    wakeWorker: vi.fn<NonNullable<CalendarCloudSessions['wakeWorker']>>().mockResolvedValue('busy'),
    wake: vi.fn(async (id: string) => {
      row(id).live = true;
    }),
    state: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
    prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    release: vi.fn(async (id: string) => {
      row(id).live = false;
      return true;
    }),
    run: vi.fn(async () => ({ summary: 'ran in the session' })),
    cancel: vi.fn(async () => undefined),
  } satisfies CalendarCloudSessions;
  const armWorker = vi.fn();
  const armRetention = vi.fn();
  const authority = await createCalendarCloudAuthority({
    armWorker,
    armRetention,
    database: f.db,
    hostId: 'cloud',
    sessionDirectory: '/workspace',
    now: f.now,
    arm: vi.fn(),
    client: { hostId: () => 'cloud', saveGrant: vi.fn(), fire: vi.fn() },
    sessions,
    onError: vi.fn(),
  });
  // The session's own view, over the same structured-clone boundary a Durable Object RPC has.
  const remote = createCalendarRemoteRoot(
    async (request) => structuredClone(await authority.handle(structuredClone(request))),
    vi.fn(),
  );
  const root = remote.forOwner(SESSION);
  return { f, sessions, authority, root, scope: root.scope, armWorker, armRetention };
}

describe('cloud calendar authority', () => {
  it('opens a previously initialized DO without losing queue state or replaying host DDL', async () => {
    const { f, authority } = await cloudFixture(true);
    await authority.close();
    expect(await f.db.get('SELECT value FROM calendar_queue_sequence')).toEqual({ value: 48 });
    expect(await f.db.all('SELECT expires_at FROM calendar_queue_requests')).toEqual([]);
    expect(await f.db.all('SELECT eligible_retry_at FROM calendar_outbox')).toEqual([]);
    expect(await f.db.all('SELECT wake_due_at FROM calendar_pending_wakes')).toEqual([]);
  });

  it('initializes only its isolated host tables and never closes the DO port', async () => {
    const { f, authority } = await cloudFixture();
    await authority.close();
    const tables = (await f.db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='table'")).map(
      (row) => row.name,
    );
    expect(tables).toContain('calendar_events');
    expect(tables).not.toContain('calendar_worker_inbox');
    expect(tables).not.toContain('calendar_migrations');
  });
  it('bounds retention across requests and completed history without deleting live work', async () => {
    const { f, authority, armRetention } = await cloudFixture();
    try {
      const request = f.native.prepare('INSERT INTO calendar_queue_requests(id,data,expires_at) VALUES(?,?,?)');
      const occurrence = f.native.prepare(
        'INSERT INTO calendar_occurrences(id,event_id,revision,due_at,data) VALUES(?,?,?,?,?)',
      );
      for (let i = 0; i < 202; i++) {
        request.run(String(i), '{}', i === 201 ? f.now() + 100 : f.now());
        occurrence.run(String(i), 'a', 1, i, JSON.stringify({ state: 'succeeded' }));
      }
      occurrence.run('live', 'a', 1, -1, JSON.stringify({ state: 'running', centralJob: { phase: 'unknown' } }));
      occurrence.run('other', 'b', 1, 0, JSON.stringify({ state: 'failed' }));
      await f.db.run("INSERT INTO calendar_index_state(name,cursor) VALUES('retention','')");
      await f.db.run("INSERT INTO calendar_queue_reservations(occurrence_id,data) VALUES('live','{}'),('2','{}')");
      await authority.alarm();
      expect(await f.db.get('SELECT count(*) AS n FROM calendar_queue_requests')).toEqual({ n: 2 });
      expect(armRetention).toHaveBeenLastCalledWith(f.now());
      for (let i = 0; i < 4; i++) await authority.alarm();
      expect(await f.db.all('SELECT occurrence_id FROM calendar_queue_reservations')).toEqual([
        { occurrence_id: 'live' },
      ]);
      expect(
        await f.db.get(
          "SELECT COUNT(*) AS n, MIN(due_at) AS first FROM calendar_occurrences WHERE event_id='a' AND id<>'live'",
        ),
      ).toEqual({ n: 200, first: 2 });
      expect(await f.db.all('SELECT id FROM calendar_occurrences WHERE due_at<2 ORDER BY id')).toEqual([
        { id: 'live' },
        { id: 'other' },
      ]);
      expect(armRetention).toHaveBeenLastCalledWith(f.now() + 100);
    } finally {
      await authority.close();
    }
  });
  it('keeps worker backoff on registration refresh but replaces obsolete scopes', async () => {
    const { authority, f } = await cloudFixture();
    const identity = {
      hostId: 'cloud',
      workspaceId: 'w',
      sessionId: 's1',
      principal: { issuer: 'issuer', subject: 'person' },
      setupDigest: 'setup',
    };
    try {
      await authority.workerLanes(identity);
      await f.db.run('UPDATE calendar_lane_worker_scopes SET next_retry_at_ms=123');
      await authority.workerLanes(identity);
      expect(await f.db.get('SELECT MIN(next_retry_at_ms) AS deadline FROM calendar_lane_worker_scopes')).toEqual({
        deadline: 123,
      });
      await authority.workerLanes({ ...identity, setupDigest: 'new' });
      expect(
        await f.db.all(
          'SELECT setup,host,security_scope,next_retry_at_ms FROM calendar_lane_worker_scopes ORDER BY host',
        ),
      ).toEqual(['', 'cloud'].map((host) => ({ setup: 'new', host, security_scope: '*', next_retry_at_ms: 0 })));
    } finally {
      await authority.close();
    }
  });
  it.each([true, false])(
    'backs off pinned wakes and rotates available workers for unpinned jobs (pinned=%s)',
    async (pinned) => {
      const { authority, sessions, f, armWorker } = await cloudFixture();
      const identity = {
        hostId: 'cloud',
        workspaceId: 'w',
        sessionId: 's1',
        principal: { issuer: 'issuer', subject: 'person' },
        setupDigest: 'setup',
      };
      const lane = { setupDigest: 'setup', securityScope: 'private', targetHostId: 'cloud' };
      try {
        await authority.workerLanes(identity);
        await authority.workerLanes({ ...identity, sessionId: 's2' });
        expect(f.native.prepare('SELECT COUNT(*) AS n FROM calendar_lane_worker_scopes').get()).toEqual({ n: 4 });
        const created = await authority.machineCall(
          { ...identity, securityScope: 'private' },
          {
            owner: SESSION,
            method: 'create',
            setupDigest: 'setup',
            args: [
              {
                prompt: 'Check',
                title: 'Check',
                schedule: { kind: 'interval', seconds: 30 },
                target: pinned
                  ? { kind: 'existingSession', sessionId: 's1' }
                  : { kind: 'newSession', workspaceId: 'w', cwd: '/workspace' },
              },
            ],
          },
        );
        if (!created.ok) throw new Error(created.error);
        const event = created.value as { id: string };
        await authority.alarm();
        expect(sessions.wakeWorker).toHaveBeenCalledWith('s1', lane);
        expect(armWorker).toHaveBeenLastCalledWith(f.now() + (pinned ? 1000 : 0));
        const retry = () => f.native.prepare('SELECT retry_attempts,wake_due_at FROM calendar_pending_wakes').get();
        expect(retry()).toEqual({ retry_attempts: 1, wake_due_at: f.now() + (pinned ? 1000 : 0) });
        await authority.alarm();
        if (pinned) {
          expect(sessions.wakeWorker).toHaveBeenCalledTimes(1);
          f.setNow(f.now() + 1000);
          await authority.alarm();
        }
        expect(sessions.wakeWorker).toHaveBeenLastCalledWith(pinned ? 's1' : 's2', lane);
        expect(retry()).toMatchObject({ retry_attempts: 2 });
        const picked = await authority.worker(
          { ...identity, securityScope: 'private' },
          { operation: 'receive', input: { requestId: 'claim', lane } },
        );
        expect(picked).toMatchObject({ status: 'reserved', occurrence: { eventId: event.id } });
        expect(retry()).toBeUndefined();
        expect(armWorker).toHaveBeenLastCalledWith(undefined);
        expect(f.native.prepare('SELECT phase,deadline_ms FROM calendar_actionable_deadlines').get()).toEqual({
          phase: 'reserved',
          deadline_ms: f.now() + 30000,
        });
      } finally {
        await authority.close();
      }
    },
  );
  it('reads paused event details remotely only when visible to the session', async () => {
    const { authority, root, scope } = await cloudFixture();
    const api = root.api.start({ scope: 'session', onNotice: vi.fn() });
    const read = (id: string) => api.fetch(new Request(`https://po.test/events/${id}`));
    try {
      const event = await scope.create({
        title: 'Paused check-in',
        prompt: 'Check the build',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      await scope.action(event.id, 'pause');
      const response = await read(event.id);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: event.id, status: 'paused' });
      const other = root.forOwner({ ...SESSION, sessionId: 's2' }).api.start({ scope: 'session', onNotice: vi.fn() });
      expect((await other.fetch(new Request(`https://po.test/events/${event.id}`))).status).toBe(404);
    } finally {
      await authority.close();
    }
  });

  it('reads the exact owned schedule through the authority and its occurrence history', async () => {
    const { authority, root, scope } = await cloudFixture();
    try {
      const event = await scope.create({
        title: 'Owned check-in',
        prompt: 'Check the build',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      const schedule = await root.ownedSchedule!();
      expect(schedule.status).toBe('ok');
      if (schedule.status !== 'ok') throw new Error(schedule.reason);
      expect(schedule.events).toEqual([event]);
      expect(await schedule.busy(event.id)).toBe(false);
    } finally {
      await authority.close();
    }
  });

  it('keeps host-qualified authoritative events and checks every history page for open occurrences', async () => {
    const { authority, scope } = await cloudFixture();
    try {
      const event = await scope.create({
        title: 'Qualified check-in',
        prompt: 'Check the build',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      const qualified = { ...event, owner: { ...SESSION, hostId: 'admitted-host' } };
      const occurrence = {
        id: 'fire',
        eventId: event.id,
        revision: 1,
        dueAt: 1,
        skippedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const call = vi.fn(async ({ owner, method, args }: CalendarCloudRequest) => {
        expect(owner).toEqual(SESSION);
        if (method === 'listOwned')
          return {
            ok: true as const,
            value: [qualified, { ...qualified, id: 'peer', owner: { ...qualified.owner, sessionId: 'peer' } }],
          };
        expect(method).toBe('history');
        expect(args[0]).toBe(event.id);
        return {
          ok: true as const,
          value: args[1]
            ? { occurrences: [{ ...occurrence, state: 'running' }] }
            : { occurrences: [{ ...occurrence, state: 'succeeded' }], cursor: 'next' },
        };
      });
      const remote = createCalendarRemoteRoot(call, vi.fn()).forOwner(SESSION);
      const schedule = await remote.ownedSchedule!();
      expect(schedule.status).toBe('ok');
      if (schedule.status !== 'ok') throw new Error(schedule.reason);
      expect(schedule.events).toEqual([event]);
      expect(await schedule.busy(event.id)).toBe(true);
      expect(call).toHaveBeenCalledTimes(3);
      const provider = createCalendarWakeProvider({
        owner: SESSION,
        ownedSchedule: () => remote.ownedSchedule!(),
      });
      expect(await provider.records(event.nextDueAt!, 60_000)).toEqual([
        expect.objectContaining({ title: event.title, covers: true }),
      ]);
    } finally {
      await authority.close();
    }
  });

  it('reports an unavailable authority without falling back to a visible or empty schedule', async () => {
    const call = vi.fn(async () => ({ ok: false as const, error: 'Private authority diagnostic.' }));
    const remote = createCalendarRemoteRoot(call, vi.fn()).forOwner(SESSION);
    await expect(remote.ownedSchedule!()).resolves.toEqual({
      status: 'unavailable',
      reason: 'Calendar schedule is unavailable.',
    });
    expect(call).toHaveBeenCalledExactlyOnceWith({ owner: SESSION, method: 'listOwned', args: [] });
  });

  it('forwards only the request-local admitted member on event writes', async () => {
    const call = vi.fn(async () => ({ ok: true as const, value: {} }));
    const remote = createCalendarRemoteRoot(call, vi.fn()).forOwner(SESSION);
    const mounted = remote.api.start({ scope: 'session', onNotice: vi.fn() });
    const member = { issuer: 'https://po.test', subject: 'enabler', org: 'team' };
    const body = { title: 'A check-in', enablingMember: { ...member, subject: 'forged' } };
    const create = () => new Request('https://po.test/events', { method: 'POST', body: JSON.stringify(body) });
    expect((await mounted.fetch(create(), member)).status).toBe(201);
    expect((await mounted.fetch(create())).status).toBe(201);
    expect(
      (
        await mounted.fetch(
          new Request('https://po.test/events/event', {
            method: 'PATCH',
            body: JSON.stringify(body),
          }),
          member,
        )
      ).status,
    ).toBe(200);
    expect(call.mock.calls).toEqual([
      [{ owner: SESSION, method: 'create', args: [body], actionChecked: false }, member],
      [{ owner: SESSION, method: 'create', args: [body], actionChecked: false }],
      [{ owner: SESSION, method: 'update', args: ['event', body], actionChecked: false }, member],
    ]);
  });

  it('wakes a sleeping session, prompts it, waits for its report and releases it', async () => {
    const { sessions, authority, scope } = await cloudFixture();
    try {
      const event = await scope.create({
        title: 'Check',
        prompt: 'Check the build',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      await scope.action(event.id, 'run-now');
      await expect.poll(async () => (await scope.history(event.id)).occurrences[0]?.state).toBe('succeeded');
      expect(sessions.wake).toHaveBeenCalledWith('s1');
      expect(sessions.prompt).toHaveBeenCalledWith('s1', 'Check the build');
      expect(sessions.release).toHaveBeenCalledWith('s1');
    } finally {
      await authority.close();
    }
  });

  it('honors the persisted delay in the Cloud alarm rather than firing at the nominal time', async () => {
    const { f, sessions, authority, scope } = await cloudFixture();
    try {
      const at = f.now() + 60_000;
      const event = await scope.create({
        title: 'Delayed brief',
        prompt: 'Draft a brief',
        schedule: { kind: 'once', at, tz: 'UTC', randomDelaySeconds: 3600 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      expect(event.nominalDueAt).toBe(at);
      expect(event.nextDueAt!).toBeGreaterThan(at);
      f.setNow(event.nextDueAt! - 1);
      await authority.alarm();
      expect(sessions.prompt).not.toHaveBeenCalled();
      f.setNow(event.nextDueAt!);
      await authority.alarm();
      await expect
        .poll(async () => (await scope.history(event.id)).occurrences[0])
        .toMatchObject({
          nominalAt: at,
          dueAt: event.nextDueAt,
          state: 'succeeded',
        });
      expect(sessions.prompt).toHaveBeenCalledExactlyOnceWith('s1', 'Draft a brief');
    } finally {
      await authority.close();
    }
  });

  it('runs a session-owned workflow through its owner without placing a Calendar session', async () => {
    const { sessions, authority, scope } = await cloudFixture();
    try {
      const event = await scope.create({
        title: 'Nightly',
        workflow: { key: 'nightly' },
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'newSession', workspaceId: 'w', cwd: '/workspace' },
      });
      await scope.action(event.id, 'run-now');
      await expect
        .poll(async () => (await scope.history(event.id)).occurrences[0])
        .toMatchObject({ state: 'succeeded', sessionId: 's1', summary: 'ran in the session' });
      expect(sessions.create).not.toHaveBeenCalled();
      expect(sessions.wake).toHaveBeenCalledExactlyOnceWith('s1');
      expect(sessions.run).toHaveBeenCalledExactlyOnceWith(
        's1',
        expect.objectContaining({ id: event.id }),
        expect.objectContaining({ eventId: event.id, sessionId: 's1' }),
      );
      expect(sessions.release).not.toHaveBeenCalled();
    } finally {
      await authority.close();
    }
  });

  it('keeps request errors and their status across the object boundary', async () => {
    const { authority, scope, sessions } = await cloudFixture();
    try {
      const assigned = await scope.create({
        title: 'Assigned',
        prompt: 'Go',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'newSession', workspaceId: 'w', cwd: '/workspace' },
        assignment: { preset: 'default', profile: 'worker', domains: ['dev'], modes: ['help'] },
      });
      await scope.action(assigned.id, 'run-now');
      await expect.poll(() => sessions.create.mock.calls.length).toBe(1);
      expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ selection: assigned.assignment }));
      await expect(
        scope.create({
          title: 'Elsewhere',
          prompt: 'Go',
          schedule: { kind: 'interval', seconds: 30 },
          target: { kind: 'newSession', workspaceId: 'w', cwd: '/tmp' },
        }),
      ).rejects.toMatchObject({ status: 400, message: 'Cloud sessions start in /workspace.' });
      await expect(
        scope.create({
          title: 'Other session',
          prompt: 'Go',
          schedule: { kind: 'interval', seconds: 30 },
          target: { kind: 'existingSession', sessionId: 'someone-else' },
        }),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      await authority.close();
    }
  });

  it('only lets the session an Ask Po grant was made for change that event', async () => {
    const { sessions, authority, f } = await cloudFixture();
    try {
      const global = authority.root.scope;
      const event = await global.create({
        title: 'Global',
        prompt: 'Go',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 's1' },
      });
      const { sessionId } = await global.ask(event.id, { request: 'Make it hourly' });
      expect(sessionId).toBe('created');
      expect(sessions.prompt).toHaveBeenCalledWith('created', expect.stringContaining('Make it hourly'));
      const asked = { level: 'session' as const, workspaceId: 'w', sessionId: 'created' };
      expect(await authority.handle({ owner: asked, method: 'changeScope', args: ['created', event.id] })).toEqual({
        ok: true,
        value: { level: 'global' },
      });
      expect(await authority.handle({ owner: SESSION, method: 'changeScope', args: ['created', event.id] })).toEqual({
        ok: true,
        value: undefined,
      });
      expect(f.now()).toBeGreaterThan(0);
    } finally {
      await authority.close();
    }
  });

  it('binds creator provenance to the verified producer and never takes a hosted caller’s profile from the draft', async () => {
    const { authority } = await cloudFixture();
    const context = {
      hostId: 'node',
      workspaceId: 'local-workspace',
      sessionId: 'local-session',
      principal: { issuer: 'issuer', subject: 'person' },
      securityScope: 'person-scope',
      setupDigest: 'resolved-profile',
    };
    const { hostId, workspaceId, sessionId } = context;
    const creator = { hostId, workspaceId, sessionId };
    const request = (createdBy: typeof creator & { profile?: string }) => ({
      owner: { level: 'session' as const, workspaceId, sessionId },
      method: 'create' as const,
      args: [
        {
          title: 'Central job',
          prompt: 'Check',
          createdBy,
          schedule: { kind: 'interval', seconds: 30 },
          target: { kind: 'existingSession', sessionId },
        },
      ],
    });
    try {
      for (const mismatch of [{ hostId: 'other' }, { workspaceId: 'other' }, { sessionId: 'other' }]) {
        await expect(authority.machineCall(context, request({ ...creator, ...mismatch }))).resolves.toMatchObject({
          ok: false,
          status: 403,
        });
      }
      await expect(authority.machineCall(context, request({ ...creator, profile: 'unverified' }))).resolves.toEqual({
        ok: true,
        audit: expect.objectContaining({ action: 'create', producer: 'po-calendar' }),
        value: expect.objectContaining({ createdBy: creator }),
      });
      const attested = await authority.machineCall(
        { ...context, sessionId: undefined },
        request({ ...creator, profile: 'applied' }),
      );
      expect(attested).toMatchObject({ ok: true, value: { createdBy: { ...creator, profile: 'applied' } } });
    } finally {
      await authority.close();
    }
  });

  it('stores only the separately admitted hosted profile grant, never a claim in Calendar input', async () => {
    const { authority, f } = await cloudFixture();
    const principal = { issuer: 'https://po.test', subject: 'creator' };
    const context = { ...SESSION, hostId: 'cloud', principal, setupDigest: 'setup', securityScope: 'private' };
    const draft = {
      title: 'Check-in',
      prompt: 'Read the status',
      schedule: { kind: 'interval', seconds: 30 },
      target: { kind: 'existingSession', sessionId: SESSION.sessionId },
    };
    const request = { owner: SESSION, method: 'create', setupDigest: context.setupDigest, args: [draft] } as const;
    const create = { ...request, args: [...request.args] };
    const grant = {
      member: { ...principal, subject: 'enabler', org: 'team' },
      pin: { ref: { scope: 'org' as const, id: 'writer' }, version: 1, personaPrompt: 'Owner-only persona' },
    };
    const rows = () => f.native.prepare('SELECT data FROM calendar_profile_grants').all();
    try {
      const forged = { ...create, profileGrant: grant };
      expect(await authority.machineCall(context, forged)).toMatchObject({ ok: true });
      expect(rows()).toEqual([]);
      expect(await authority.machineCall({ ...context, sessionId: 'peer' }, create, grant)).toMatchObject({
        ok: false,
        status: 403,
      });
      const created = await authority.machineCall(context, create, grant);
      expect(created).toMatchObject({ ok: true, value: { createdBy: { sessionId: SESSION.sessionId } } });
      expect(JSON.stringify(created)).not.toContain(grant.pin.personaPrompt);
      expect(rows()).toEqual([{ data: JSON.stringify(grant) }]);
    } finally {
      await authority.close();
    }
  });
  it('queues an authenticated local-origin job without opening its paths or dispatching it locally', async () => {
    const { authority, sessions, f } = await cloudFixture();
    const principal = { issuer: 'issuer', subject: 'person' };
    const context = {
      hostId: 'node',
      workspaceId: 'local-workspace',
      principal,
      securityScope: 'person-scope',
      setupDigest: 'resolved-profile',
    };
    try {
      const created = await authority.machineCall(context, {
        owner: { level: 'session', workspaceId: context.workspaceId, sessionId: 'local-session' },
        method: 'create',
        args: [
          {
            title: 'Central local job',
            prompt: 'Check',
            schedule: { kind: 'interval', seconds: 30 },
            target: { kind: 'existingSession', sessionId: 'local-session' },
            centralJob: {
              origin: { hostId: 'forged', owner: { level: 'global' } },
              lane: { securityScope: 'forged', setupDigest: 'forged' },
            },
          },
        ],
      });
      expect(created.ok).toBe(true);
      const event = (created as { ok: true; value: import('../../../src/types/calendar').CalendarEvent }).value;
      expect(event).toMatchObject({
        homeHostId: 'cloud',
        owner: { hostId: 'node' },
        target: { hostId: 'node' },
        centralJob: {
          origin: { hostId: 'node', principal },
          lane: { securityScope: context.securityScope, setupDigest: context.setupDigest, targetHostId: 'node' },
        },
      });
      await authority.alarm();
      expect(sessions.prompt).not.toHaveBeenCalled();
      expect(sessions.wakeWorker).not.toHaveBeenCalled();
      expect(f.native.prepare('SELECT local_wake_eligible,external_eligible FROM calendar_pending_jobs').get()).toEqual(
        { local_wake_eligible: 0, external_eligible: 1 },
      );
      expect(f.native.prepare('SELECT * FROM calendar_pending_wakes').get()).toBeUndefined();
      const lanes = await authority.workerLanes(context);
      expect(lanes).toHaveLength(1);
      expect(await authority.workerLanes({ ...context, workspaceId: 'another-workspace' })).toEqual([]);
      expect(await authority.workerLanes({ ...context, principal: { ...principal, subject: 'other' } })).toEqual([]);
      const reserved = await authority.worker(context, {
        operation: 'receive',
        input: { requestId: 'pickup', lane: event.centralJob!.lane },
      });
      if (reserved.status !== 'reserved') throw new Error('Expected reservation');
      expect(
        await authority.worker(context, { operation: 'start', input: { ...reserved.reservation, requestId: 'start' } }),
      ).toMatchObject({ status: 'started' });
      expect(await f.db.get('SELECT COUNT(*) AS n FROM calendar_queue_reservations')).toEqual({ n: 1 });
      expect(
        await authority.worker(context, {
          operation: 'settle',
          input: { ...reserved.reservation, requestId: 'settle', result: { state: 'succeeded', summary: 'done' } },
        }),
      ).toMatchObject({ status: 'settled' });
      expect(await f.db.all('SELECT occurrence_id FROM calendar_queue_reservations')).toEqual([]);
      expect(await f.db.all('SELECT event_id FROM calendar_history_dirty')).toEqual([{ event_id: event.id }]);
      const other = { ...context, principal: { ...principal, subject: 'other' } };
      expect(
        await authority.machineCall(other, { owner: { level: 'global' }, method: 'get', args: [event.id] }),
      ).toEqual({ ok: true, value: undefined });
      expect(
        (
          await authority.root
            .forOwner({ level: 'global', principal: other.principal })
            .scope.list(f.now(), f.now() + 60000)
        ).events,
      ).toEqual([]);
      expect(
        await authority.machineCall(context, {
          owner: event.owner,
          method: 'action',
          args: [event.id, 'invalid-action'],
        }),
      ).toMatchObject({ ok: false, status: 400 });
      expect((await authority.root.store.get(event.id))?.status).toBe('active');
      expect(
        await authority.machineCall(context, {
          owner: event.owner,
          method: 'writeSourced',
          args: [{ packageName: 'x' }, {}, 'upsert'],
        }),
      ).toMatchObject({ ok: false, status: 400 });
      // A session's stop asks for an Ask Po grant first; a machine caller has none and keeps its own scope.
      expect(
        await authority.machineCall(context, { owner: event.owner, method: 'changeScope', args: ['s', event.id] }),
      ).toEqual({ ok: true, value: undefined });
      expect(
        await authority.machineCall(context, { owner: event.owner, method: 'ask', args: [event.id] }),
      ).toMatchObject({ ok: false, status: 409 });
    } finally {
      await authority.close();
    }
  });
  it('competes for portable work across workspaces without weakening private access or changing setup on policy edits', async () => {
    const { authority, sessions } = await cloudFixture();
    const source = {
      hostId: 'node-a',
      workspaceId: 'source-workspace',
      principal: { issuer: 'issuer', subject: 'person' },
      securityScope: 'person-scope',
      setupDigest: 'applied-setup',
    };
    const receiver = { ...source, hostId: 'node-b', workspaceId: 'receiver-workspace' };
    const stranger = { ...receiver, principal: { ...source.principal, subject: 'other' } };
    const owner = { level: 'session' as const, workspaceId: source.workspaceId, sessionId: 'source-session' };
    try {
      for (const method of ['create', 'writeSourced', 'update'] as const)
        expect(
          await authority.machineCall(source, { owner, method, setupDigest: 'different', args: [] }),
        ).toMatchObject({ ok: false, status: 403 });
      const created = await authority.machineCall(source, {
        owner,
        setupDigest: source.setupDigest,
        method: 'create',
        args: [
          {
            title: 'Portable',
            prompt: 'Check',
            schedule: { kind: 'interval', seconds: 30 },
            assignment: { profile: 'portable-profile' },
            target: { kind: 'newSession', workspaceId: source.workspaceId, cwd: '/source/repository' },
            centralJob: { portable: true },
          },
        ],
      });
      if (!created.ok) throw new Error(created.error);
      const event = created.value as import('../../../src/types/calendar').CalendarEvent;
      expect(await authority.workerLanes(receiver)).toHaveLength(1);
      expect(await authority.workerLanes(stranger)).toEqual([]);
      expect(
        await authority.machineCall(source, { owner, method: 'action', args: [event.id, 'run-now'] }),
      ).toMatchObject({ ok: true });
      const contexts = [source, receiver];
      const replies = await Promise.all(
        contexts.map((context, index) =>
          authority.worker(context, {
            operation: 'receive',
            input: { requestId: `pickup-${index}`, lane: event.centralJob!.lane },
          }),
        ),
      );
      expect(replies.map((reply) => reply.status).sort()).toEqual(['empty', 'reserved']);
      const winner = replies.findIndex((reply) => reply.status === 'reserved');
      const reserved = replies[winner]!;
      if (reserved.status !== 'reserved') throw new Error('Expected reservation');
      expect(
        await authority.worker(contexts[winner]!, {
          operation: 'start',
          input: { ...reserved.reservation, requestId: 'start' },
        }),
      ).toMatchObject({ status: 'started' });
      expect(
        await authority.worker(contexts[winner]!, {
          operation: 'settle',
          input: { ...reserved.reservation, requestId: 'settle', result: { state: 'succeeded' } },
        }),
      ).toMatchObject({ status: 'settled' });
      const updated = await authority.machineCall(
        { ...source, setupDigest: 'identity-only' },
        {
          owner,
          method: 'update',
          args: [event.id, { centralJob: { visibility: 'shared' } }],
        },
      );
      expect(updated).toMatchObject({
        ok: true,
        value: {
          centralJob: {
            portable: true,
            visibility: 'shared',
            origin: event.centralJob!.origin,
            lane: event.centralJob!.lane,
          },
        },
      });
      expect(await authority.workerLanes(stranger)).toHaveLength(1);
      expect(sessions.create).not.toHaveBeenCalled();
      expect(sessions.prompt).not.toHaveBeenCalled();
    } finally {
      await authority.close();
    }
  });
});

it('reports only committed remote mutations to the session, keeping HTTP attribution local', async () => {
  const { root, authority } = await cloudFixture();
  onTestFinished(() => authority.close());
  const auditTrail = vi.fn(async () => undefined);
  const { scope } = root.forOwner(SESSION, { auditTrail });
  const event = await scope.create(
    {
      title: 'Private event',
      prompt: 'Check health',
      schedule: { kind: 'interval', seconds: 60 },
      target: { kind: 'existingSession', sessionId: 's1' },
    },
    null,
  );
  expect(auditTrail).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'create',
      caller: null,
      resource: { kind: 'calendar.event', scope: 'host:cloud:session:w:s1', id: event.id },
    }),
  );
  await expect(scope.update(event.id, { title: 'Rejected' }, event.revision + 1)).rejects.toThrow();
  await scope.update(event.id, { title: 'Changed' });
  await scope.action(event.id, 'cancel');
  expect(auditTrail).toHaveBeenCalledTimes(3);
  expect(auditTrail).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'cancel' }));
});
