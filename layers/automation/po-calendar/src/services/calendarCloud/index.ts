import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';

import { CALENDAR_HOST_SQL } from '../../constants/calendar';
import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import {
  CalendarCreatorSchema,
  CalendarEventSourceSchema,
  CalendarOwnerSchema,
  CalendarWorkerRequestSchema,
  canonicalCalendarJson,
} from '../../schemas/calendar';
import type { CalendarAction, CalendarEvent, CalendarEventInput, CalendarOwner } from '../../types/calendar';
import type { CalendarVerifiedWorkerContext } from '../../types/calendarApi';
import { createCalendarApi } from '../calendarApi';
import { recordCalendarAudit } from '../calendarAudit';
import { createCalendarDispatcher } from '../calendarDispatcher';
import { createCalendarExecutors } from '../calendarExecutor';
import type { CalendarExecutors } from '../calendarExecutor/type';
import { createCalendarOutbox } from '../calendarOutbox';
import type { CalendarOwnerOptions, CalendarRoot } from '../calendarRoot/type';
import { createCalendarScheduler } from '../calendarScheduler';
import { createCalendarScope, sameCalendarOwner } from '../calendarScope';
import type { CalendarScope } from '../calendarScope/type';
import { CALENDAR_HOST_INDEX_SQL, CALENDAR_SQLITE_FIELDS } from '../calendarSql';
import { createCalendarStore } from '../calendarStore';
import type { CalendarStore } from '../calendarStore/type';
import { hasOpenCalendarOccurrence } from '../calendarWake';
import type {
  CalendarCloudAuthority,
  CalendarCloudAuthorityOptions,
  CalendarCloudCall,
  CalendarCloudMethod,
  CalendarCloudRequest,
  CalendarWakeResult,
} from './type';

