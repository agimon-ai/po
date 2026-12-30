import { randomUUID } from 'node:crypto';

import {
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  type AuditResourceProvider,
  type AuditTrailService,
  type CommittedAuditMutation,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Logger, References } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarApi } from '../../../src/services/calendarApi';
import {
  CALENDAR_AUDIT_KIND,
  CALENDAR_AUDIT_PRODUCER,
  calendarAuditMutationKey,
  calendarHostAuditRecorder,
  calendarAuditResource,
  calendarAuditScope,
  createCalendarAuditResourceProvider,
  recordCalendarAudit,
  type CalendarAuditCommit,
} from '../../../src/services/calendarAudit';
import { createCalendarExecutors } from '../../../src/services/calendarExecutor';
import type { CalendarRoot } from '../../../src/services/calendarRoot/type';
import { createCalendarScope } from '../../../src/services/calendarScope';
import { createCalendarSessionState } from '../../../src/services/calendarSession';
import { createCalendarStore } from '../../../src/services/calendarStore';
import type { CalendarEvent, CalendarOwner } from '../../../src/types/calendar';
import { calendarNamespace, eventInput, fixtureDatabase } from './calendarTestSupport';

async function auditFixtureStore(
  onCommitted?: (commit: CalendarAuditCommit) => void | Promise<void>,
  onAuditError?: (error: Error) => void,
) {
  const fixture = fixtureDatabase(':memory:');
  const namespace = await calendarNamespace(fixture.poDb);
  const store = await createCalendarStore({
    database: namespace.connection,
    hostId: 'host-a',
    now: fixture.now,
    id: randomUUID,
    onCommitted,
    onAuditError,
  });
  return { ...fixture, store };
}

function makeScope(
  store: Awaited<ReturnType<typeof auditFixtureStore>>['store'],
  owner: CalendarOwner,
  auditTrail?: (mutation: CommittedAuditMutation) => Promise<void>,
) {
  const scheduler = {
    changed: vi.fn(async () => undefined),
    runNow: vi.fn(async () => ({ state: 'succeeded' })),
  };
  const directory = {
    workspaces: () => [{ id: 'ws-1', name: 'Workspace 1', path: '/ws', active: true }],
    sessions: () => [{ sessionId: 'sess-1', workspaceId: 'ws-1', cwd: '/ws', name: 'Session 1' }],
    dormant: () => [],
    canonicalPath: async (p: string) => p,
  };
  return {
    scheduler,
    scope: createCalendarScope({
      owner,
      store,
      scheduler,
      directory,
      auditTrail,
    }),
  };
}

