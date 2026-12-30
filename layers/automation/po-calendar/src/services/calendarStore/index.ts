import { parsePoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { ScopedPoDbSessionHook } from '@agimon-ai/po-db';
import { Cause, Effect } from 'effect';
import { Check } from 'typebox/value';

import { DEFAULT_CALENDAR_PENDING_EXPIRY_MS } from '../../constants/calendar';
import {
  CalendarEventSchema,
  CalendarWorkerRequestSchema,
  CalendarOccurrenceSchema,
  canonicalCalendarJson,
  mergeCalendarEvent,
  parseCalendarEventInput,
  parseCalendarEventPatch,
  validateCalendarExecution,
} from '../../schemas/calendar';
import type {
  CalendarEvent,
  CalendarEventInput,
  CalendarEventSource,
  CalendarOccurrence,
  CalendarOccurrencePatch,
} from '../../types/calendar';
import type {
  CalendarVerifiedWorkerContext,
  CalendarWorkerRequest,
  CalendarWorkerReceiveReply,
  CalendarWorkerDecision,
} from '../../types/calendarApi';
import { calendarStatements, calendarVariant } from '../calendarModel';
import { listNotices, openNotice, readNotice, updateNotice } from '../calendarNotice';
import { calendarOutboxRow } from '../calendarOutbox';
import { delayMs, firstDue, hasDelay, missedRange, nextDue, placeDue, validateSchedule } from '../calendarSchedule';
import { calendarWorkflowLauncher } from '../calendarSetup';
import { CALENDAR_SQLITE_FIELDS } from '../calendarSql';
import { isRetiredCalendarWake } from '../calendarWake';
import type {
  CalendarClaim,
  CalendarOutboxRow,
  CalendarProfileGrant,
  CalendarQueueStore,
  CalendarStore,
  CalendarStoreOptions,
} from './type';

const RESERVATION_MS = 30_000;
const digest = async (value: unknown) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalCalendarJson(value)))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
const EVENT_CHANGED = 'event-changed';
const INTERRUPTED = { state: 'pending', outcome: 'interrupted' } as const;

function matchesProfileGrant(event: CalendarEvent, grant: CalendarProfileGrant, hostId: string): boolean {
  const { centralJob: job, owner, target } = event;
  const member = parsePoSessionStarter(grant?.member);
  const pin = grant?.pin;
  return (
    !!member?.org &&
    pin?.ref?.scope === 'org' &&
    typeof pin.ref.id === 'string' &&
    pin.ref.id.length > 0 &&
    Number.isSafeInteger(pin.version) &&
    pin.version > 0 &&
    typeof pin.personaPrompt === 'string' &&
    pin.personaPrompt.length > 0 &&
    owner.level === 'session' &&
    owner.hostId === hostId &&
    !!job &&
    !job.portable &&
    job.lane.targetHostId === hostId &&
    job.origin.hostId === hostId &&
    job.origin.workspaceId === owner.workspaceId &&
    canonicalCalendarJson(job.origin.owner) === canonicalCalendarJson(owner) &&
    target.hostId === hostId &&
    (target.kind === 'existingSession'
      ? target.sessionId === owner.sessionId
      : target.workspaceId === owner.workspaceId && event.assignment?.profile === pin.ref.id)
  );
}
type Database = NonNullable<CalendarStoreOptions['database']>;
type Executor = Parameters<Parameters<Database['transaction']>[0]>[0];
interface JsonRow {
  data: string;
}
function eventFrom(row: JsonRow | undefined): CalendarEvent | undefined {
  if (!row) return undefined;
  const value: unknown = JSON.parse(row.data);
  if (!Check(CalendarEventSchema, value)) throw new Error('Invalid persisted calendar event');
  return value as CalendarEvent;
}
function occurrenceFrom(row: JsonRow | undefined): CalendarOccurrence | undefined {
  if (!row) return undefined;
  const value: unknown = JSON.parse(row.data);
  if (!Check(CalendarOccurrenceSchema, value)) throw new Error('Invalid persisted calendar occurrence');
  return value as CalendarOccurrence;
}

const clearJob = async (tx: Executor, id: string) => {
  await tx.run('DELETE FROM calendar_actionable_deadlines WHERE occurrence_id=?', id);
  await tx.run('DELETE FROM calendar_pending_jobs WHERE occurrence_id=?', id);
  await tx.run('DELETE FROM calendar_pending_wakes WHERE occurrence_id=?', id);
};
const updateOccurrence = async (tx: Executor, occurrence: CalendarOccurrence) =>
  tx.run('UPDATE calendar_occurrences SET data = ? WHERE id = ?', JSON.stringify(occurrence), occurrence.id);
const queued = async (tx: Executor, eventId: string) =>
  (
    await tx.all<JsonRow>(
      `SELECT data FROM calendar_occurrences WHERE event_id = ? AND ${calendarVariant(tx)({ postgres: () => "data::jsonb ->> 'state'", sqlite: () => "json_extract(data,'$.state')" })}='queued'`,
      eventId,
    )
  ).map((row) => occurrenceFrom(row)!);
const dirtyHistory = (tx: Executor, eventId: string) =>
  tx.run('INSERT OR IGNORE INTO calendar_history_dirty(event_id) VALUES(?)', eventId);
const skipQueued = async (tx: Executor, eventId: string, timestamp: number, cloud = false) => {
  for (const occurrence of await queued(tx, eventId))
    if (occurrence.state === 'queued') {
      if (cloud) {
        await dirtyHistory(tx, eventId);
        if (occurrence.centralJob)
          await tx.run('DELETE FROM calendar_queue_reservations WHERE occurrence_id=?', occurrence.id);
      }
      if (occurrence.centralJob)
        await calendarVariant(tx)({ sqlite: () => clearJob(tx, occurrence.id), postgres: async () => {} });
      await updateOccurrence(tx, {
        ...occurrence,
        ...(occurrence.centralJob
          ? {
              centralJob: {
                ...occurrence.centralJob,
                phase: 'cancelled' as const,
              },
            }
          : {}),
        state: 'skipped',
        skippedCount: 1,
        error: EVENT_CHANGED,
        updatedAt: timestamp,
      });
    }
};

/** Replay the same cancellation as owner deletion, without scheduling work inside a purge transaction.
 * Old file rows may not yet carry homeHostId. Never cancel a peer's session with the same id. */
export function calendarSessionHook(hostId: () => string, now: () => number): ScopedPoDbSessionHook {
  return async (sessionId, scope) => {
    const tx = calendarStatements(scope);
    const variant = calendarVariant(tx);
    const rows = await tx.all<JsonRow>(
      variant({
        postgres: () => "SELECT data FROM calendar_events WHERE data::jsonb #>> '{owner,sessionId}' = ?",
        sqlite: () => `SELECT data FROM calendar_events WHERE ${CALENDAR_SQLITE_FIELDS.field('owner.sessionId')} = ?`,
      }),
      sessionId,
    );
    const local = hostId();
    for (const row of rows) {
      const event = JSON.parse(row.data) as CalendarEvent;
      if (
        event.owner.level !== 'session' ||
        (event.homeHostId ?? local) !== local ||
        (event.owner.hostId ?? local) !== local ||
        (event.status !== 'active' && event.status !== 'paused')
      )
        continue;
      event.status = 'cancelled';
      event.revision++;
      event.updatedAt = now();
      event.nextDueAt = null;
      delete event.nominalDueAt;
      await skipQueued(tx, event.id, event.updatedAt);
      await tx.run('UPDATE calendar_events SET data = ? WHERE id = ?', JSON.stringify(event), event.id);
      await variant({
        postgres: async () => {},
        sqlite: () =>
          tx.run(
            `UPDATE calendar_outbox SET eligible_retry_at=${CALENDAR_SQLITE_FIELDS.field('nextRetryAt')} WHERE ${CALENDAR_SQLITE_FIELDS.field('request.record.recordId')}=?`,
            event.id,
          ),
      });
    }
  };
}