const GLOBAL: CalendarOwner = { level: 'global' };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One Calendar for every workspace of an org (or a self-hosted owner), firing into that owner's session objects. */
export async function createCalendarCloudAuthority(
  options: CalendarCloudAuthorityOptions,
): Promise<CalendarCloudAuthority> {
  const { database, hostId, sessionDirectory, now = Date.now, arm, client, sessions: cloud, onError } = options;
  const { field } = CALENDAR_SQLITE_FIELDS;
  const completed = `${field('state')} NOT IN ('queued','running') AND (${field('centralJob.phase')} IS NULL OR ${field('centralJob.phase')} IN ('settled','expired','cancelled'))`;
  await database.transaction(async (tx) => {
    if (!(await tx.get("SELECT name FROM sqlite_schema WHERE name='calendar_index_state'"))) {
      await tx.exec(CALENDAR_HOST_SQL.join(';'));
      await tx.exec(CALENDAR_HOST_INDEX_SQL.join(';'));
    }
    if (await tx.get("SELECT name FROM sqlite_schema WHERE name='calendar_history_dirty'")) return;
    await tx.exec(`CREATE TABLE calendar_history_dirty(event_id TEXT PRIMARY KEY);
      CREATE INDEX calendar_completed ON calendar_occurrences(event_id,due_at DESC,id DESC) WHERE ${completed}`);
    if (await tx.get('SELECT id FROM calendar_occurrences LIMIT 1'))
      await tx.run("INSERT INTO calendar_index_state(name,cursor) VALUES('retention','')");
  });
  // Backfill one primary-key page per alarm. New writes enqueue the affected event directly.
  const retain = () =>
    database.transaction(async (tx) => {
      const remaining =
        200 -
        (await tx.runCounted(
          'DELETE FROM calendar_queue_requests WHERE id IN (SELECT id FROM calendar_queue_requests WHERE expires_at<=? ORDER BY expires_at LIMIT 200)',
          now(),
        ));
      if (!remaining) return;
      const marker = await tx.get<{ cursor: string }>("SELECT cursor FROM calendar_index_state WHERE name='retention'");
      if (marker) {
        const page = await tx.get<{ last: string | null; n: number }>(
          'SELECT MAX(id) AS last, COUNT(*) AS n FROM (SELECT id FROM calendar_occurrences WHERE id>? ORDER BY id LIMIT ?)',
          marker.cursor,
          remaining,
        );
        if (page?.last) {
          const range = `id>? AND id<=? AND ${completed}`;
          await tx.run(
            `INSERT OR IGNORE INTO calendar_history_dirty(event_id) SELECT event_id FROM calendar_occurrences WHERE ${range}`,
            marker.cursor,
            page.last,
          );
          await tx.run(
            `DELETE FROM calendar_queue_reservations WHERE occurrence_id IN (SELECT id FROM calendar_occurrences WHERE ${range})`,
            marker.cursor,
            page.last,
          );
        }
        if (page?.last && page.n === remaining)
          await tx.run("UPDATE calendar_index_state SET cursor=? WHERE name='retention'", page.last);
        else await tx.run("DELETE FROM calendar_index_state WHERE name='retention'");
        return;
      }
      const dirty = await tx.get<{ event_id: string }>(
        'SELECT event_id FROM calendar_history_dirty ORDER BY event_id LIMIT 1',
      );
      if (!dirty) return;
      const deleted = await tx.runCounted(
        `DELETE FROM calendar_occurrences WHERE id IN (SELECT id FROM calendar_occurrences WHERE event_id=? AND ${completed} ORDER BY due_at DESC,id DESC LIMIT ? OFFSET 200)`,
        dirty.event_id,
        remaining,
      );
      if (deleted < remaining) await tx.run('DELETE FROM calendar_history_dirty WHERE event_id=?', dirty.event_id);
    });
  const store = await createCalendarStore({
    database,
    cloudWakes: true,
    hostId,
    now,
    onChanged: options.onChanged,
    onCommitted: options.onCommitted,
    onAuditError: onError,
  });
  const outbox = createCalendarOutbox({ store, client, now });
  const isLive = (sessionId: string) =>
    cloud.isLive?.(sessionId) ?? cloud.sessions().some((entry) => entry.sessionId === sessionId && entry.live);
  const scopes = () =>
    cloud
      .sessions()
      .filter((entry) => entry.live)
      .map(({ sessionId, workspaceId }) => ({ sessionId, workspaceId, cwd: sessionDirectory }));
  const dormant = () =>
    cloud
      .sessions()
      .filter((entry) => !entry.live)
      .map(({ sessionId, workspaceId, name }) => ({ sessionId, workspaceId, name }));
  const bridge: PoHubSessionService = {
    async create(request) {
      if (request.workspaceId === undefined) throw new Error('A Calendar session needs a workspace.');
      const { sessionId } = await cloud.create({
        workspaceId: request.workspaceId,
        name: request.name,
        ...(request.startedByOf === undefined ? {} : { startedByOf: request.startedByOf }),
        ...(request.selection === undefined
          ? {}
          : {
              selection: {
                ...request.selection,
                profile: request.selection.profile ?? undefined,
                domains: request.selection.domains?.slice(),
                modes: request.selection.modes?.slice(),
              },
            }),
      });
      await cloud.wake(sessionId);
      return { sessionId, workspaceId: request.workspaceId, cwd: sessionDirectory };
    },
    async close() {
      throw new Error('Calendar does not close cloud sessions.');
    },
    isLive,
    readExecutionState: (sessionId) => cloud.state(sessionId),
    prompt: (sessionId, text) => cloud.prompt(sessionId, text),
    async release(sessionId) {
      await cloud.release(sessionId);
    },
    scopes,
    dormant,
    async revive(sessionId) {
      await cloud.wake(sessionId);
    },
  };
  // A fire runs in its session's own object; cancelling the event stops it there.
  const executors: CalendarExecutors = {
    register: () => () => undefined,
    get: (sessionId) => ({
      async run({ event, occurrence, signal }) {
        const stop = () => {
          cloud.cancel(sessionId, event.id).catch(onError);
        };
        signal.addEventListener('abort', stop, { once: true });
        try {
          return await cloud.run(sessionId, event, occurrence);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      },
    }),
  };
  const dispatcher = createCalendarDispatcher({
    store,
    resolveSession: cloud.resolveSession
      ? async (id) => {
          const row = await cloud.resolveSession!(id);
          return row && { ...row, cwd: sessionDirectory };
        }
      : undefined,
    sessions: bridge,
    // Local turns can finish after the tick has armed its next deadline.
    onNotice: () => {
      void scheduler.changed().catch(onError);
    },
    executors,
    onError,
    outbox,
  });
  const scheduler = createCalendarScheduler({
    store,
    now,
    async arm(at) {
      const deadlines = await database.get<{ worker: number | null; retention: number | null }>(
        `SELECT (SELECT MIN(wake_due_at) FROM calendar_pending_wakes) AS worker,
          CASE WHEN EXISTS(SELECT 1 FROM calendar_history_dirty LIMIT 1)
            OR EXISTS(SELECT 1 FROM calendar_index_state WHERE name='retention') THEN ?
            ELSE (SELECT MIN(expires_at) FROM calendar_queue_requests WHERE expires_at IS NOT NULL) END AS retention`,
        now(),
      );
      let earliest = at ?? Infinity;
      if (options.armWorker) await options.armWorker(deadlines?.worker ?? undefined);
      else earliest = Math.min(earliest, deadlines?.worker ?? Infinity);
      if (options.armRetention) await options.armRetention(deadlines?.retention ?? undefined);
      else earliest = Math.min(earliest, deadlines?.retention ?? Infinity);
      await arm(Number.isFinite(earliest) ? earliest : undefined);
    },
    onError,
    dispatch: (event, occurrence) => dispatcher.dispatch(event, occurrence),
    drain: () => dispatcher.drain(),
    hasPending: () => dispatcher.hasPending(),
    nextRetry: () => outbox.nextRetry(),
  });
  const directory = {
    resolveSession: cloud.resolveSession?.bind(cloud),
    resolveWorkspace: cloud.resolveWorkspace?.bind(cloud),
    workspaces: () => cloud.workspaces().map((entry) => ({ ...entry, path: sessionDirectory, active: true })),
    sessions: scopes,
    dormant,
    canonicalPath: async (target: string) => target,
    validateCwd: async (target: { cwd: string }) => {
      if (target.cwd !== sessionDirectory)
        throw new CalendarRequestError({ message: `Cloud sessions start in ${sessionDirectory}.`, status: 400 });
    },
  };
  // ponytail: change grants live in memory, as on the Node host; a restart ends them.
  const changes = new Map<string, string>();
  const forOwner = (owner: CalendarOwner, ownerOptions: CalendarOwnerOptions = {}): CalendarRoot => {
    const scope = createCalendarScope({
      owner,
      creator: ownerOptions.creator,
      auditTrail: ownerOptions.auditTrail,
      invocation: ownerOptions.invocation,
      store,
      scheduler,
      directory,
      client,
      now,
      validateAction: ownerOptions.validateAction,
      validateAssignment: (event) => cloud.validateAssignment?.(event) ?? Promise.resolve(),
      abort: (eventId) => dispatcher.cancel(eventId),
      startChange: async ({ eventId, workspaceId, cwd, name, prompt }) => {
        const session = await bridge.create({ workspaceId, cwd, name });
        changes.set(session.sessionId, eventId);
        await cloud.prompt(session.sessionId, prompt);
        return { sessionId: session.sessionId };
      },
    });
    return {
      scope,
      api: createCalendarApi(
        scope,
        onError,
        owner.level === 'global'
          ? async (id) => {
              const event = await store.get(id);
              if (!event) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
              return forOwner(event.owner).scope;
            }
          : undefined,
        store,
        (federatedOwner) => forOwner(federatedOwner).scope,
        options.member,
      ),
      executors,
      store,
      forOwner,
      async changeScope(sessionId, eventId) {
        const event = changes.get(sessionId) === eventId ? await store.get(eventId) : undefined;
        return event && forOwner(event.owner).scope;
      },
    };
  };
  const checked = { validateAction: async () => undefined };
  const canRead = (context: CalendarVerifiedWorkerContext, event: CalendarEvent) => {
    const job = event.centralJob;
    if (!job)
      return (
        event.owner.level === 'global' &&
        canonicalCalendarJson(event.owner.principal) === canonicalCalendarJson(context.principal)
      );
    const workspace =
      job.origin.workspaceId ??
      (event.owner.level !== 'global'
        ? event.owner.workspaceId
        : event.target.kind === 'newSession'
          ? event.target.workspaceId
          : undefined);
    if (!job.portable && workspace !== context.workspaceId) return false;
    const principal = job.origin.principal ?? (event.owner.level === 'global' ? event.owner.principal : undefined);
    return (
      job.visibility === 'shared' ||
      (!!principal && canonicalCalendarJson(principal) === canonicalCalendarJson(context.principal))
    );
  };
  // A registration describes an authenticated session, not a lease. A cold worker can be woken.
  const registerWorker = async (identity: Omit<CalendarVerifiedWorkerContext, 'securityScope'>) => {
    if (!identity.sessionId || identity.hostId !== hostId || !identity.workspaceId) return;
    const { sessionId, workspaceId, setupDigest } = identity;
    const principal = canonicalCalendarJson(identity.principal);
    await database.transaction(async (tx) => {
      await tx.run(
        'DELETE FROM calendar_lane_worker_scopes WHERE session_id=? AND (setup<>? OR workspace<>? OR principal<>? OR host NOT IN (?,?))',
        sessionId,
        setupDigest,
        workspaceId,
        principal,
        hostId,
        '',
      );
      for (const host of [hostId, ''])
        await tx.run(
          `INSERT OR IGNORE INTO calendar_lane_worker_scopes(session_id,setup,host,security_scope,workspace,principal,next_retry_at_ms) VALUES(?,?,?,'*',?,?,0)`,
          sessionId,
          setupDigest,
          host,
          workspaceId,
          principal,
        );
    });
  };
  const wakePending = async () => {
    const timestamp = now();
    const rows = await database.all<{
      occurrence_id: string;
      retry_attempts: number;
      local_pinned_session_id: string;
      lane: string;
      workspace: string;
      principal: string;
    }>(
      `SELECT w.occurrence_id,w.retry_attempts,j.local_pinned_session_id,j.lane,j.workspace,j.principal
      FROM calendar_pending_wakes w CROSS JOIN calendar_pending_jobs j ON j.occurrence_id=w.occurrence_id
      WHERE w.wake_due_at<=? ORDER BY w.wake_due_at,w.occurrence_id LIMIT 64`,
      timestamp,
    );
    const attempted = new Set<string>();
    for (const row of rows) {
      const lane = JSON.parse(row.lane) as NonNullable<CalendarEvent['centralJob']>['lane'];
      let sessionId = row.local_pinned_session_id;
      const workerWhere = `setup=? AND host=? AND security_scope='*' ${row.workspace ? 'AND workspace=?' : ''} ${row.principal ? 'AND principal=?' : ''}`;
      const params = [
        lane.setupDigest,
        lane.targetHostId ?? '',
        ...(row.workspace ? [row.workspace] : []),
        ...(row.principal ? [row.principal] : []),
      ];
      const earliestWorkerRetryAt = async () =>
        (
          await database.get<{ next_retry_at_ms: number }>(
            `SELECT next_retry_at_ms FROM calendar_lane_worker_scopes WHERE ${workerWhere} ORDER BY next_retry_at_ms,session_id LIMIT 1`,
            ...params,
          )
        )?.next_retry_at_ms;
      if (!sessionId)
        sessionId =
          (
            await database.get<{ session_id: string }>(
              `SELECT session_id FROM calendar_lane_worker_scopes WHERE ${workerWhere} AND next_retry_at_ms<=? ORDER BY next_retry_at_ms,session_id LIMIT 1`,
              ...params,
              timestamp,
            )
          )?.session_id ?? '';
      let result: CalendarWakeResult = 'unavailable';
      if (sessionId && !attempted.has(sessionId)) {
        attempted.add(sessionId);
        try {
          if (cloud.wakeWorker) result = await cloud.wakeWorker(sessionId, lane);
          else await cloud.wake(sessionId, true);
        } catch (error) {
          onError(error);
        }
      }
      // receive removes a claimed wake transactionally. Never resurrect it on a late RPC return.
      if (
        result === 'claimed' &&
        !(await database.get('SELECT 1 FROM calendar_pending_wakes WHERE occurrence_id=?', row.occurrence_id))
      )
        continue;
      const delay = Math.min(300000, 1000 * 2 ** Math.min(9, row.retry_attempts));
      let retry = now() + delay;
      if (!row.local_pinned_session_id) {
        if (sessionId && result === 'terminal')
          await database.run(
            'DELETE FROM calendar_lane_worker_scopes WHERE session_id=? AND setup=?',
            sessionId,
            lane.setupDigest,
          );
        else if (sessionId)
          await database.run(
            'UPDATE calendar_lane_worker_scopes SET next_retry_at_ms=? WHERE session_id=? AND setup=?',
            retry,
            sessionId,
            lane.setupDigest,
          );
        retry = Math.max(now(), (await earliestWorkerRetryAt()) ?? retry);
      }
      await database.run(
        'UPDATE calendar_pending_wakes SET retry_attempts=retry_attempts+1,wake_due_at=? WHERE occurrence_id=? AND retry_attempts=?',
        retry,
        row.occurrence_id,
        row.retry_attempts,
      );
    }
    if (rows.length) await scheduler.changed();
  };
  await scheduler.resume();
  return {
    root: forOwner(GLOBAL),
    readProfileGrant: store.readProfileGrant,
    async workerLanes(identity) {
      const lanes = new Map<
        string,
        { context: CalendarVerifiedWorkerContext; lane: NonNullable<CalendarEvent['centralJob']>['lane'] }
      >();
      await registerWorker(identity);
      const matches = await database.all<{ data: string }>(
        `SELECT e.data FROM calendar_event_lanes l CROSS JOIN calendar_events e ON e.id=l.event_id WHERE l.setup=? AND l.host IN ('',?) ${identity.sessionId ? "AND l.session_id IN ('',?)" : ''}`,
        identity.setupDigest,
        identity.hostId,
        ...(identity.sessionId ? [identity.sessionId] : []),
      );
      for (const row of matches) {
        const event = JSON.parse(row.data) as CalendarEvent;
        const job = event.centralJob;
        if (
          !job ||
          job.lane.setupDigest !== identity.setupDigest ||
          (job.lane.targetHostId && job.lane.targetHostId !== identity.hostId) ||
          (identity.sessionId &&
            event.target.kind === 'existingSession' &&
            event.target.sessionId !== identity.sessionId)
        )
          continue;
        const context = { ...identity, securityScope: job.lane.securityScope };
        if (canRead(context, event)) lanes.set(canonicalCalendarJson(job.lane), { context, lane: job.lane });
      }
      return [...lanes.values()];
    },
    async worker(context, request) {
      if (!context.workspaceId || !Check(CalendarWorkerRequestSchema, request))
        throw new CalendarRequestError({ message: 'Invalid Calendar worker scope.', status: 403 });
      if (request.operation !== 'receive') {
        const occurrence = await store.getOccurrence(request.input.occurrenceId);
        const event = occurrence && (await store.get(occurrence.eventId));
        if (!event || !canRead(context, event))
          throw new CalendarRequestError({ message: 'Calendar job was not found.', status: 404 });
      }
      let reply;
      switch (request.operation) {
        case 'receive':
          reply = await store.receive(context, request.input, now());
          break;
        case 'start':
          reply = await store.start(context, request.input, now());
          break;
        case 'settle':
          reply = await store.settle(context, request.input, now());
          break;
        case 'reconcile':
          reply = await store.reconcile(context, request.input, now());
          break;
      }
      await scheduler.changed();
      return reply;
    },
    async machineCall(context, request, profileGrant) {
      try {
        if (!context.workspaceId || !Check(CalendarOwnerSchema, request?.owner) || !Array.isArray(request.args))
          throw new CalendarRequestError({ message: 'Invalid Calendar caller scope.', status: 403 });
        if (
          ['create', 'writeSourced', 'update'].includes(request.method) &&
          request.setupDigest !== undefined &&
          request.setupDigest !== context.setupDigest
        )
          throw new CalendarRequestError({
            message: 'Calendar consent does not match the applied setup.',
            status: 403,
          });
        const owner: CalendarOwner =
          request.owner.level === 'global'
            ? { level: 'global', principal: context.principal }
            : { ...request.owner, hostId: context.hostId };
        if (owner.level !== 'global' && owner.workspaceId !== context.workspaceId)
          throw new CalendarRequestError({ message: 'Calendar workspace does not match its grant.', status: 403 });
        if (
          profileGrant !== undefined &&
          ((request.method !== 'create' && request.method !== 'update') ||
            owner.level !== 'session' ||
            owner.sessionId !== context.sessionId ||
            context.hostId !== hostId ||
            request.setupDigest !== context.setupDigest ||
            profileGrant?.member?.issuer !== context.principal.issuer)
        )
          throw new CalendarRequestError({ message: 'Invalid Calendar profile grant scope.', status: 403 });
        const accessible = async (id: string) => {
          const event = await store.get(id);
          return event && canRead(context, event) ? event : undefined;
        };
        const scopedStore = {
          ...store,
          hostId: context.hostId,
          ...(profileGrant === undefined
            ? {}
            : request.method === 'create'
              ? {
                  create: (
                    input: CalendarEventInput,
                    id?: string,
                    beforeCommit?: (event: CalendarEvent) => Promise<void>,
                  ) => store.create(input, id, beforeCommit, profileGrant),
                }
              : ({
                  update: (id, patch, revision, expectedOwner) =>
                    store.update(id, patch, revision, expectedOwner, profileGrant),
                } satisfies Pick<CalendarStore, 'update'>)),
          get: accessible,
          list: async () => (await store.list()).filter((event) => canRead(context, event)),
        };
        const args = structuredClone(request.args);
        // Workspace grants authenticate the producing host. Session-bound calls additionally know the exact creator.
        // Strip provenance from the draft before validation; only the scope can stamp it on the saved event.
        const sessionId = context.sessionId;
        let creator: CalendarOwnerOptions['creator'] = sessionId
          ? () => ({ sessionId, workspaceId: context.workspaceId })
          : undefined;
        const takeCreator = (value: unknown) => {
          if (!value || typeof value !== 'object' || !('createdBy' in value)) return;
          const { createdBy } = value as { createdBy?: unknown };
          delete (value as { createdBy?: unknown }).createdBy;
          if (
            !Check(CalendarCreatorSchema, createdBy) ||
            createdBy.hostId !== context.hostId ||
            createdBy.workspaceId !== context.workspaceId ||
            (sessionId !== undefined && createdBy.sessionId !== sessionId) ||
            (owner.level === 'session' && createdBy.sessionId !== owner.sessionId)
          )
            throw new CalendarRequestError({ message: 'Calendar creator does not match its grant.', status: 403 });
          if (sessionId === undefined) {
            const { hostId: _host, ...rest } = createdBy;
            creator = () => rest;
          }
        };
        if (request.method === 'create') takeCreator(args[0]);
        if (request.method === 'writeSourced') takeCreator(args[1]);
        const prepare = (value: unknown) => {
          if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new CalendarRequestError({ message: 'Invalid Calendar draft.', status: 400 });
          const draft = value as Record<string, unknown>;
          const policy = (draft.centralJob ?? {}) as Partial<NonNullable<CalendarEvent['centralJob']>>;
          const target = draft.target as CalendarEventInput['target'];
          if (target && target.hostId && target.hostId !== context.hostId && !policy.portable)
            throw new CalendarRequestError({ message: 'Pinned work needs its destination host grant.', status: 403 });
          const centralJob = {
            ...policy,
            origin: { hostId: context.hostId, owner, principal: context.principal, workspaceId: context.workspaceId },
            lane: {
              securityScope: context.securityScope,
              setupDigest: context.setupDigest,
              ...(!policy.portable ? { targetHostId: context.hostId } : {}),
            },
          };
          return {
            ...draft,
            ...(target && !policy.portable ? { target: { ...target, hostId: context.hostId } } : {}),
            centralJob,
          };
        };
        if (request.method === 'writeSourced' || request.method === 'cancelSourced') {
          if (!Check(CalendarEventSourceSchema, args[0]))
            throw new CalendarRequestError({ message: 'Invalid Calendar source key.', status: 400 });
          if (request.method === 'writeSourced' && args[2] !== 'create' && args[2] !== 'upsert')
            throw new CalendarRequestError({ message: 'Invalid Calendar source operation.', status: 400 });
        }
        if (request.method === 'action' && !['pause', 'resume', 'cancel', 'run-now'].includes(String(args[1])))
          throw new CalendarRequestError({ message: 'Invalid Calendar action.', status: 400 });
        if (
          (request.method === 'listSourced' || request.method === 'listVisibleSourced') &&
          (typeof args[0] !== 'string' || !args[0] || args[0].length > 214)
        )
          throw new CalendarRequestError({ message: 'Invalid Calendar package name.', status: 400 });
        if (request.method === 'create') args[0] = prepare(args[0]);
        if (request.method === 'writeSourced') args[1] = prepare(args[1]);
        if (request.method === 'update') {
          const current = await accessible(String(args[0]));
          if (!current) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
          const patch = args[1] as Record<string, unknown>;
          if (profileGrant !== undefined) {
            const revision = args[2];
            if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision !== current.revision)
              throw new CalendarRequestError({
                message: 'Calendar event changed after it was reviewed. Nothing ran.',
                status: 409,
              });
            if (!patch || typeof patch !== 'object' || Array.isArray(patch))
              throw new CalendarRequestError({ message: 'Invalid Calendar event patch.', status: 400 });
            if (Object.keys(patch).some((key) => !['title', 'prompt', 'schedule'].includes(key)))
              throw new CalendarRequestError({
                message: 'Named Calendar edits can change only the title, prompt or schedule.',
                status: 403,
              });
          }
          if (!patch || typeof patch !== 'object' || patch.centralJob === null)
            throw new CalendarRequestError({ message: 'Central jobs cannot become local events.', status: 400 });
          const previous = current.centralJob;
          if (!previous) throw new CalendarRequestError({ message: 'This event is not a central job.', status: 400 });
          const policy = { ...previous, ...(patch.centralJob as Partial<typeof previous> | undefined) };
          const prepared = prepare({ ...current, ...patch, centralJob: policy });
          args[1] = {
            ...patch,
            centralJob: {
              ...prepared.centralJob,
              origin: previous.origin,
              lane: {
                securityScope: previous.lane.securityScope,
                setupDigest: patch.assignment !== undefined ? context.setupDigest : previous.lane.setupDigest,
                ...(!policy.portable ? { targetHostId: context.hostId } : {}),
              },
            },
          };
        }
        const targetDraft =
          request.method === 'create'
            ? (args[0] as Partial<CalendarEventInput>)
            : request.method === 'writeSourced'
              ? (args[1] as Partial<CalendarEventInput>)
              : await accessible(String(args[0]));
        let audit: CommittedAuditMutation | undefined;
        const scoped = createCalendarScope({
          auditTrail: async (mutation) => {
            audit = mutation;
          },
          owner,
          creator: () => creator?.(),
          store: scopedStore,
          scheduler,
          now,
          validateAction: checked.validateAction,
          directory: {
            workspaces: () => [{ id: context.workspaceId!, name: context.workspaceId!, path: '/', active: true }],
            sessions: () => [
              {
                sessionId:
                  targetDraft?.target?.kind === 'existingSession'
                    ? targetDraft.target.sessionId
                    : owner.level === 'session'
                      ? owner.sessionId
                      : '',
                workspaceId: context.workspaceId,
                cwd: '/',
              },
            ],
            dormant: () => [],
            canonicalPath: async (path) => path,
            // Local paths are admitted by the enrolled origin host, never opened by this authority.
            validateCwd: async () => undefined,
          },
        });
        if (request.method === 'get') {
          const event = await accessible(String(args[0]));
          if (event) await scoped.history(event.id);
          return { ok: true, value: event };
        }
        if (request.method === 'getOccurrence') {
          const occurrence = await store.getOccurrence(String(args[0]));
          const event = occurrence && (await accessible(occurrence.eventId));
          if (event) await scoped.history(event.id);
          return { ok: true, value: event ? occurrence : undefined };
        }
        // The machine path does not honor Ask Po grants: the caller keeps its own scope, which is how a session's
        // stop, pause and run-now reach events it owns. Honoring grants here would need the session re-checked.
        if (request.method === 'changeScope') return { ok: true, value: undefined };
        if (request.method === 'ask')
          throw new CalendarRequestError({ message: 'Use this event through its owning host.', status: 409 });
        const operation = scoped[request.method];
        if (!Object.hasOwn(scoped, request.method) || typeof operation !== 'function')
          throw new CalendarRequestError({ message: 'Unsupported Calendar operation.', status: 400 });
        return {
          ok: true,
          value: await (operation as (...args: unknown[]) => unknown).apply(scoped, args),
          ...(audit ? { audit } : {}),
        };
      } catch (error) {
        return { ok: false, error: message(error), status: error instanceof CalendarRequestError ? error.status : 400 };
      }
    },
    async handle({ owner, method, args, actionChecked }) {
      try {
        if (method === 'page') {
          // Session RPC callers are scoped to their own workspace. Do not accept a visibility override.
          return { ok: true, value: await forOwner(owner).scope.page(args[0], owner.level === 'session') };
        }
        if (method === 'get') return { ok: true, value: await store.get(String(args[0])) };
        if (method === 'getOccurrence') return { ok: true, value: await store.getOccurrence(String(args[0])) };
        if (method === 'changeScope') {
          const [sessionId, eventId] = args;
          // Only the session the grant was made for may use it.
          if (owner.level !== 'session' || owner.sessionId !== sessionId || changes.get(sessionId) !== eventId)
            return { ok: true, value: undefined };
          return { ok: true, value: (await store.get(String(eventId)))?.owner };
        }
        // The authenticated caller tuple is the creator. Its applied profile is not known here, so it stays unknown.
        const creator =
          owner.level === 'session'
            ? () => ({ workspaceId: owner.workspaceId, sessionId: owner.sessionId })
            : undefined;
        let audit: CommittedAuditMutation | undefined;
        const scope = forOwner(owner, {
          ...(actionChecked ? checked : {}),
          creator,
          auditTrail: async (mutation) => {
            audit = mutation;
          },
        }).scope;
        const operation = scope[method];
        if (typeof operation !== 'function')
          throw new CalendarRequestError({ message: 'Unsupported calendar operation.', status: 400 });
        return {
          ok: true,
          value: await (operation as (...input: unknown[]) => unknown).apply(scope, args),
          ...(audit ? { audit } : {}),
        };
      } catch (error) {
        if (error instanceof CalendarRequestError) return { ok: false, error: error.message, status: error.status };
        onError(error);
        return { ok: false, error: message(error) };
      }
    },
    async federated(operation, owner, input) {
      const scope = forOwner(owner).scope;
      const body =
        input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      if (
        ['create', 'update', 'action'].includes(operation) &&
        body.destinationHostId !== undefined &&
        body.destinationHostId !== hostId
      )
        throw new CalendarRequestError({ message: 'Write destination does not match this host.', status: 400 });
      if (operation === 'list') {
        // A C8 partial result has no page metadata, so serve every page rather than drop the later ones.
        const events: CalendarEvent[] = [];
        let cursor: string | undefined;
        do {
          const page = await scope.list(
            Number(body.from),
            Number(body.to),
            cursor,
            body.tz as string | undefined,
            body.filters ?? {},
          );
          events.push(...page.events);
          cursor = page.cursor;
        } while (cursor);
        return { events };
      }
      if (operation === 'create') return scope.create(body);
      if (typeof body.id !== 'string')
        throw new CalendarRequestError({ message: 'An event id is required.', status: 400 });
      if (operation === 'get') {
        // History checks the owner can see the event.
        await scope.history(body.id);
        return store.get(body.id);
      }
      if (operation === 'update') return scope.update(body.id, body.patch);
      if (operation === 'history') return scope.history(body.id, body.cursor as string | undefined);
      if (operation === 'action' && ['pause', 'resume', 'cancel', 'run-now'].includes(String(body.action)))
        return scope.action(body.id, body.action as Parameters<CalendarScope['action']>[1]);
      throw new CalendarRequestError({ message: 'Unsupported workspace calendar operation.', status: 400 });
    },
    async alarm() {
      await retain();
      await scheduler.tick();
      await wakePending();
    },
    async close() {
      scheduler.stop();
      dispatcher.dispose();
      await store.close();
    },
  };
}