describe('calendar audit identity and resource provider', () => {
  it('derives deterministic PII-free canonical scopes and hashes global principal issuer/subject', async () => {
    const emailPrincipal = { issuer: 'https://login.example.com', subject: 'alice@example.com' };
    const otherPrincipal = { issuer: 'https://login.example.com', subject: 'bob@example.com' };

    const s1 = await calendarAuditScope({ level: 'global', principal: emailPrincipal }, 'host-1');
    const s2 = await calendarAuditScope({ level: 'global', principal: emailPrincipal }, 'host-1');
    const s3 = await calendarAuditScope({ level: 'global', principal: otherPrincipal }, 'host-1');

    expect(s1).toBe(s2);
    expect(s1).not.toBe(s3);
    expect(s1).not.toContain('alice');
    expect(s1).not.toContain('example.com');
    expect(s1).toMatch(/^host:host-1:global:p_[0-9a-f]{32}$/);

    const wsScope = await calendarAuditScope({ level: 'workspace', workspaceId: 'ws-1', hostId: 'host-2' });
    expect(wsScope).toBe('host:host-2:workspace:ws-1');

    const sessScope = await calendarAuditScope(
      { level: 'session', workspaceId: 'ws-1', sessionId: 'sess-1' },
      'host-3',
    );
    expect(sessScope).toBe('host:host-3:session:ws-1:sess-1');
  });

  it('keys resource ref by immutable event ID and owner scope, never title or schedule', async () => {
    const event: CalendarEvent = {
      ...eventInput({
        title: 'Secret Board Meeting',
        prompt: 'Confidential agenda',
        owner: { level: 'session', workspaceId: 'ws-1', sessionId: 'sess-1' },
      }),
      id: 'evt-123',
      homeHostId: 'host-a',
      revision: 1,
      status: 'active',
      nextDueAt: 1000,
      createdAt: 500,
      updatedAt: 500,
    };

    const ref = await calendarAuditResource(event);
    expect(ref).toEqual({
      kind: CALENDAR_AUDIT_KIND,
      scope: 'host:host-a:session:ws-1:sess-1',
      id: 'evt-123',
    });
    expect(JSON.stringify(ref)).not.toContain('Secret');
    expect(JSON.stringify(ref)).not.toContain('Confidential');
  });

  it('canonicalizes live events, rejects scope mismatches, supports post-deletion canonicalization, and fails closed on canRead', async () => {
    const liveEvent: CalendarEvent = {
      ...eventInput({ owner: { level: 'workspace', workspaceId: 'ws-1' } }),
      id: 'evt-live',
      homeHostId: 'host-a',
      revision: 2,
      status: 'active',
      nextDueAt: 1000,
      createdAt: 500,
      updatedAt: 600,
    };
    const events = new Map<string, CalendarEvent>([[liveEvent.id, liveEvent]]);
    let allowRead = true;

    const provider = createCalendarAuditResourceProvider({
      getEvent: async (id) => events.get(id),
      canReadEvent: async () => allowRead,
    });

    expect(provider.kind).toBe(CALENDAR_AUDIT_KIND);

    // Valid live canonicalization
    const ref = await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: 'evt-live' });
    expect(ref).toEqual({
      kind: CALENDAR_AUDIT_KIND,
      scope: 'host:host-a:workspace:ws-1',
      id: 'evt-live',
    });

    // Wrong kind / invalid ID / scope mismatch rejected
    expect(await provider.canonicalize({ kind: 'workspace.file', id: 'evt-live' })).toBeUndefined();
    expect(await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: '' })).toBeUndefined();
    expect(await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: 'bad/id' })).toBeUndefined();
    expect(
      await provider.canonicalize({
        kind: CALENDAR_AUDIT_KIND,
        id: 'evt-live',
        scope: 'host:host-a:workspace:ws-other',
      }),
    ).toBeUndefined();

    // canRead enforces live access and scope match
    expect(await provider.canRead(ref!)).toBe(true);
    allowRead = false;
    expect(await provider.canRead(ref!)).toBe(false);
    allowRead = true;
    expect(await provider.canRead({ ...ref!, scope: 'host:host-a:workspace:ws-other' })).toBe(false);
    expect(await provider.canRead({ ...ref!, kind: 'workspace.file' })).toBe(false);

    // Deleted event: canonicalization accepts valid pre-derived canonical scope (trusted delete reporting),
    // rejects missing or invalid scope, and canRead ALWAYS fails closed.
    events.delete('evt-live');
    expect(await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: 'evt-live' })).toBeUndefined();
    expect(
      await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: 'evt-live', scope: 'not-a-valid-scope' }),
    ).toBeUndefined();
    const deletedRef = await provider.canonicalize({
      kind: CALENDAR_AUDIT_KIND,
      id: 'evt-live',
      scope: 'host:host-a:workspace:ws-1',
    });
    expect(deletedRef).toEqual(ref);
    expect(await provider.canRead(deletedRef!)).toBe(false);

    // Global principal hashed scope also validates post-deletion
    const principalScope = await calendarAuditScope(
      { level: 'global', principal: { issuer: 'https://iss.test', subject: 'user@example.com' } },
      'host-a',
    );
    expect(await provider.canonicalize({ kind: CALENDAR_AUDIT_KIND, id: 'evt-gone', scope: principalScope })).toEqual({
      kind: CALENDAR_AUDIT_KIND,
      id: 'evt-gone',
      scope: principalScope,
    });
    // Raw email scope rejected
    expect(
      await provider.canonicalize({
        kind: CALENDAR_AUDIT_KIND,
        id: 'evt-gone',
        scope: 'host:host-a:global:user@example.com',
      }),
    ).toBeUndefined();
  });

  it('swallows audit recorder errors so committed saves are never failed', async () => {
    await expect(
      recordCalendarAudit(
        async () => {
          throw new Error('audit store offline');
        },
        {
          resource: { kind: CALENDAR_AUDIT_KIND, id: 'evt-1', scope: 'global' },
          action: 'update',
          producer: CALENDAR_AUDIT_PRODUCER,
        },
      ),
    ).resolves.toBeUndefined();
  });
});