export async function createCalendarStore(options: CalendarStoreOptions): Promise<CalendarStore & CalendarQueueStore> {
  const now = options.now ?? Date.now;
  const id = options.id ?? (() => crypto.randomUUID());
  const hostId = () => (typeof options.hostId === 'function' ? options.hostId() : options.hostId) ?? 'local';
  const db = options.database;
  const variant = calendarVariant(db);
  const project = (sqlite: () => Promise<void>) => variant({ sqlite, postgres: async () => {} });
  // Only static field paths and aliases belong here. Values are always bound separately.
  const field = (path: string, column = 'data') =>
    variant({
      postgres: () => `(${column}::jsonb #>> '{${path.replaceAll('.', ',')}}')`,
      sqlite: () => CALENDAR_SQLITE_FIELDS.field(path, column),
    });
  const millis = (path: string, column = 'data') => `CAST(${field(path, column)} AS BIGINT)`;
  const projectEvent = async (tx: Executor, event: CalendarEvent) => {
    const lane = event.centralJob?.lane;
    if (lane)
      await tx.run(
        'INSERT OR REPLACE INTO calendar_event_lanes(event_id,setup,host,session_id) VALUES(?,?,?,?)',
        event.id,
        lane.setupDigest,
        lane.targetHostId ?? '',
        event.target.kind === 'existingSession' ? event.target.sessionId : '',
      );
    else await tx.run('DELETE FROM calendar_event_lanes WHERE event_id=?', event.id);
    await tx.run(
      `UPDATE calendar_outbox SET eligible_retry_at=CASE WHEN ?='paused' THEN NULL ELSE ${millis('nextRetryAt')} END WHERE ${field('request.record.recordId')}=?`,
      event.status,
      event.id,
    );
  };
  const projectJob = async (tx: Executor, occurrence: CalendarOccurrence) => {
    const job = occurrence.centralJob;
    if (options.cloudWakes && occurrence.state !== 'queued' && occurrence.state !== 'running') {
      await dirtyHistory(tx, occurrence.eventId);
      if (job && ['settled', 'expired', 'cancelled'].includes(job.phase))
        await tx.run('DELETE FROM calendar_queue_reservations WHERE occurrence_id=?', occurrence.id);
    }
    if (!job) return;
    return project(async () => {
      await clearJob(tx, occurrence.id);
      if (job.phase !== 'pending' && job.phase !== 'reserved' && job.phase !== 'unknown') return;
      const deadline =
        job.phase === 'unknown'
          ? occurrence.updatedAt + RESERVATION_MS
          : job.phase === 'reserved'
            ? Math.min(job.expiresAt, (await credentials(tx, occurrence.id))!.until)
            : job.expiresAt;
      await tx.run(
        'INSERT INTO calendar_actionable_deadlines(occurrence_id,phase,deadline_ms) VALUES(?,?,?)',
        occurrence.id,
        job.phase,
        deadline,
      );
      if (job.phase !== 'pending') return;
      const event = job.snapshot.event;
      const policy = event.centralJob!;
      const owner = event.owner;
      const workspace = policy.portable
        ? ''
        : (policy.origin.workspaceId ??
          (owner.level !== 'global'
            ? owner.workspaceId
            : event.target.kind === 'newSession'
              ? event.target.workspaceId
              : ''));
      const principal = policy.origin.principal ?? (owner.level === 'global' ? owner.principal : undefined);
      const grant = await tx.get('SELECT 1 FROM calendar_profile_grants WHERE event_id=?', occurrence.eventId);
      const target =
        event.target.kind === 'existingSession' ? event.target.sessionId : calendarWorkflowLauncher(event, hostId());
      const pin = grant && owner.level === 'session' ? owner.sessionId : target;
      const unclaimable =
        !!grant && (owner.level !== 'session' || owner.hostId !== hostId() || (!!target && target !== pin));
      const local = !job.lane.targetHostId || job.lane.targetHostId === hostId();
      await tx.run(
        `INSERT INTO calendar_pending_jobs(occurrence_id,event_id,lane,sequence,workspace,principal,external_eligible,local_wake_eligible,local_pinned_session_id,local_unclaimable) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        occurrence.id,
        occurrence.eventId,
        canonicalCalendarJson(job.lane),
        job.sequence,
        workspace,
        policy.visibility === 'shared' ? '' : canonicalCalendarJson(principal ?? null),
        grant ? 0 : 1,
        Number(local),
        pin ?? '',
        Number(unclaimable),
      );
      if (local && !unclaimable && options.cloudWakes)
        await tx.run(
          'INSERT INTO calendar_pending_wakes(occurrence_id,wake_due_at,retry_attempts) VALUES(?,?,0)',
          occurrence.id,
          job.enqueuedAt,
        );
    });
  };
  const saveOccurrence = async (tx: Executor, occurrence: CalendarOccurrence) => {
    await updateOccurrence(tx, occurrence);
    await projectJob(tx, occurrence);
  };
  // Publish only after commit, and never for an empty scheduler check or a rolled-back write.
  const transaction = async <T>(work: (tx: Executor) => Promise<T>): Promise<T> => {
    let changed = false;
    const result = await db.transaction((tx) =>
      work({
        variant: tx.variant,
        readEvent: tx.readEvent,
        saveEvent:
          tx.saveEvent &&
          (async (id, data) => {
            await tx.saveEvent!(id, data);
            changed = true;
          }),
        get: (sql, ...params) => tx.get(sql, ...params),
        all: (sql, ...params) => tx.all(sql, ...params),
        async run(sql, ...params) {
          await tx.run(sql, ...params);
          changed = true;
        },
        async runCounted(sql, ...params) {
          const count = await tx.runCounted(sql, ...params);
          changed = true;
          return count;
        },
      }),
    );
    if (changed) options.onChanged?.();
    return result;
  };
  let unreportedAuditFailures = 0;
  const emitCommitted = async (commit: import('../calendarAudit/type').CalendarAuditCommit) => {
    if (!options.onCommitted) return;
    try {
      await options.onCommitted(commit);
    } catch (cause) {
      const failure = new Error('Calendar audit failed after commit. The event was saved.', { cause });
      // Never retry a committed event, even if the notice service has already shut down.
      if (!options.onAuditError) {
        unreportedAuditFailures++;
        return;
      }
      try {
        await options.onAuditError(failure);
      } catch {
        // Keep a bounded diagnostic without retaining event data or errors from a retired host.
        unreportedAuditFailures++;
      }
    }
  };
  const read = async (tx: Executor, eventId: string) =>
    eventFrom(
      tx.readEvent
        ? await tx.readEvent(eventId)
        : await tx.get<JsonRow>('SELECT data FROM calendar_events WHERE id = ?', eventId),
    );
  const events = async (tx: Executor, where = '', ...params: (string | number)[]) =>
    (await tx.all<JsonRow>('SELECT data FROM calendar_events ' + where, ...params)).map((row) => eventFrom(row)!);
  const write = async (tx: Executor, event: CalendarEvent) => {
    if (tx.saveEvent) await tx.saveEvent(event.id, JSON.stringify(event));
    else
      await tx.run(
        'INSERT INTO calendar_events (id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
        event.id,
        JSON.stringify(event),
      );
    await project(() => projectEvent(tx, event));
  };
  const readOccurrence = async (tx: Executor, occurrenceId: string) =>
    occurrenceFrom(await tx.get<JsonRow>('SELECT data FROM calendar_occurrences WHERE id = ?', occurrenceId));
  const insert = async (
    tx: Executor,
    event: CalendarEvent,
    dueAt: number,
    state: CalendarOccurrence['state'],
    patch: CalendarOccurrencePatch = {},
    snapshotDigest?: string,
  ): Promise<CalendarOccurrence> => {
    if (event.centralJob && state === 'queued') {
      const existing = occurrenceFrom(
        await tx.get<JsonRow>(
          'SELECT data FROM calendar_occurrences WHERE event_id = ? AND revision = ? AND due_at = ?',
          event.id,
          event.revision,
          dueAt,
        ),
      );
      if (existing) return existing;
    }
    // ponytail: same-millisecond fires use the next free ms; a separate admission key needs a schema migration.
    while (
      await tx.get(
        'SELECT id FROM calendar_occurrences WHERE event_id = ? AND revision = ? AND due_at = ?',
        event.id,
        event.revision,
        dueAt,
      )
    )
      dueAt += 1;
    const occurrence: CalendarOccurrence = {
      id: id(),
      eventId: event.id,
      revision: event.revision,
      dueAt,
      state,
      skippedCount: state === 'skipped' ? 1 : 0,
      createdAt: now(),
      updatedAt: now(),
      ...patch,
    };
    if (event.centralJob && state === 'queued') {
      if (!snapshotDigest) throw new Error('Missing calendar snapshot digest');
      await tx.run('UPDATE calendar_queue_sequence SET value = value + 1 WHERE id = 1');
      const sequence = (await tx.get<{ value: number }>('SELECT value FROM calendar_queue_sequence WHERE id = 1'))!
        .value;
      const {
        id: _id,
        revision: _revision,
        homeHostId: _home,
        status: _status,
        nextDueAt: _next,
        nominalDueAt: _nominal,
        createdAt: _created,
        updatedAt: _updated,
        source: _source,
        pauseReason: _pause,
        peerTitleSafe: _peerTitle,
        ...input
      } = event;
      occurrence.centralJob = {
        sequence,
        enqueuedAt: now(),
        expiresAt: now() + (event.centralJob.pendingExpiryMs ?? DEFAULT_CALENDAR_PENDING_EXPIRY_MS),
        idempotencyKey: JSON.stringify([event.id, event.revision, dueAt]),
        lane: event.centralJob.lane,
        snapshot: { event: input, digest: snapshotDigest },
        phase: 'pending',
      };
    }
    await tx.run(
      'INSERT INTO calendar_occurrences(id,event_id,revision,due_at,data) VALUES (?,?,?,?,?)',
      occurrence.id,
      event.id,
      event.revision,
      dueAt,
      JSON.stringify(occurrence),
    );
    await projectJob(tx, occurrence);
    if (!event.centralJob && state === 'queued' && event.target.hostId && event.target.hostId !== event.homeHostId) {
      const row = await calendarOutboxRow(event, occurrence, now());
      await calendarVariant(tx)({
        postgres: () =>
          tx.run('INSERT INTO calendar_outbox (occurrence_id,data) VALUES(?,?)', occurrence.id, JSON.stringify(row)),
        sqlite: () =>
          tx.run(
            'INSERT INTO calendar_outbox (occurrence_id,data,eligible_retry_at) VALUES(?,?,?)',
            occurrence.id,
            JSON.stringify(row),
            row.nextRetryAt,
          ),
      });
    }
    return occurrence;
  };
  /** Any queued or running fire of the event, from any revision, keeps the next one out. */
  const busy = async (tx: Executor, eventId: string) =>
    !!(await tx.get(
      `SELECT 1 FROM calendar_occurrences WHERE event_id=? AND ${field('state')} IN ('queued','running') LIMIT 1`,
      eventId,
    ));
  const admit = async (
    tx: Executor,
    event: CalendarEvent,
    dueAt: number,
    snapshotDigest?: string,
    nominalAt?: number,
  ) => {
    const nominal = nominalAt === undefined ? {} : { nominalAt };
    return (await busy(tx, event.id))
      ? insert(tx, event, dueAt, 'skipped', { error: 'busy', ...nominal })
      : insert(tx, event, dueAt, 'queued', nominal, snapshotDigest);
  };
  // ponytail: linear scan of every event; add a source index when plugins sync hundreds of events.
  const sourced = async (tx: Executor, owner: CalendarEvent['owner'], source: CalendarEventSource) =>
    (
      await events(
        tx,
        `WHERE ${field('source.packageName')}=? AND ${field('source.externalId')}=?`,
        source.packageName,
        source.externalId,
      )
    ).find(
      (event) =>
        event.source?.packageName === source.packageName &&
        event.source.externalId === source.externalId &&
        canonicalCalendarJson(event.owner) === canonicalCalendarJson(owner),
    );
  const parseInput = (input: CalendarEventInput) => {
    parseCalendarEventInput(input);
    validateSchedule(input.schedule);
  };
  // The compatibility loop tools use the first 80 characters of the prompt as the title.
  const peerTitleSafe = (input: CalendarEventInput) => input.prompt?.slice(0, 80) !== input.title;
  const fresh = (
    input: CalendarEventInput,
    timestamp: number,
    source?: CalendarEventSource,
    eventId = id(),
  ): CalendarEvent => {
    const principal = options.owner?.();
    const event: CalendarEvent = {
      ...input,
      // On a claimed host a new global event is the owner's, or their phones never see it.
      ...(input.owner.level === 'global' && !input.owner.principal && principal
        ? {
            owner: {
              level: 'global' as const,
              principal: {
                issuer: principal.issuer,
                subject: principal.subject,
              },
            },
          }
        : {}),
      homeHostId: hostId(),
      ...(source ? { source } : {}),
      ...(peerTitleSafe(input) ? { peerTitleSafe: true } : {}),
      id: eventId,
      revision: 1,
      status: 'active',
      nextDueAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    // A delayed one-off must still be nominally in the future; the delay never rescues a past time.
    if (input.schedule.kind === 'once' && hasDelay(input.schedule) && input.schedule.at <= timestamp)
      throw new Error('Schedule has no future run');
    const first = firstDue(input.schedule, timestamp);
    if (first === null) throw new Error('Schedule has no future run');
    Object.assign(event, placeDue(input.schedule, first, event.id));
    return event;
  };
  const snapshotHash = async (event: CalendarEvent | undefined) => {
    if (!event?.centralJob) return undefined;
    const {
      id: _id,
      revision: _revision,
      homeHostId: _home,
      status: _status,
      nextDueAt: _next,
      nominalDueAt: _nominal,
      createdAt: _created,
      updatedAt: _updated,
      source: _source,
      pauseReason: _pause,
      peerTitleSafe: _peerTitle,
      ...input
    } = event;
    return digest(input);
  };
  // Keep hashing outside the write lock. A retiring mount can interrupt preparation,
  // but a transaction that has started must finish committing and notifying.
  const preparedTransaction = async <Input, A>(
    prepare: () => Promise<Input>,
    commit: (tx: Executor, input: Input) => Promise<A>,
  ) => {
    const save = (input: Input) => transaction((tx) => commit(tx, input));
    if (!options.run) return save(await prepare());
    return options.run(
      Effect.gen(function* () {
        const input = yield* Effect.tryPromise({ try: prepare, catch: (cause) => new Cause.UnknownError(cause) });
        return yield* Effect.uninterruptible(
          Effect.tryPromise({ try: () => save(input), catch: (cause) => new Cause.UnknownError(cause) }),
        );
      }),
    );
  };
  const claimSnapshot = async (eventId: string) => {
    const candidate = await read(db, eventId);
    return { candidate, hash: await snapshotHash(candidate) };
  };
  type Credential = {
    generation: number;
    enrollmentGeneration?: number;
    token: string;
    hostId: string;
    principal: CalendarVerifiedWorkerContext['principal'];
    until: number;
  };
  const credentials = async (tx: Executor, occurrenceId: string): Promise<Credential | undefined> => {
    const row = await tx.get<JsonRow>(
      'SELECT data FROM calendar_queue_reservations WHERE occurrence_id = ?',
      occurrenceId,
    );
    return row ? JSON.parse(row.data) : undefined;
  };
  // A committed cursor makes each bootstrap transaction independently resumable.
  await project(async () => {
    for (const table of ['calendar_events', 'calendar_occurrences', 'calendar_outbox']) {
      while (
        await db.transaction(async (tx) => {
          const marker = await tx.get<{ cursor: string }>(
            'SELECT cursor FROM calendar_index_state WHERE name=?',
            table,
          );
          if (marker?.cursor === '') return false;
          const key = table === 'calendar_outbox' ? 'occurrence_id' : 'id';
          const rows = await tx.all<JsonRow & { id: string }>(
            `SELECT ${key} AS id,data FROM ${table} WHERE ${key}>? ORDER BY ${key} LIMIT 200`,
            marker?.cursor ?? '',
          );
          for (const row of rows) {
            if (table === 'calendar_occurrences') {
              if (['pending', 'reserved', 'unknown'].includes(JSON.parse(row.data).centralJob?.phase))
                await projectJob(tx, occurrenceFrom(row)!);
            } else if (table === 'calendar_events') {
              const event = eventFrom(row)!;
              if (event.centralJob) await projectEvent(tx, event);
            } else
              await tx.run(
                `UPDATE calendar_outbox SET eligible_retry_at=${millis('nextRetryAt')} WHERE occurrence_id=? AND NOT EXISTS(SELECT 1 FROM calendar_events e WHERE e.id=${field('request.record.recordId', 'calendar_outbox.data')} AND ${field('status', 'e.data')}='paused')`,
                row.id,
              );
          }
          await tx.run(
            'INSERT OR REPLACE INTO calendar_index_state(name,cursor) VALUES(?,?)',
            table,
            rows.length === 200 ? rows[199]!.id : '',
          );
          return rows.length === 200;
        })
      )
        continue;
    }
  });
  // An index selects candidates, never authorizes them. Only facts about the job itself
  // can terminalize it; another session or host may still be able to claim it.
  const valid = async (tx: Executor, occurrence: CalendarOccurrence, timestamp: number) => {
    const job = occurrence.centralJob!;
    if (job.phase !== 'pending' && job.phase !== 'reserved') return true;
    const event = await read(tx, occurrence.eventId);
    const reason =
      event && isRetiredCalendarWake(event)
        ? 'retired-wake-source'
        : !event || event.revision !== occurrence.revision || event.status === 'cancelled'
          ? EVENT_CHANGED
          : job.expiresAt <= timestamp
            ? 'pending-expired'
            : undefined;
    if (!reason) return true;
    job.phase = reason === 'pending-expired' ? 'expired' : 'cancelled';
    await saveOccurrence(tx, { ...occurrence, state: 'skipped', error: reason, updatedAt: timestamp });
    return false;
  };
  const maintain = async (tx: Executor, timestamp: number) => {
    for (const row of await calendarVariant(tx)({
      postgres: () =>
        tx.all<JsonRow>(
          `SELECT data FROM calendar_occurrences WHERE ${field('centralJob.phase')} IN ('unknown','pending','reserved')`,
        ),
      sqlite: () =>
        tx.all<JsonRow>(
          `SELECT o.data FROM calendar_actionable_deadlines d CROSS JOIN calendar_occurrences o ON o.id=d.occurrence_id WHERE d.deadline_ms<=? ORDER BY d.deadline_ms,d.occurrence_id LIMIT 200`,
          timestamp,
        ),
    })) {
      const occurrence = occurrenceFrom(row)!;
      const job = occurrence.centralJob;
      if (job?.phase === 'unknown' && occurrence.updatedAt + RESERVATION_MS <= timestamp) {
        // A worker that lost its attempt may still report a late result within one lease; after that the
        // attempt is treated as interrupted so the event is not left running and busy.
        job.phase = 'settled';
        occurrence.state = 'interrupted';
        occurrence.error = 'worker-unconfirmed';
        occurrence.updatedAt = timestamp;
        await saveOccurrence(tx, occurrence);
        continue;
      }
      if (!job || !['pending', 'reserved'].includes(job.phase)) continue;
      if (!(await valid(tx, occurrence, timestamp))) continue;
      if (job.phase === 'reserved' && (await credentials(tx, occurrence.id))!.until <= timestamp) {
        job.phase = 'pending';
        delete job.claimantHostId;
      } else continue;
      occurrence.updatedAt = timestamp;
      await saveOccurrence(tx, occurrence);
    }
  };
  const operate = async (
    context: CalendarVerifiedWorkerContext,
    request: CalendarWorkerRequest,
    timestamp: number,
  ): Promise<CalendarWorkerReceiveReply | CalendarWorkerDecision> => {
    if (
      !Check(CalendarWorkerRequestSchema, request) ||
      !Number.isSafeInteger(timestamp) ||
      timestamp < 0 ||
      (context.enrollmentGeneration !== undefined &&
        (!Number.isSafeInteger(context.enrollmentGeneration) || context.enrollmentGeneration < 1)) ||
      [
        context.hostId,
        context.principal?.issuer,
        context.principal?.subject,
        context.securityScope,
        context.setupDigest,
      ].some((value) => typeof value !== 'string' || !value.length || value.length > 1024)
    )
      throw new Error('Invalid calendar worker request');
    const key = JSON.stringify([context.principal, context.hostId, request.operation, request.input.requestId]);
    let after = 0;
    while (true) {
      const result = await preparedTransaction(
        () => digest({ context, request }),
        async (tx, hash) => {
          const cached = await tx.get<JsonRow>('SELECT data FROM calendar_queue_requests WHERE id = ?', key);
          if (cached) {
            const saved = JSON.parse(cached.data) as {
              hash: string;
              reply: CalendarWorkerReceiveReply | CalendarWorkerDecision;
            };
            if (saved.hash !== hash) throw new Error('Calendar request id reused with different input');
            return saved.reply;
          }
          await maintain(tx, timestamp);
          let reply: CalendarWorkerReceiveReply | CalendarWorkerDecision = {
            status: 'rejected',
            reason: 'reservation-invalid',
          };
          const visibleJob = (occurrence: CalendarOccurrence) => {
            const job = occurrence.centralJob!;
            const event = job.snapshot.event;
            const policy = event.centralJob;
            const principal =
              policy?.origin.principal ?? (event.owner.level === 'global' ? event.owner.principal : undefined);
            const workspace =
              policy?.origin.workspaceId ??
              (event.owner.level !== 'global'
                ? event.owner.workspaceId
                : event.target.kind === 'newSession'
                  ? event.target.workspaceId
                  : undefined);
            return (
              (policy?.portable || !workspace || workspace === context.workspaceId) &&
              (policy?.visibility === 'shared' ||
                (!!principal && canonicalCalendarJson(principal) === canonicalCalendarJson(context.principal)))
            );
          };
          const authorized = (occurrence: CalendarOccurrence) => {
            const job = occurrence.centralJob!;
            const workflowOwner = calendarWorkflowLauncher(job.snapshot.event, context.hostId);
            return (
              visibleJob(occurrence) &&
              job.lane.securityScope === context.securityScope &&
              job.lane.setupDigest === context.setupDigest &&
              (!context.sessionId ||
                job.snapshot.event.target.kind !== 'existingSession' ||
                job.snapshot.event.target.sessionId === context.sessionId) &&
              (!context.sessionId || !workflowOwner || workflowOwner === context.sessionId) &&
              (!job.lane.targetHostId || job.lane.targetHostId === context.hostId)
            );
          };
          const admittedProfileWorker = async (occurrence: CalendarOccurrence) => {
            if (!(await tx.get('SELECT event_id FROM calendar_profile_grants WHERE event_id = ?', occurrence.eventId)))
              return true;
            const owner = occurrence.centralJob!.snapshot.event.owner;
            return (
              owner.level === 'session' &&
              owner.hostId === context.hostId &&
              owner.workspaceId === context.workspaceId &&
              owner.sessionId === context.sessionId
            );
          };
          if (request.operation === 'receive') {
            const lane = request.input.lane;
            reply = { status: 'empty' };
            if (
              lane.securityScope !== context.securityScope ||
              lane.setupDigest !== context.setupDigest ||
              (lane.targetHostId && lane.targetHostId !== context.hostId)
            )
              throw new Error('Calendar worker lane mismatch');
            const internal = context.hostId === hostId() && !!context.sessionId;
            const principal = canonicalCalendarJson(context.principal);
            const laneKey = canonicalCalendarJson(lane);
            // Equality-prefix seeks let SQLite merge each ordered stream without sorting a lane.
            const streams: string[] = [];
            const bindings: (string | number)[] = [];
            for (const workspace of context.workspaceId ? ['', context.workspaceId] : ['']) {
              const seeks: string[] = [];
              for (const pin of internal ? ['', context.sessionId!] : ['']) {
                for (const shared of [true, false]) {
                  const eligibility = internal
                    ? 'local_wake_eligible=1 AND local_unclaimable=0 AND local_pinned_session_id=?'
                    : 'external_eligible=1';
                  seeks.push(
                    `SELECT occurrence_id,sequence FROM calendar_pending_jobs WHERE lane=? AND workspace=? AND ${eligibility} AND ${shared ? "principal=''" : "principal<>'' AND principal=?"} AND sequence>?`,
                  );
                  bindings.push(laneKey, workspace, ...(internal ? [pin] : []), ...(shared ? [] : [principal]), after);
                }
              }
              // workerd allows five compound SELECT terms. Merge at most four per workspace,
              // keeping its first page before taking the global first page in sequence order.
              streams.push(`SELECT * FROM (${seeks.join(' UNION ALL ')} ORDER BY sequence LIMIT 64)`);
            }
            const pending = await calendarVariant(tx)({
              postgres: () =>
                tx.all<JsonRow>(
                  `SELECT data FROM calendar_occurrences WHERE ${field('centralJob.phase')}='pending' AND ${millis('centralJob.sequence')}>? ORDER BY ${millis('centralJob.sequence')} LIMIT 64`,
                  after,
                ),
              sqlite: () =>
                tx.all<JsonRow>(
                  `SELECT o.data FROM (${streams.join(' UNION ALL ')} ORDER BY sequence LIMIT 64) p CROSS JOIN calendar_occurrences o ON o.id=p.occurrence_id ORDER BY p.sequence`,
                  ...bindings,
                ),
            });
            let occurrence: CalendarOccurrence | undefined;
            for (const row of pending) {
              const candidate = occurrenceFrom(row)!;
              after = candidate.centralJob!.sequence;
              if (
                (await valid(tx, candidate, timestamp)) &&
                canonicalCalendarJson(candidate.centralJob!.lane) === laneKey &&
                authorized(candidate) &&
                (await admittedProfileWorker(candidate))
              ) {
                occurrence = candidate;
                break;
              }
            }
            if (!occurrence && pending.length === 64) return undefined;
            if (occurrence) {
              const previous = await credentials(tx, occurrence.id);
              const credential: Credential = {
                generation: (previous?.generation ?? 0) + 1,
                token: crypto.randomUUID(),
                hostId: context.hostId,
                enrollmentGeneration: context.enrollmentGeneration ?? 1,
                principal: context.principal,
                until: Math.min(timestamp + RESERVATION_MS, occurrence.centralJob!.expiresAt),
              };
              await tx.run(
                'INSERT INTO calendar_queue_reservations VALUES (?, ?) ON CONFLICT(occurrence_id) DO UPDATE SET data=excluded.data',
                occurrence.id,
                JSON.stringify(credential),
              );
              occurrence.centralJob!.phase = 'reserved';
              occurrence.centralJob!.claimantHostId = context.hostId;
              occurrence.updatedAt = timestamp;
              await saveOccurrence(tx, occurrence);
              reply = {
                status: 'reserved',
                reservation: {
                  occurrenceId: occurrence.id,
                  generation: credential.generation,
                  token: credential.token,
                },
                reservedUntil: credential.until,
                occurrence,
              };
            }
          } else {
            const input = request.input;
            const occurrence = await readOccurrence(tx, input.occurrenceId);
            const credential = await credentials(tx, input.occurrenceId);
            if (
              occurrence?.centralJob &&
              (await valid(tx, occurrence, timestamp)) &&
              authorized(occurrence) &&
              (await admittedProfileWorker(occurrence)) &&
              credential &&
              credential.hostId === context.hostId &&
              (credential.enrollmentGeneration ?? 1) === (context.enrollmentGeneration ?? 1) &&
              canonicalCalendarJson(credential.principal) === canonicalCalendarJson(context.principal) &&
              credential.token === input.token &&
              credential.generation === input.generation
            ) {
              const job = occurrence.centralJob;
              if (
                request.operation === 'start' &&
                job.phase === 'reserved' &&
                credential.until > timestamp &&
                job.expiresAt > timestamp
              ) {
                job.phase = 'started';
                occurrence.state = 'running';
                reply = { status: 'started', occurrence };
              } else if (
                (request.operation === 'settle' || request.operation === 'reconcile') &&
                (job.phase === 'started' || job.phase === 'unknown')
              ) {
                if (request.input.result) {
                  Object.assign(occurrence, request.input.result);
                  job.phase = 'settled';
                  reply = { status: 'settled', occurrence };
                } else {
                  job.phase = 'unknown';
                  reply = { status: 'unknown', occurrence };
                }
              }
              if (reply.status !== 'rejected') {
                occurrence.updatedAt = timestamp;
                await saveOccurrence(tx, occurrence);
              }
            }
          }
          await tx.run(
            'INSERT INTO calendar_queue_requests(id,data,expires_at) VALUES (?,?,?)',
            key,
            JSON.stringify({ hash, reply }),
            timestamp + 30 * 86400000,
          );
          return reply;
        },
      );
      if (result) return result;
    }
  };
  const claimOwner = async () => {
    const principal = options.owner?.();
    if (principal) await store.claimGlobals(principal, true);
  };
  const deadline = async (includeEvents: boolean) => {
    const row = await variant({
      sqlite: () =>
        db.get<{ deadline: number | null }>(
          `SELECT MIN(at_ms) AS deadline FROM (SELECT MIN(deadline_ms) AS at_ms FROM calendar_actionable_deadlines ${includeEvents ? `UNION ALL SELECT MIN(${millis('nextDueAt')}) FROM calendar_events WHERE ${field('status')}='active'` : ''})`,
        ),
      postgres: () =>
        db.get<{ deadline: number | null }>(
          `SELECT MIN(at_ms) AS deadline FROM (
      SELECT CASE ${field('centralJob.phase', 'o.data')}
        WHEN 'unknown' THEN ${millis('updatedAt', 'o.data')}+?
        WHEN 'reserved' THEN LEAST(${millis('centralJob.expiresAt', 'o.data')},${millis('until', 'r.data')})
        ELSE ${millis('centralJob.expiresAt', 'o.data')} END AS at_ms
      FROM calendar_occurrences o LEFT JOIN calendar_queue_reservations r ON r.occurrence_id=o.id
      WHERE ${field('centralJob.phase', 'o.data')} IN ('unknown','pending','reserved')
      ${includeEvents ? `UNION ALL SELECT ${millis('nextDueAt')} FROM calendar_events WHERE ${field('status')}='active'` : ''}
    ) AS deadlines`,
          RESERVATION_MS,
        ),
    });
    return row?.deadline ?? undefined;
  };
  const store: CalendarStore & CalendarQueueStore = {
    get unreportedAuditFailures() {
      return unreportedAuditFailures;
    },
    receive: (context, input, timestamp) =>
      operate(context, { operation: 'receive', input }, timestamp) as Promise<CalendarWorkerReceiveReply>,
    start: (context, input, timestamp) =>
      operate(context, { operation: 'start', input }, timestamp) as Promise<CalendarWorkerDecision>,
    settle: (context, input, timestamp) =>
      operate(context, { operation: 'settle', input }, timestamp) as Promise<CalendarWorkerDecision>,
    reconcile: (context, input, timestamp) =>
      operate(context, { operation: 'reconcile', input }, timestamp) as Promise<CalendarWorkerDecision>,
    maintainQueue: (timestamp) => transaction((tx) => maintain(tx, timestamp)),
    nextQueueDeadline: () => deadline(false),
    async nextDeadline() {
      await claimOwner();
      return deadline(true);
    },
    async dueIds(timestamp) {
      await claimOwner();
      return (
        await db.all<{ id: string }>(
          `SELECT id FROM calendar_events WHERE ${field('status')}='active' AND ${millis('nextDueAt')}<=?`,
          timestamp,
        )
      ).map((row) => row.id);
    },
    async queued() {
      await claimOwner();
      const rows = await db.all<
        JsonRow & { event: string }
      >(`SELECT e.data AS event,o.data FROM calendar_occurrences o JOIN calendar_events e ON e.id=o.event_id
      WHERE ${field('state', 'o.data')}='queued' AND ${field('centralJob', 'o.data')} IS NULL ORDER BY e.rowid,o.due_at DESC,o.id DESC`);
      return rows.map((row) => ({ event: eventFrom({ data: row.event })!, occurrence: occurrenceFrom(row)! }));
    },
    async pendingEvents() {
      return variant({
        sqlite: () => events(db, 'WHERE id IN (SELECT event_id FROM calendar_pending_jobs)'),
        postgres: () =>
          events(
            db,
            `WHERE id IN (SELECT event_id FROM calendar_occurrences WHERE ${field('centralJob.phase')}='pending')`,
          ),
      });
    },
    async nextOutboxRetry() {
      const row = await db.get<{ deadline: number | null }>(
        variant({
          sqlite: () =>
            'SELECT MIN(eligible_retry_at) AS deadline FROM calendar_outbox WHERE eligible_retry_at IS NOT NULL',
          postgres: () => `SELECT LEAST(${millis('nextRetryAt', 'o.data')}) AS deadline FROM calendar_outbox o
      LEFT JOIN calendar_events e ON e.id=${field('request.record.recordId', 'o.data')} WHERE ${field('status', 'e.data')} IS DISTINCT FROM 'paused'`,
        }),
      );
      return row?.deadline ?? undefined;
    },
    get hostId() {
      return hostId();
    },
    async claimGlobals(principal, localOwner) {
      if (!localOwner) throw new Error('Only a local owner may claim calendar events.');
      if (!principal.issuer || !principal.subject) throw new Error('A principal is required.');
      await transaction(async (tx) => {
        for (const event of await events(
          tx,
          `WHERE ${field('owner.level')}='global' AND ${field('owner.principal')} IS NULL`,
        )) {
          if (event.owner.level !== 'global' || event.owner.principal) continue;
          event.owner = { level: 'global', principal: { ...principal } };
          if (event.homeHostId === 'local') event.homeHostId = hostId();
          await write(tx, event);
        }
      });
    },
    async resume(timestamp) {
      await transaction(async (tx) => {
        for (const row of await tx.all<JsonRow>(
          `SELECT data FROM calendar_occurrences WHERE ${field('state')}='running' AND ${field('centralJob')} IS NULL`,
        )) {
          const occurrence = occurrenceFrom(row)!;
          if (!occurrence.centralJob && occurrence.state === 'running') {
            await saveOccurrence(tx, {
              ...occurrence,
              state: 'interrupted',
              error: 'host-restarted',
              updatedAt: timestamp,
            });
            await updateNotice(tx, occurrence.id, INTERRUPTED, ['running'], timestamp);
          }
        }
      });
    },
    async putOutbox(row) {
      return transaction((tx) =>
        calendarVariant(tx)({
          sqlite: async () => {
            const event = await read(tx, row.request.record.recordId);
            await tx.run(
              'INSERT OR REPLACE INTO calendar_outbox(occurrence_id,data,eligible_retry_at) VALUES(?,?,?)',
              row.occurrenceId,
              JSON.stringify(row),
              event?.status === 'paused' ? null : row.nextRetryAt,
            );
          },
          postgres: () =>
            tx.run(
              'INSERT INTO calendar_outbox (occurrence_id, data) VALUES (?, ?) ON CONFLICT(occurrence_id) DO UPDATE SET data=excluded.data',
              row.occurrenceId,
              JSON.stringify(row),
            ),
        }),
      );
    },
    async hasOutbox(occurrenceId) {
      return !!(await db.get('SELECT occurrence_id FROM calendar_outbox WHERE occurrence_id = ?', occurrenceId));
    },
    async outbox(dueBy) {
      const scan = async () =>
        (
          await db.all<JsonRow>(
            `SELECT data FROM calendar_outbox WHERE CAST(? AS BIGINT) IS NULL OR ${millis('nextRetryAt')}<=?`,
            dueBy ?? null,
            dueBy ?? null,
          )
        ).map((row) => JSON.parse(row.data));
      if (dueBy === undefined) return scan();
      return variant({
        postgres: scan,
        sqlite: async () => {
          const due: CalendarOutboxRow[] = [];
          while (true) {
            const cursor = due.at(-1);
            const page = await db.all<JsonRow>(
              `SELECT data FROM calendar_outbox WHERE eligible_retry_at<=? ${cursor ? 'AND (eligible_retry_at,occurrence_id)>(?,?)' : ''} ORDER BY eligible_retry_at,occurrence_id LIMIT 200`,
              dueBy,
              ...(cursor ? [cursor.nextRetryAt, cursor.occurrenceId] : []),
            );
            for (const row of page) due.push(JSON.parse(row.data));
            if (page.length < 200) return due;
          }
        },
      });
    },
    async deleteOutbox(occurrenceId) {
      await transaction((tx) => tx.run('DELETE FROM calendar_outbox WHERE occurrence_id = ?', occurrenceId));
    },
    async create(input, requestedId, beforeCommit, profileGrant) {
      parseInput(input);
      if (requestedId !== undefined && (!requestedId || requestedId.length > 256 || requestedId.includes('/')))
        throw new Error('Invalid calendar event id.');
      const event = fresh(input, now(), undefined, requestedId);
      const grant = profileGrant === undefined ? undefined : structuredClone(profileGrant);
      if (grant !== undefined && !matchesProfileGrant(event, grant, hostId()))
        throw new Error('Invalid Calendar profile grant.');
      // Live session leases can still edit their store after the parent invocation retires.
      const fingerprint = grant ? await snapshotHash(event) : undefined;
      await transaction(async (tx) => {
        if (await read(tx, event.id)) throw new Error('Calendar event id already exists.');
        await beforeCommit?.(event);
        if (grant)
          await tx.run(
            'INSERT INTO calendar_profile_grants (event_id, revision, snapshot_digest, data) VALUES (?, ?, ?, ?)',
            event.id,
            event.revision,
            fingerprint!,
            JSON.stringify(grant),
          );
        await write(tx, event);
      });
      await emitCommitted({ action: 'create', event });
      return event;
    },
    async readProfileGrant(reservation, workspaceId, sessionId, snapshotDigest) {
      return db.transaction(async (tx) => {
        const occurrence = await readOccurrence(tx, reservation.occurrenceId);
        const job = occurrence?.centralJob;
        if (
          !occurrence ||
          !job ||
          (job.phase !== 'reserved' && job.phase !== 'started') ||
          job.snapshot.digest !== snapshotDigest
        )
          return undefined;
        const credential = await credentials(tx, occurrence.id);
        if (
          !credential ||
          credential.hostId !== hostId() ||
          credential.generation !== reservation.generation ||
          credential.token !== reservation.token ||
          (job.phase === 'reserved' && credential.until <= now())
        )
          return undefined;
        const event = await read(tx, occurrence.eventId);
        if (
          !event ||
          event.revision !== occurrence.revision ||
          event.status === 'cancelled' ||
          event.status === 'paused' ||
          event.owner.level !== 'session' ||
          event.owner.workspaceId !== workspaceId ||
          event.owner.sessionId !== sessionId
        )
          return undefined;
        const row = await tx.get<JsonRow>(
          'SELECT data FROM calendar_profile_grants WHERE event_id = ? AND revision = ? AND snapshot_digest = ?',
          event.id,
          event.revision,
          snapshotDigest,
        );
        if (!row) return undefined;
        const grant = JSON.parse(row.data) as CalendarProfileGrant;
        return matchesProfileGrant(event, grant, hostId()) &&
          (await snapshotHash(event)) === snapshotDigest &&
          (await digest(job.snapshot.event)) === snapshotDigest
          ? grant
          : undefined;
      });
    },
    get: (eventId) => read(db, eventId),
    async list() {
      // Events made before the host was claimed join the owner's calendar on the first read after.
      const principal = options.owner?.();
      if (principal) await store.claimGlobals(principal, true);
      return events(db);
    },
    async update(eventId, patch, expectedRevision, expectedOwner, profileGrant) {
      parseCalendarEventPatch(patch);
      if (patch.schedule) validateSchedule(patch.schedule);
      const committed = await transaction(async (tx) => {
        const current = await read(tx, eventId);
        if (!current) throw new Error('Calendar event not found');
        if (expectedRevision !== undefined && current.revision !== expectedRevision)
          throw new Error('Calendar event changed after it was reviewed.');
        if (
          expectedOwner !== undefined &&
          canonicalCalendarJson(current.owner) !== canonicalCalendarJson(expectedOwner)
        )
          throw new Error('Calendar event now belongs to someone else. Nothing ran.');
        const timestamp = now();
        const event = mergeCalendarEvent(current, patch);
        // A prompt edit must not make an unchanged, previously private title visible.
        if (!peerTitleSafe(event)) delete event.peerTitleSafe;
        else if (event.title !== current.title) event.peerTitleSafe = true;
        event.revision = current.revision + 1;
        event.updatedAt = timestamp;
        // Field schemas pass alone; the merged event must still hold together.
        if (
          event.assistantFollowUp &&
          (event.target.kind !== 'existingSession' ||
            event.target.hostId ||
            event.owner.level !== 'session' ||
            event.target.sessionId !== event.owner.sessionId ||
            !event.prompt ||
            event.schedule.kind !== 'once')
        )
          throw new Error('An assistant follow-up must remain a one-time prompt in its owner session.');
        if (!Check(CalendarEventSchema, event)) throw new Error('Invalid calendar event');
        validateCalendarExecution(event);
        if (patch.schedule || (patch.status === 'active' && current.status !== 'active')) {
          if (event.schedule.kind === 'once' && hasDelay(event.schedule) && event.schedule.at <= timestamp)
            throw new Error('Schedule has no future run');
          delete event.nominalDueAt;
          Object.assign(event, placeDue(event.schedule, firstDue(event.schedule, timestamp), event.id));
        }
        if (event.status === 'active') delete event.pauseReason;
        else {
          event.nextDueAt = null;
          delete event.nominalDueAt;
        }
        const grant = await tx.get<{ revision: number; snapshot_digest: string; data: string }>(
          'SELECT revision, snapshot_digest, data FROM calendar_profile_grants WHERE event_id = ?',
          eventId,
        );
        if (profileGrant !== undefined && (!grant || expectedRevision === undefined || current.status === 'cancelled'))
          throw new Error('A named Calendar edit requires the current event revision and profile grant.');
        if (grant && event.status !== 'cancelled') {
          const fingerprint = await snapshotHash(event);
          if (grant.revision !== current.revision || grant.snapshot_digest !== (await snapshotHash(current)))
            throw new Error('The current Calendar profile grant does not match the event.');
          if (grant.snapshot_digest !== fingerprint) {
            const previous = JSON.parse(grant.data) as CalendarProfileGrant;
            if (profileGrant === undefined)
              throw new Error('Changing a named Calendar execution requires a new profile grant.');
            if (
              !matchesProfileGrant(current, previous, hostId()) ||
              !matchesProfileGrant(event, profileGrant, hostId()) ||
              previous.pin.ref.id !== profileGrant.pin.ref.id ||
              previous.member.issuer !== profileGrant.member.issuer ||
              previous.member.org !== profileGrant.member.org
            )
              throw new Error('Invalid Calendar profile grant.');
            await tx.run(
              'UPDATE calendar_profile_grants SET revision = ?, snapshot_digest = ?, data = ? WHERE event_id = ?',
              event.revision,
              fingerprint!,
              JSON.stringify(profileGrant),
              eventId,
            );
          } else {
            // Scheduling controls and no-op edits must not replace the person or persona that enabled the work.
            await tx.run('UPDATE calendar_profile_grants SET revision = ? WHERE event_id = ?', event.revision, eventId);
          }
        }
        await skipQueued(tx, eventId, now(), options.cloudWakes);
        await write(tx, event);
        return { event, previous: current };
      });
      await emitCommitted({
        action:
          committed.previous.status !== 'cancelled' && committed.event.status === 'cancelled' ? 'cancel' : 'update',
        event: committed.event,
        previous: committed.previous,
      });
      return committed.event;
    },
    async saveFollowUps(prompts, sessionId, checkDestination) {
      const saved = await transaction(async (tx) => {
        const results: CalendarEvent[] = [];
        const timestamp = now();
        for (const input of prompts) {
          const { owner, createdBy, target } = input;
          if (
            owner.level !== 'session' ||
            (owner.hostId && owner.hostId !== hostId()) ||
            !createdBy?.profile ||
            createdBy.hostId !== hostId() ||
            createdBy.workspaceId !== owner.workspaceId ||
            input.centralJob ||
            !input.prompt ||
            input.workflow ||
            input.action ||
            input.assignment?.profile ||
            input.schedule.kind !== 'once' ||
            input.schedule.at <= timestamp
          )
            throw new Error('Only upcoming local one-time prompts from a known profile can be scheduled.');
          let event: CalendarEvent;
          if ('id' in input) {
            const current = await read(tx, input.id);
            if (!current || canonicalCalendarJson(current) !== canonicalCalendarJson(input))
              throw new Error('Calendar event changed after it was reviewed. Nothing ran.');
            if (
              current.homeHostId !== hostId() ||
              current.source ||
              current.status !== 'active' ||
              !current.nextDueAt ||
              current.nextDueAt <= timestamp ||
              createdBy.sessionId !== owner.sessionId ||
              target.kind !== 'newSession' ||
              target.workspaceId !== owner.workspaceId ||
              (target.hostId && target.hostId !== hostId())
            )
              throw new Error('Only local, pending new-session prompts can move.');
            if (
              (await tx.get('SELECT 1 FROM calendar_occurrences WHERE event_id = ? LIMIT 1', current.id)) ||
              (await tx.get('SELECT 1 FROM calendar_profile_grants WHERE event_id = ?', current.id))
            )
              throw new Error('Cannot transfer a Calendar event with runs or a profile grant.');
            event = mergeCalendarEvent(current, { target: { kind: 'existingSession', sessionId }, assignment: null });
            event.owner = { ...owner, sessionId };
            event.revision++;
            event.updatedAt = timestamp;
          } else {
            parseInput(input);
            if (
              owner.sessionId !== sessionId ||
              target.kind !== 'existingSession' ||
              target.sessionId !== sessionId ||
              target.hostId
            )
              throw new Error('The follow-up must run in its owning assistant session.');
            // A run-specific title also protects retries that lost the original approval receipt.
            if (
              await tx.get(
                `SELECT 1 FROM calendar_events WHERE ${field('owner.workspaceId')}=? AND ${field('title')}=? LIMIT 1`,
                owner.workspaceId,
                input.title,
              )
            )
              throw new Error('A follow-up with this title already exists. Check Calendar before retrying.');
            event = fresh(input, timestamp);
            if (await read(tx, event.id)) throw new Error('Calendar event id already exists.');
          }
          event.assistantFollowUp = true;
          if (!Check(CalendarEventSchema, event)) throw new Error('Invalid calendar event');
          validateCalendarExecution(event);
          await write(tx, event);
          results.push(event);
        }
        checkDestination();
        const end = now();
        if (results.some((event) => !event.nextDueAt || event.nextDueAt <= end || event.homeHostId !== hostId()))
          throw new Error('The host changed or a follow-up became due. Nothing ran.');
        return results;
      });
      for (const [i, event] of saved.entries()) {
        const before = prompts[i]!;
        await emitCommitted(
          'id' in before ? { action: 'update', event, previous: before } : { action: 'create', event },
        );
      }
      return saved;
    },
    async deleteCancelled(reviewed) {
      const deleted = await transaction(async (tx) => {
        const current = await read(tx, reviewed.id);
        if (!current || current.homeHostId !== hostId()) throw new Error('Calendar event not found on this host.');
        if (
          current.revision !== reviewed.revision ||
          canonicalCalendarJson(current.owner) !== canonicalCalendarJson(reviewed.owner)
        )
          throw new Error('The event or its owner changed after it was reviewed. Nothing ran.');
        if (current.source || current.centralJob)
          throw new Error('Plugin-managed and central events cannot be deleted.');
        if (current.status !== 'cancelled') throw new Error('Only cancelled Calendar events can be deleted.');
        // A delivery may still be settling after cancellation. Do not remove its bookkeeping underneath it.
        const outbox = await tx.get(
          'SELECT 1 FROM calendar_outbox JOIN calendar_occurrences ON calendar_outbox.occurrence_id = calendar_occurrences.id WHERE calendar_occurrences.event_id = ? LIMIT 1',
          current.id,
        );
        if (outbox || (await busy(tx, current.id)))
          throw new Error('Wait for the event’s runs and deliveries to settle before deleting it.');
        await tx.run(
          'DELETE FROM calendar_notices WHERE occurrence_id IN (SELECT id FROM calendar_occurrences WHERE event_id = ?)',
          current.id,
        );
        await tx.run('DELETE FROM calendar_occurrences WHERE event_id = ?', current.id);
        await project(() => tx.run('DELETE FROM calendar_event_lanes WHERE event_id=?', current.id));
        await tx.run('DELETE FROM calendar_events WHERE id = ?', current.id);
        return current;
      });
      await emitCommitted({ action: 'delete', event: deleted, previous: deleted });
    },
    async writeSourced(input, source, mode) {
      parseInput(input);
      const committed = await transaction(async (tx) => {
        const current = await sourced(tx, input.owner, source);
        if (current && mode === 'create') throw new Error(`Calendar event '${source.externalId}' already exists.`);
        const timestamp = now();
        if (!current) {
          const event = fresh(input, timestamp, source);
          await write(tx, event);
          return { event, changed: true, previous: undefined };
        }
        if (current.status === 'cancelled') return { event: current, changed: false, previous: current };
        const editable = (event: CalendarEventInput) =>
          JSON.stringify(
            ['title', 'prompt', 'workflow', 'action', 'assignment', 'centralJob', 'schedule', 'target'].map((key) =>
              canonicalCalendarJson(event[key as keyof CalendarEventInput]),
            ),
          );
        if (editable(current) === editable(input)) return { event: current, changed: false, previous: current };
        const { createdBy: _created, ...rest } = input;
        const event: CalendarEvent = {
          ...rest,
          // The creator is fixed when the event is made.
          ...(current.createdBy ? { createdBy: current.createdBy } : {}),
          source,
          ...(peerTitleSafe(input) && (input.title !== current.title || current.peerTitleSafe)
            ? { peerTitleSafe: true }
            : {}),
          id: current.id,
          homeHostId: current.homeHostId,
          revision: current.revision + 1,
          status: current.status,
          ...(current.pauseReason !== undefined ? { pauseReason: current.pauseReason } : {}),
          nextDueAt: current.nextDueAt,
          ...(current.nominalDueAt !== undefined ? { nominalDueAt: current.nominalDueAt } : {}),
          createdAt: current.createdAt,
          updatedAt: timestamp,
        };
        if (canonicalCalendarJson(current.schedule) !== canonicalCalendarJson(input.schedule)) {
          // A finished once event comes back when the plugin gives it a new time. A person's pause stays.
          if (event.status === 'done') event.status = 'active';
          if (event.schedule.kind === 'once' && hasDelay(event.schedule) && event.schedule.at <= timestamp)
            throw new Error('Schedule has no future run');
          delete event.nominalDueAt;
          Object.assign(
            event,
            placeDue(event.schedule, event.status === 'active' ? firstDue(event.schedule, timestamp) : null, event.id),
          );
          if (event.status === 'active' && event.nextDueAt === null) event.status = 'done';
        }
        await skipQueued(tx, current.id, now(), options.cloudWakes);
        await write(tx, event);
        return { event, changed: true, previous: current };
      });
      if (committed.changed) {
        await emitCommitted({
          action: committed.previous ? 'update' : 'create',
          event: committed.event,
          ...(committed.previous ? { previous: committed.previous } : {}),
        });
      }
      return { event: committed.event, changed: committed.changed };
    },
    async cancelSourced(owner, source) {
      const committed = await transaction(async (tx) => {
        const current = await sourced(tx, owner, source);
        if (!current || current.status === 'cancelled') return { event: current, changed: false, previous: current };
        const event: CalendarEvent = {
          ...current,
          status: 'cancelled',
          nextDueAt: null,
          revision: current.revision + 1,
          updatedAt: now(),
        };
        delete event.pauseReason;
        await skipQueued(tx, current.id, now(), options.cloudWakes);
        await write(tx, event);
        return { event, changed: true, previous: current };
      });
      if (committed.changed && committed.event) {
        await emitCommitted({
          action: 'cancel',
          event: committed.event,
          ...(committed.previous ? { previous: committed.previous } : {}),
        });
      }
      return committed.event;
    },
    async history(eventId, cursor, limit = 100) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid history limit');
      const after =
        cursor === undefined
          ? undefined
          : await db.get<{ due_at: number }>(
              'SELECT due_at FROM calendar_occurrences WHERE event_id=? AND id=?',
              eventId,
              cursor,
            );
      if (cursor !== undefined && !after) throw new Error('Invalid history cursor');
      const rows = await db.all<JsonRow>(
        'SELECT data FROM calendar_occurrences WHERE event_id=? ' +
          (after ? 'AND (due_at,id)<(?,?) ' : '') +
          'ORDER BY due_at DESC,id DESC LIMIT ?',
        eventId,
        ...(after ? [after.due_at, cursor!] : []),
        limit,
      );
      return rows.map((row) => occurrenceFrom(row)!);
    },
    getOccurrence: (occurrenceId) => readOccurrence(db, occurrenceId),
    async setOccurrence(occurrenceId, patch, expectedState, notice) {
      return transaction(async (tx) => {
        const current = await readOccurrence(tx, occurrenceId);
        if (!current || (expectedState !== undefined && current.state !== expectedState)) return undefined;
        if (current.centralJob) throw new Error('Central jobs require queue operations');
        if (patch.state === 'queued' || patch.state === 'running') {
          const event = await read(tx, current.eventId);
          if (!event || event.revision !== current.revision || event.status === 'cancelled') {
            await saveOccurrence(tx, {
              ...current,
              state: 'skipped',
              skippedCount: 1,
              error: EVENT_CHANGED,
              updatedAt: now(),
            });
            return undefined;
          }
        }
        const updated = { ...current, ...patch, updatedAt: now() };
        await saveOccurrence(tx, updated);
        // The notice commits with the result it reports, or neither does.
        if (notice && 'open' in notice)
          await openNotice(tx, { ...notice.open, occurrenceId, eventId: current.eventId }, updated.updatedAt);
        else if (notice) await updateNotice(tx, occurrenceId, notice, ['running'], updated.updatedAt);
        return updated;
      });
    },
    notices: (states) => listNotices(db, states),
    notice: (occurrenceId) => readNotice(db, occurrenceId),
    async setNotice(occurrenceId, update, from) {
      return transaction((tx) => updateNotice(tx, occurrenceId, update, [from], now()));
    },
    async openNotice(seed) {
      await transaction((tx) => openNotice(tx, seed, now()));
    },
    async claim(eventId, timestamp) {
      return preparedTransaction(
        () => claimSnapshot(eventId),
        async (tx, { candidate, hash }): Promise<CalendarClaim | undefined> => {
          const event = await read(tx, eventId);
          if (
            !event ||
            event.revision !== candidate?.revision ||
            event.status !== 'active' ||
            event.nextDueAt === null ||
            event.nextDueAt > timestamp
          )
            return undefined;
          const due = event.nextDueAt;
          const occurrence = await admit(tx, event, due, hash, event.nominalDueAt);
          // The next tick follows the nominal one, so a delay never moves the schedule.
          let nominal = nextDue(event.schedule, event.nominalDueAt ?? due);
          delete event.nominalDueAt;
          Object.assign(event, placeDue(event.schedule, nominal, event.id));
          // A delayed timer coalesces its intervening ticks, never bursts catch-up prompts.
          if (event.nextDueAt !== null && event.nextDueAt <= timestamp) {
            const gap = missedRange(event.schedule, nominal!, timestamp + 1, event.id);
            await insert(tx, event, event.nextDueAt, 'skipped', {
              skippedCount: gap.count,
              skipUntil: gap.last + delayMs(event.schedule, gap.last, event.id),
              ...(event.nominalDueAt === undefined ? {} : { nominalAt: event.nominalDueAt }),
              error: 'timer-delayed',
            });
            nominal = gap.next;
            delete event.nominalDueAt;
            Object.assign(event, placeDue(event.schedule, nominal, event.id));
          }
          if (event.nextDueAt === null) event.status = 'done';
          event.updatedAt = timestamp;
          await write(tx, event);
          return { event, occurrence };
        },
      );
    },
    async runNow(eventId, timestamp) {
      return preparedTransaction(
        () => claimSnapshot(eventId),
        async (tx, { candidate, hash }) => {
          const event = await read(tx, eventId);
          if (!event || event.revision !== candidate?.revision || event.status === 'cancelled')
            throw new Error('Calendar event unavailable');
          // Keep the schedule untouched and fence manual occurrences by the same unique key.
          const occurrence = await admit(tx, event, timestamp, hash);
          return { event, occurrence };
        },
      );
    },
    async recover(timestamp) {
      await transaction(async (tx) => {
        for (const row of await tx.all<JsonRow>(
          `SELECT data FROM calendar_occurrences WHERE ${field('state')} IN ('queued','running') AND ${field('centralJob')} IS NULL`,
        )) {
          const occurrence = occurrenceFrom(row)!;
          if (
            !occurrence.centralJob &&
            (occurrence.state === 'queued' || occurrence.state === 'running') &&
            !(await tx.get('SELECT occurrence_id FROM calendar_outbox WHERE occurrence_id = ?', occurrence.id))
          ) {
            await saveOccurrence(tx, {
              ...occurrence,
              state: occurrence.state === 'running' ? 'interrupted' : 'skipped',
              skippedCount: occurrence.state === 'queued' ? 1 : 0,
              error: 'host-restarted',
              updatedAt: timestamp,
            });
            if (occurrence.state === 'running')
              await updateNotice(tx, occurrence.id, INTERRUPTED, ['running'], timestamp);
          }
        }
        for (const event of await events(
          tx,
          `WHERE ${field('status')}='active' AND ${millis('nextDueAt')} < ?`,
          timestamp,
        )) {
          if (event.status !== 'active' || event.nextDueAt === null || event.nextDueAt >= timestamp) continue;
          const gap = missedRange(event.schedule, event.nominalDueAt ?? event.nextDueAt, timestamp, event.id);
          await insert(tx, event, event.nextDueAt, 'skipped', {
            skippedCount: gap.count,
            skipUntil: gap.last + delayMs(event.schedule, gap.last, event.id),
            ...(event.nominalDueAt === undefined ? {} : { nominalAt: event.nominalDueAt }),
            error: 'host-offline',
          });
          delete event.nominalDueAt;
          Object.assign(event, placeDue(event.schedule, gap.next, event.id));
          if (gap.next === null) event.status = 'done';
          event.updatedAt = timestamp;
          await write(tx, event);
        }
      });
    },
    close: async () => undefined,
  };
  return store;
}