const actionOf = (input: unknown): CalendarAction | undefined =>
  input && typeof input === 'object' && 'action' in input ? (input.action as CalendarAction | undefined) : undefined;

/** A session's view of its owner's cloud Calendar. Its own fires run on its local executors. */
export function createCalendarRemoteRoot(call: CalendarCloudCall, onError: (error: unknown) => void): CalendarRoot {
  const executors = createCalendarExecutors();
  const invoke = async (
    request: CalendarCloudRequest,
    admittedMember?: Parameters<CalendarCloudCall>[1],
    auditTrail?: CalendarOwnerOptions['auditTrail'],
    caller?: CommittedAuditMutation['caller'],
    invocation?: CalendarOwnerOptions['invocation'],
  ): Promise<unknown> => {
    const reply = await (admittedMember ? call(request, admittedMember) : call(request));
    if (reply.ok) {
      // Only the authority knows whether a sourced write actually changed the event.
      if (reply.audit) await recordCalendarAudit(auditTrail, { ...reply.audit, caller }, invocation);
      return reply.value;
    }
    throw reply.status
      ? new CalendarRequestError({ message: reply.error, status: reply.status })
      : new Error(reply.error);
  };
  const store: CalendarRoot['store'] = {
    get: async (id) => (await invoke({ owner: GLOBAL, method: 'get', args: [id] })) as never,
    getOccurrence: async (id) => (await invoke({ owner: GLOBAL, method: 'getOccurrence', args: [id] })) as never,
  };
  const forOwner = (
    owner: CalendarOwner,
    options: CalendarOwnerOptions = {},
    admittedMember?: Parameters<CalendarCloudCall>[1],
  ): CalendarRoot => {
    const remote =
      (method: CalendarCloudMethod) =>
      (...args: unknown[]) =>
        invoke({ owner, method, args }, undefined, options.auditTrail, undefined, options.invocation);
    // Launchers live in the session, so the session checks an event's action before the Calendar saves it.
    const withAction =
      (method: CalendarCloudMethod, draft: (args: unknown[]) => unknown, caller?: CommittedAuditMutation['caller']) =>
      async (...args: unknown[]) => {
        const action = actionOf(draft(args));
        if (action && options.validateAction) {
          try {
            await options.validateAction(action);
          } catch (error) {
            throw new CalendarRequestError({ message: message(error), status: 400 });
          }
        }
        return invoke(
          { owner, method, args, actionChecked: !!action && !!options.validateAction },
          admittedMember,
          options.auditTrail,
          caller,
          options.invocation,
        );
      };
    const scope = {
      owner,
      list: remote('list'),
      page: (input?: unknown) => remote('page')(input ?? {}),
      listOwned: remote('listOwned'),
      create: (input, caller) => withAction('create', ([draft]) => draft, caller)(input),
      update: (id, patch, expectedRevision, caller) =>
        withAction('update', ([, draft]) => draft, caller)(
          id,
          patch,
          ...(expectedRevision === undefined ? [] : [expectedRevision]),
        ),
      action: (id, action, expectedRevision, caller) =>
        invoke(
          {
            owner,
            method: 'action',
            args: expectedRevision === undefined ? [id, action] : [id, action, expectedRevision],
          },
          undefined,
          options.auditTrail,
          caller,
          options.invocation,
        ),
      history: remote('history'),
      ask: remote('ask'),
      writeSourced: withAction('writeSourced', ([, draft]) => draft),
      cancelSourced: remote('cancelSourced'),
      listSourced: remote('listSourced'),
      listVisibleSourced: remote('listVisibleSourced'),
      targets: remote('targets'),
    } as CalendarScope;
    return {
      scope,
      api: createCalendarApi(
        scope,
        onError,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (member) => forOwner(owner, options, member).scope,
        async (id) => (await invoke({ owner, method: 'get', args: [id] })) as CalendarEvent | undefined,
      ),
      executors,
      store,
      forOwner,
      async ownedSchedule() {
        try {
          // The RPC authority pins the caller's host. Normalize its qualified owner to the session's local form,
          // as the Node root does for central events, while still rejecting a different owner tuple.
          const events = (await scope.listOwned()).flatMap((event) => {
            const qualified =
              owner.level !== 'global' && event.owner.level !== 'global' && owner.hostId === undefined
                ? { ...owner, hostId: event.owner.hostId }
                : owner;
            return sameCalendarOwner(qualified, event.owner) ? [{ ...event, owner } as CalendarEvent] : [];
          });
          return {
            status: 'ok',
            events,
            busy: (id) => hasOpenCalendarOccurrence(id, (cursor) => scope.history(id, cursor)),
          };
        } catch {
          return { status: 'unavailable', reason: 'Calendar schedule is unavailable.' };
        }
      },
      async changeScope(sessionId, eventId) {
        const changed = await invoke({ owner, method: 'changeScope', args: [sessionId, eventId] });
        return changed
          ? forOwner(changed as CalendarOwner, { auditTrail: options.auditTrail, invocation: options.invocation }).scope
          : undefined;
      },
    };
  };
  return forOwner(GLOBAL);
}