describe('calendarStore commit hook', () => {
  it('emits semantic create/update/cancel/delete/sourced mutations only after commit and excludes internal/no-op/failed ops', async () => {
    const commits: CalendarAuditCommit[] = [];
    const fixture = await auditFixtureStore((commit) => {
      commits.push(commit);
    });
    try {
      const { store, now, poDb } = fixture;

      // beforeCommit throw -> nothing emitted
      await expect(
        store.create(eventInput({ owner: { level: 'workspace', workspaceId: 'ws-1' } }), 'evt-abort', async () => {
          throw new Error('beforeCommit refused');
        }),
      ).rejects.toThrow('beforeCommit refused');
      expect(commits).toHaveLength(0);

      // create -> committed
      const created = await store.create(eventInput({ owner: { level: 'workspace', workspaceId: 'ws-1' } }), 'evt-1');
      expect(commits).toHaveLength(1);
      expect(commits[0]?.action).toBe('create');
      expect(commits[0]?.event.id).toBe(created.id);

      // update -> committed
      const updated = await store.update(created.id, { title: 'Renamed' });
      expect(commits).toHaveLength(2);
      expect(commits[1]?.action).toBe('update');
      expect(commits[1]?.previous?.title).toBe('Check status');
      expect(commits[1]?.event.title).toBe('Renamed');

      // revision conflict -> nothing emitted
      await expect(store.update(created.id, { title: 'Stale' }, 1)).rejects.toThrow();
      expect(commits).toHaveLength(2);

      // scheduler-internal ops -> nothing emitted
      await store.claim(created.id, now() + 60_000);
      await store.runNow(created.id, now() + 120_000);
      await store.recover(now() + 180_000);
      expect(commits).toHaveLength(2);

      // cancel via update -> action 'cancel'
      const cancelled = await store.update(updated.id, { status: 'cancelled' });
      expect(commits).toHaveLength(3);
      expect(commits[2]?.action).toBe('cancel');
      expect(commits[2]?.event.status).toBe('cancelled');

      // deleteCancelled -> action 'delete'
      await store.deleteCancelled({ id: cancelled.id, owner: cancelled.owner, revision: cancelled.revision });
      expect(commits).toHaveLength(4);
      expect(commits[3]?.action).toBe('delete');
      expect(commits[3]?.event.id).toBe(cancelled.id);

      // writeSourced create -> action 'create'
      const source = { packageName: '@agimon-ai/test', externalId: 'ext-1' };
      const sourcedInput = eventInput({ owner: { level: 'workspace', workspaceId: 'ws-1' } });
      const w1 = await store.writeSourced(sourcedInput, source, 'upsert');
      expect(w1.changed).toBe(true);
      expect(commits).toHaveLength(5);
      expect(commits[4]?.action).toBe('create');

      // writeSourced no-op -> nothing emitted
      const w2 = await store.writeSourced(sourcedInput, source, 'upsert');
      expect(w2.changed).toBe(false);
      expect(commits).toHaveLength(5);

      // writeSourced update -> action 'update'
      const w3 = await store.writeSourced({ ...sourcedInput, title: 'Updated sourced' }, source, 'upsert');
      expect(w3.changed).toBe(true);
      expect(commits).toHaveLength(6);
      expect(commits[5]?.action).toBe('update');

      // cancelSourced active -> action 'cancel'
      const c1 = await store.cancelSourced(sourcedInput.owner, source);
      expect(c1?.status).toBe('cancelled');
      expect(commits).toHaveLength(7);
      expect(commits[6]?.action).toBe('cancel');

      // cancelSourced already cancelled -> nothing emitted
      await store.cancelSourced(sourcedInput.owner, source);
      expect(commits).toHaveLength(7);

      // cancelSourced missing -> nothing emitted
      await store.cancelSourced(sourcedInput.owner, { packageName: '@agimon-ai/test', externalId: 'missing' });
      expect(commits).toHaveLength(7);

      await store.close();
      await poDb.close();
    } catch (error) {
      await fixture.poDb.close();
      throw error;
    }
  });

  it.each([false, true])(
    'reports audit failures without failing committed writes (reporter throws: %s)',
    async (throws) => {
      const cause = new Error('sink exploded');
      const report = vi.fn((_error: Error) => {
        if (throws) throw new Error('reporter unavailable');
      });
      const fixture = await auditFixtureStore(async () => {
        throw cause;
      }, report);
      try {
        const event = await fixture.store.create(eventInput({ owner: { level: 'global' } }), 'evt-resilient');
        expect(await fixture.store.get(event.id)).toBeDefined();
        expect(report).toHaveBeenCalledOnce();
        expect(fixture.store.unreportedAuditFailures).toBe(throws ? 1 : 0);
        expect(report.mock.calls[0]![0].cause).toBe(cause);
        await fixture.store.close();
        await fixture.poDb.close();
      } catch (error) {
        await fixture.poDb.close();
        throw error;
      }
    },
  );
});

