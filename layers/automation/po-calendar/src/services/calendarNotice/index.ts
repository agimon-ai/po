import type { PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
import { Cause, Deferred, Effect } from 'effect';

import type {
  CalendarNotice,
  CalendarNoticeOutcome,
  CalendarNoticeSeed,
  CalendarNoticeUpdate,
  CalendarOccurrencePatch,
} from '../../types/calendar';
import { calendarVariant } from '../calendarModel';
import type { CalendarStoreOptions } from '../calendarStore/type';
import type { CalendarNotices, CalendarNoticesOptions } from './type';

type Database = NonNullable<CalendarStoreOptions['database']>;
export type CalendarNoticeDb = Pick<Parameters<Parameters<Database['transaction']>[0]>[0], 'get' | 'run' | 'all'>;
interface JsonRow {
  data: string;
}
const MAX_TITLE = 120;
const REPORT_OUTCOMES: Record<CalendarNoticeOutcome, PoChildReportOutcome> = {
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
  unknown: 'interrupted',
};
const noticeFrom = (row: JsonRow | undefined) => (row ? (JSON.parse(row.data) as CalendarNotice) : undefined);
const WORDS: Record<CalendarNoticeOutcome, string> = {
  succeeded: 'finished successfully',
  failed: 'failed',
  cancelled: 'was cancelled',
  interrupted: 'was interrupted',
  unknown: 'ended, but its final state could not be confirmed',
};

/** Writes inside the caller's transaction so a notice commits with the result it reports. First write wins. */
export async function openNotice(
  tx: CalendarNoticeDb,
  seed: CalendarNoticeSeed & { occurrenceId: string; eventId: string },
  timestamp: number,
): Promise<void> {
  const notice: CalendarNotice = {
    occurrenceId: seed.occurrenceId,
    eventId: seed.eventId,
    title: seed.title.slice(0, MAX_TITLE),
    recipient: {
      sessionId: seed.recipient.sessionId,
      workspaceId: seed.recipient.workspaceId,
    },
    ...(seed.childSessionId ? { childSessionId: seed.childSessionId } : {}),
    state: 'running',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await tx.run(
    'INSERT INTO calendar_notices (occurrence_id, data) VALUES (?, ?) ON CONFLICT(occurrence_id) DO NOTHING',
    notice.occurrenceId,
    JSON.stringify(notice),
  );
}
export const readNotice = async (tx: CalendarNoticeDb, occurrenceId: string) =>
  noticeFrom(await tx.get<JsonRow>('SELECT data FROM calendar_notices WHERE occurrence_id = ?', occurrenceId));
/** Moves a notice only out of the listed states, so a late or repeated writer never reopens a finished one. */
export async function updateNotice(
  tx: CalendarNoticeDb,
  occurrenceId: string,
  update: CalendarNoticeUpdate,
  from: readonly CalendarNotice['state'][],
  timestamp: number,
): Promise<CalendarNotice | undefined> {
  const current = await readNotice(tx, occurrenceId);
  if (!current || !from.includes(current.state)) return undefined;
  const next: CalendarNotice = { ...current, ...update, updatedAt: timestamp };
  await tx.run('UPDATE calendar_notices SET data = ? WHERE occurrence_id = ?', JSON.stringify(next), occurrenceId);
  return next;
}
export async function listNotices(tx: Database, states: readonly CalendarNotice['state'][]) {
  return (
    await tx.all<JsonRow>(
      calendarVariant(tx)({
        postgres: () =>
          "SELECT data FROM calendar_notices WHERE data::jsonb ->> 'state' IN (SELECT jsonb_array_elements_text(?::jsonb))",
        sqlite: () =>
          "SELECT data FROM calendar_notices WHERE json_extract(data,'$.state') IN (SELECT value FROM json_each(?))",
      }),
      JSON.stringify(states),
    )
  )
    .map((row) => noticeFrom(row)!)
    .filter((notice) => states.includes(notice.state))
    .sort((a, b) => a.createdAt - b.createdAt);
}
/** A workflow launch only waits; every other terminal result is the notice's outcome. */
export function noticeUpdateFor(
  result: Pick<CalendarOccurrencePatch, 'state' | 'workflowRun'>,
  cancelled = false,
): CalendarNoticeUpdate {
  if (result.state === 'succeeded' && result.workflowRun)
    return {
      state: 'awaiting-workflow',
      workflowRun: {
        runId: result.workflowRun.runId,
        ownerSessionId: result.workflowRun.ownerSessionId,
        runKey: result.workflowRun.runKey,
        registryWorkspace: result.workflowRun.registryWorkspace,
      },
    };
  return {
    state: 'pending',
    outcome: cancelled
      ? 'cancelled'
      : result.state === 'succeeded'
        ? 'succeeded'
        : result.state === 'interrupted'
          ? 'interrupted'
          : 'failed',
  };
}
const noticeText = (notice: CalendarNotice) =>
  `Calendar event "${notice.title}" ${WORDS[notice.outcome ?? 'unknown']}.`;
const messageKey = (occurrenceId: string) => `calendar:${occurrenceId}:outcome`;

/** How often a waiting workflow is re-read. Nothing is scheduled while no receipt waits. */
const WORKFLOW_POLL_MS = 15_000;

export function createCalendarNotices({
  run: invoke,
  outcomes,
  store,
  sessions,
  childReports,
  onError,
  pollMs = WORKFLOW_POLL_MS,
  arm,
  now = Date.now,
}: CalendarNoticesOptions): CalendarNotices {
  const sinks = new Map<string, { workspaceId: string; sink: Parameters<CalendarNotices['attach']>[1] }>();
  let provider = outcomes;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attaching = new Set<string>();
  const passive = new Set<string>();
  const retrying = new Map<string, string>();
  let running: Deferred.Deferred<void, Cause.UnknownError> | undefined;
  let again = false;
  let disposed = false;

  /** A receipt's final outcome comes only from the exact run's evidence. Anything unproven keeps waiting. */
  const reconcile = Effect.fnUntraced(function* (notice: CalendarNotice) {
    const run = notice.workflowRun;
    // A receipt from before the run key was recorded cannot be proven, so it stays pending.
    if (!run?.runKey || !run.registryWorkspace) return;
    const reader = provider?.();
    if (!reader) return;

    const { runKey, registryWorkspace } = run;
    const evidence = yield* Effect.tryPromise({
      try: () =>
        reader.read({
          runId: run.runId,
          ownerSessionId: run.ownerSessionId,
          runKey,
          registryWorkspace,
        }),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    if (!('outcome' in evidence) || disposed) return;
    yield* Effect.tryPromise({
      try: () =>
        store.setNotice(notice.occurrenceId, { state: 'pending', outcome: evidence.outcome }, 'awaiting-workflow'),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    again = true;
  });

  const deliver = Effect.fnUntraced(function* (pending: CalendarNotice) {
    const id = pending.occurrenceId;

    const { sessionId, workspaceId } = pending.recipient;
    const live = sessions.scopes?.().find((entry) => entry.sessionId === sessionId);
    const known = live ?? sessions.dormant?.().find((entry) => entry.sessionId === sessionId);
    // Never recreate the recipient or redirect a notice to another workspace.
    if (!known || known.workspaceId !== workspaceId) {
      yield* Effect.tryPromise({
        try: () => store.setNotice(id, { state: 'unavailable' }, 'pending'),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      passive.delete(id);
      retrying.delete(id);
      return;
    }
    const reports = childReports?.();
    if (reports) {
      const notice = yield* Effect.tryPromise({
        try: () => store.notice(id),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      if (!notice || notice.state !== 'pending' || disposed) return;
      // One report per run: the host revives a dormant parent and merges with the child's own report.
      yield* Effect.tryPromise({
        try: () =>
          reports.reportFromHost({
            key: messageKey(id),
            ...(notice.childSessionId ? { childSessionId: notice.childSessionId } : {}),
            parentSessionId: sessionId,
            workspaceId,
            outcome: REPORT_OUTCOMES[notice.outcome ?? 'unknown'],
            summary: noticeText(notice),
            // A child that already reported during this run has said it; skip the duplicate.
            unlessChildReportedSince: notice.createdAt,
            context: {
              source: 'calendar',
              title: notice.title,
              eventId: notice.eventId,
              occurrenceId: id,
            },
          }),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* Effect.tryPromise({
        try: () => store.setNotice(id, { state: 'delivered' }, 'pending'),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      passive.delete(id);
      retrying.delete(id);
      return;
    }
    const target = sinks.get(sessionId);
    // The new mount may precede live hub registration. A dormant record plus the recipient's own door
    // allows a passive append, not a follow-up that could start a turn during startup.
    if (!target || target.workspaceId !== workspaceId) return;
    const notice = yield* Effect.tryPromise({
      try: () => store.notice(id),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    if (!notice || notice.state !== 'pending' || disposed || sinks.get(sessionId) !== target) return;
    if (attaching.has(sessionId) || !live) passive.add(id);
    yield* Effect.tryPromise({
      try: () =>
        target.sink.admit(
          {
            type: 'calendar-outcome',
            text: noticeText(notice),
            details: {
              occurrenceId: id,
              eventId: notice.eventId,
              outcome: notice.outcome,
              notice: noticeText(notice),
            },
          },
          passive.has(id) ? 'append' : 'followUp',
          messageKey(id),
        ),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    yield* Effect.tryPromise({
      try: () => store.setNotice(id, { state: 'delivered' }, 'pending'),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    passive.delete(id);
    retrying.delete(id);
  });

  const pass = Effect.gen(function* () {
    const waiting = new Map([...attaching].map((sessionId) => [sessionId, sinks.get(sessionId)]));
    let waitingForWorkflow = false;
    for (const notice of yield* Effect.tryPromise({
      try: () => store.notices(['awaiting-workflow', 'pending']),
      catch: (cause) => new Cause.UnknownError(cause),
    })) {
      if (disposed) return;
      if (notice.state === 'awaiting-workflow') {
        waitingForWorkflow = true;
        yield* reconcile(notice).pipe(Effect.catch((error) => Effect.sync(() => onError(error.cause))));
      } else
        yield* deliver(notice).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              retrying.set(notice.occurrenceId, notice.recipient.sessionId);
              onError(error.cause);
            }),
          ),
        );
    }
    if (arm && !disposed) arm(waitingForWorkflow ? now() + pollMs : undefined);
    else if (waitingForWorkflow && !timer && !disposed) {
      timer = setTimeout(() => {
        timer = undefined;
        void process().catch(onError);
      }, pollMs);
      timer.unref?.();
    }
    for (const [sessionId, sink] of waiting) if (sinks.get(sessionId) === sink) attaching.delete(sessionId);
  });
  // Startup and mounted calls share the same pass. A wake during a delivery must
  // see the committed result before it decides whether another delivery is owed.
  const processEffect = Effect.suspend(() => {
    if (disposed) return Effect.void;
    if (running) {
      again = true;
      return Deferred.await(running);
    }
    const done = Deferred.makeUnsafe<void, Cause.UnknownError>();
    running = done;
    return Effect.gen(function* () {
      do {
        again = false;
        yield* pass;
      } while (again && !disposed);
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          running = undefined;
          Deferred.doneUnsafe(done, exit);
        }),
      ),
    );
  });
  const process = () => invoke(processEffect);

  return {
    processEffect,
    attach(session, sink) {
      const entry = { workspaceId: session.workspaceId, sink };
      sinks.set(session.sessionId, entry);
      attaching.add(session.sessionId);
      void process().catch(onError);
      return () => {
        if (sinks.get(session.sessionId) === entry) {
          sinks.delete(session.sessionId);
          attaching.delete(session.sessionId);
        }
      };
    },
    watchWorkflows(read) {
      provider = read;
      void process().catch(onError);
      return () => {
        if (provider === read) provider = undefined;
      };
    },
    process,
    retry: () =>
      retrying.size && (childReports?.() || [...retrying.values()].some((sessionId) => sinks.has(sessionId)))
        ? process()
        : Promise.resolve(),
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      sinks.clear();
      provider = undefined;
    },
  };
}