describe('calendarScope and calendarApi audit reporting', () => {
  it('records semantic mutations with deterministic keys and skips run-now and no-op sourced writes', async () => {
    const recorded: CommittedAuditMutation[] = [];
    const fixture = await auditFixtureStore();
    try {
      const owner: CalendarOwner = { level: 'workspace', workspaceId: 'ws-1' };
      const { scope } = makeScope(fixture.store, owner, async (mutation) => {
        recorded.push(mutation);
      });

      const created = await scope.create({
        title: 'Daily check',
        prompt: 'Check health',
        schedule: { kind: 'interval', seconds: 60 },
        target: { kind: 'existingSession', sessionId: 'sess-1' },
      });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        action: 'create',
        producer: CALENDAR_AUDIT_PRODUCER,
        mutationKey: calendarAuditMutationKey('create', created.id, created.revision),
        revisionRef: String(created.revision),
        resource: { kind: CALENDAR_AUDIT_KIND, id: created.id, scope: 'host:host-a:workspace:ws-1' },
      });
      // Omitted caller = assistant
      expect('caller' in recorded[0]!).toBe(false);

      const updated = await scope.update(created.id, { title: 'Daily check v2' });
      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.action).toBe('update');

      // pause & resume recorded as update
      await scope.action(updated.id, 'pause');
      expect(recorded).toHaveLength(3);
      expect(recorded[2]?.action).toBe('update');

      await scope.action(updated.id, 'resume');
      expect(recorded).toHaveLength(4);
      expect(recorded[3]?.action).toBe('update');

      // run-now MUST NOT be recorded
      await scope.action(updated.id, 'run-now');
      expect(recorded).toHaveLength(4);

      // cancel recorded as cancel
      await scope.action(updated.id, 'cancel');
      expect(recorded).toHaveLength(5);
      expect(recorded[4]?.action).toBe('cancel');

      // sourced write create, no-op, update, cancel, repeat cancel
      const source = { packageName: '@agimon-ai/plugin', externalId: 'job-1' };
      const draft = {
        title: 'Plugin job',
        prompt: 'Run job',
        schedule: { kind: 'interval' as const, seconds: 120 },
        target: { kind: 'existingSession' as const, sessionId: 'sess-1' },
      };
      await scope.writeSourced(source, draft, 'upsert');
      expect(recorded).toHaveLength(6);
      expect(recorded[5]?.action).toBe('create');

      await scope.writeSourced(source, draft, 'upsert');
      expect(recorded).toHaveLength(6);

      await scope.writeSourced(source, { ...draft, title: 'Plugin job v2' }, 'upsert');
      expect(recorded).toHaveLength(7);
      expect(recorded[6]?.action).toBe('update');

      await scope.cancelSourced(source);
      expect(recorded).toHaveLength(8);
      expect(recorded[7]?.action).toBe('cancel');

      await scope.cancelSourced(source);
      expect(recorded).toHaveLength(8);

      await fixture.store.close();
      await fixture.poDb.close();
    } catch (error) {
      await fixture.poDb.close();
      throw error;
    }
  });

  it('forwards null caller for unverified HTTP requests via calendarApi', async () => {
    const recorded: CommittedAuditMutation[] = [];
    const fixture = await auditFixtureStore();
    try {
      const owner: CalendarOwner = { level: 'workspace', workspaceId: 'ws-1' };
      const { scope } = makeScope(fixture.store, owner, async (mutation) => {
        recorded.push(mutation);
      });
      const api = createCalendarApi(
        scope,
        () => undefined,
        () => scope,
        fixture.store,
      );
      const mounted = api.start({ scope: 'workspace', onNotice: () => undefined });

      const createRes = await mounted.fetch(
        new Request('http://localhost/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'HTTP event',
            prompt: 'Run via HTTP',
            schedule: { kind: 'interval', seconds: 60 },
            target: { kind: 'existingSession', sessionId: 'sess-1' },
          }),
        }),
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as CalendarEvent;
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.caller).toBeNull();

      const patchRes = await mounted.fetch(
        new Request(`http://localhost/events/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'HTTP event updated' }),
        }),
      );
      expect(patchRes.status).toBe(200);
      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.caller).toBeNull();

      const delRes = await mounted.fetch(
        new Request(`http://localhost/events/${created.id}`, {
          method: 'DELETE',
        }),
      );
      expect(delRes.status).toBe(200);
      expect(recorded).toHaveLength(3);
      expect(recorded[2]?.action).toBe('cancel');
      expect(recorded[2]?.caller).toBeNull();

      mounted.close();
      await fixture.store.close();
      await fixture.poDb.close();
    } catch (error) {
      await fixture.poDb.close();
      throw error;
    }
  });

  it('registers calendar.event provider and forwards mutations to PO_AUDIT_TRAIL_CONTRACT in calendarSession', async () => {
    const fixture = await auditFixtureStore();
    try {
      const executors = createCalendarExecutors();
      let capturedProvider: AuditResourceProvider | undefined;
      const unregisterProvider = vi.fn();
      const recorded: CommittedAuditMutation[] = [];
      const auditTrail: AuditTrailService = {
        recordCommitted: async (mutation) => {
          recorded.push(mutation);
        },
        history: async () => ({ entries: [] }),
      };

      const makeRoot = (
        targetOwner: CalendarOwner,
        audit?: (mutation: CommittedAuditMutation) => Promise<void>,
      ): CalendarRoot => {
        const { scope } = makeScope(fixture.store, targetOwner, audit);
        return {
          scope,
          api: createCalendarApi(scope, () => undefined),
          executors,
          store: { get: (id) => fixture.store.get(id), getOccurrence: (id) => fixture.store.getOccurrence(id) },
          forOwner: (nextOwner, opts) => makeRoot(nextOwner, opts?.auditTrail),
          changeScope: async () => undefined,
        };
      };

      const session = createCalendarSessionState(undefined, makeRoot({ level: 'global' }), {
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      });

      const fakeScope: Pick<PoServerScopeService, 'resolve' | 'follow'> = {
        resolve: () => undefined,
        follow: (contract, handler) => {
          if (contract === PO_AUDIT_TRAIL_CONTRACT) {
            const detach = (handler as (value: AuditTrailService) => (() => void) | undefined)(auditTrail);
            return () => detach?.();
          }
          if (contract === PO_AUDIT_RESOURCE_CONTRACT) {
            const detach = (
              handler as (value: { register: (p: AuditResourceProvider) => () => void }) => (() => void) | undefined
            )({
              register: (provider) => {
                capturedProvider = provider;
                return unregisterProvider;
              },
            });
            return () => detach?.();
          }
          return () => undefined;
        },
      };

      const detach = session.attach(fakeScope);
      expect(capturedProvider?.kind).toBe(CALENDAR_AUDIT_KIND);

      const created = await session.value.scope.create({
        title: 'Session event',
        prompt: 'Do work',
        schedule: { kind: 'interval', seconds: 60 },
        target: { kind: 'existingSession', sessionId: 'sess-1' },
      });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.action).toBe('create');
      expect(
        await capturedProvider!.canRead({
          kind: CALENDAR_AUDIT_KIND,
          scope: 'host:host-a:session:ws-1:sess-1',
          id: created.id,
        }),
      ).toBe(true);

      // Detach unregisters provider and stops forwarding audit mutations
      detach();
      expect(unregisterProvider).toHaveBeenCalledTimes(1);

      await session.value.scope.update(created.id, { title: 'After detach' });
      expect(recorded).toHaveLength(1);

      await session.onDispose();
      await fixture.store.close();
      await fixture.poDb.close();
    } catch (error) {
      await fixture.poDb.close();
      throw error;
    }
  });
});

it.each<CalendarOwner>([{ level: 'global' }, { level: 'workspace', workspaceId: 'ws-1' }])(
  'partitions non-session writes by admitted owner %o',
  async (owner) => {
    const fixture = await auditFixtureStore();
    try {
      const append = vi.fn(async () => undefined);
      const { scope } = makeScope(
        fixture.store,
        owner,
        calendarHostAuditRecorder(() => ({ append, history: vi.fn() }), { runExit: Effect.runPromiseExit }),
      );
      const event = await scope.create(
        {
          title: 'Private event',
          prompt: 'Check health',
          schedule: { kind: 'interval', seconds: 60 },
          target: { kind: 'existingSession', sessionId: 'sess-1' },
        },
        null,
      );
      const resource = await calendarAuditResource(event);
      expect(append).toHaveBeenCalledWith(
        expect.objectContaining({
          resource,
          partition: 'calendar.event:' + resource.scope,
          actor: { kind: 'unknown' },
        }),
      );
      expect(JSON.stringify(append.mock.calls)).not.toContain('Private event');
    } finally {
      await fixture.store.close();
      await fixture.poDb.close();
    }
  },
);

it('retries only the host audit append, using the same verified actor and mutation', async () => {
  const append = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const record = calendarHostAuditRecorder(
    () => ({ append, history: vi.fn() }),
    { runExit: Effect.runPromiseExit },
    () => ({ resolve: async () => ({ profileId: 'verified', name: 'private' }) }),
  );
  await record({
    resource: { kind: 'calendar.event', scope: 'workspace:w', id: 'e' },
    action: 'update',
    producer: 'po-calendar',
    mutationKey: 'm',
    caller: {
      locality: 'remote',
      deviceId: 'secret',
      stepUp: 'verified',
      principal: { issuer: 'issuer', subject: 'private' },
    },
  });
  expect(append).toHaveBeenCalledTimes(2);
  expect(append.mock.calls[0]).toEqual(append.mock.calls[1]);
  expect(append.mock.calls[0]?.[0].actor).toEqual({ kind: 'human', profileId: 'verified' });
  expect(JSON.stringify(append.mock.calls)).not.toMatch(/secret|private/);
});

function createCapturingInvocation() {
  const entries: Array<{ logLevel: string; message: unknown; annotations: Record<string, unknown> }> = [];
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    entries.push({
      logLevel: String(logLevel),
      message,
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
    });
  });
  return {
    entries,
    invocation: {
      runExit: <A, E>(program: Effect.Effect<A, E, never>) =>
        Effect.runPromiseExit(program.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))),
    },
  };
}

describe('calendarAudit admitted logger warnings', () => {
  it('logs a PII-free warning when identity resolution fails and records actor as unknown', async () => {
    const append = vi.fn(async (_mutation: { actor: unknown }) => undefined);
    const { entries, invocation } = createCapturingInvocation();
    const record = calendarHostAuditRecorder(
      () => ({ append, history: vi.fn() }),
      invocation,
      () => ({
        resolve: async () => {
          throw new TypeError('issuer-secret subject-private');
        },
      }),
    );

    await record({
      resource: { kind: CALENDAR_AUDIT_KIND, scope: 'workspace:ws-1', id: 'evt-1' },
      action: 'update',
      producer: CALENDAR_AUDIT_PRODUCER,
      mutationKey: 'calendar:update:evt-1:r1',
      caller: {
        locality: 'remote',
        deviceId: 'device-secret',
        stepUp: 'verified',
        principal: { issuer: 'issuer-secret', subject: 'subject-private' },
      },
    });

    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0].actor).toEqual({ kind: 'unknown' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      logLevel: 'Warn',
      message: ['Calendar audit identity resolution failed; recording actor as unknown.'],
      annotations: {
        producer: CALENDAR_AUDIT_PRODUCER,
        action: 'update',
        scope: 'workspace:ws-1',
        eventId: 'evt-1',
        mutationKey: 'calendar:update:evt-1:r1',
        reason: 'TypeError',
      },
    });
    expect(JSON.stringify(entries)).not.toMatch(/issuer-secret|subject-private|device-secret/);
  });

  it('logs each append failure and notifies warn after final retry without throwing', async () => {
    const append = vi.fn(async () => {
      throw new Error('store unavailable');
    });
    const warn = vi.fn();
    const { entries, invocation } = createCapturingInvocation();
    const record = calendarHostAuditRecorder(() => ({ append, history: vi.fn() }), invocation, undefined, warn);

    await expect(
      record({
        resource: { kind: CALENDAR_AUDIT_KIND, scope: 'workspace:ws-1', id: 'evt-2' },
        action: 'create',
        producer: CALENDAR_AUDIT_PRODUCER,
        mutationKey: 'calendar:create:evt-2:r1',
      }),
    ).resolves.toBeUndefined();

    expect(append).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.annotations['attempt'])).toEqual([1, 2, 3]);
    expect(entries[0]?.annotations).toMatchObject({ maxAttempts: 3, reason: 'Error', eventId: 'evt-2' });
    expect(entries[2]?.message).toEqual(['Calendar audit append failed after final attempt.']);
  });

  it('logs recorder failures via the admitted invocation without failing post-commit execution', async () => {
    const { entries, invocation } = createCapturingInvocation();

    await expect(
      recordCalendarAudit(
        async () => {
          throw new RangeError('recorder crashed');
        },
        {
          resource: { kind: CALENDAR_AUDIT_KIND, id: 'evt-3', scope: 'global' },
          action: 'delete',
          producer: CALENDAR_AUDIT_PRODUCER,
          mutationKey: 'calendar:delete:evt-3:r2',
        },
        invocation,
      ),
    ).resolves.toBeUndefined();

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      logLevel: 'Warn',
      message: ['Calendar audit recorder failed after commit.'],
      annotations: {
        producer: CALENDAR_AUDIT_PRODUCER,
        action: 'delete',
        scope: 'global',
        eventId: 'evt-3',
        mutationKey: 'calendar:delete:evt-3:r2',
        reason: 'RangeError',
      },
    });
  });
});
