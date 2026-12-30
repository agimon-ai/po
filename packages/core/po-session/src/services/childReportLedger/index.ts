import {
  PO_CHILD_REPORT_TYPE,
  type PoChildReportContext,
  type PoChildReportEpisode,
  type PoChildReportOutcome,
  type PoChildReportService,
  type PoChildReportSink,
} from '@agimon-ai/po-core/hubChannel';
import { Deferred, Effect, Exit, FiberSet, Schedule, Scope, Semaphore } from 'effect';

import { ChildReportSweepError } from '../../dataTypes/sessionServiceErrors';
import { oneLine } from '../sessionText';
import type { ReportRow, ChildReportTransaction } from './type';
import type { ChildReportLedgerOptions } from './type';

const PAGE_SIZE = 32;
const PARENT_LIMIT = 4;
const TEXT_MAX = 4000;
const LINE_MAX = 300;
const ADMIT_ATTEMPTS = 3;
const OUTCOMES: readonly string[] = Object.freeze(['done', 'blocked', 'failed', 'cancelled', 'interrupted']);

function episodeKey(childSessionId: string, episode: number): string {
  return `episode:${childSessionId}:${episode}`;
}

function toEpisode(row: ReportRow | undefined): PoChildReportEpisode | undefined {
  return row?.episode == null
    ? undefined
    : { episode: Number(row.episode), state: row.state, steers: Number(row.steers) };
}

/** Bounded, one-line context fields. Unknown keys are dropped so a source cannot smuggle prompts in. */
function boundContext(context: PoChildReportContext | undefined): PoChildReportContext {
  const bounded: Record<string, string> = {};
  for (const key of [
    'source',
    'title',
    'eventId',
    'occurrenceId',
    'runKey',
    'runId',
    'failedJob',
    'errorClass',
    'error',
  ])
    if (typeof context?.[key as keyof PoChildReportContext] === 'string') {
      const value = oneLine(context[key as keyof PoChildReportContext] as string, LINE_MAX);
      if (value) bounded[key] = value;
    }
  return bounded as PoChildReportContext;
}

function readContext(row: ReportRow): PoChildReportContext {
  try {
    return row.context_json ? (JSON.parse(row.context_json) as PoChildReportContext) : {};
  } catch {
    return {};
  }
}

function describeContext(context: PoChildReportContext): string | undefined {
  const parts = [
    context.source && context.title ? `${context.source} "${context.title}"` : (context.source ?? context.title),
    context.eventId && `event ${context.eventId}`,
    context.runKey && `run ${context.runKey}${context.runId ? `/${context.runId}` : ''}`,
    context.failedJob && `failed job ${context.failedJob}`,
    context.errorClass && `error class ${context.errorClass}`,
    context.error && `error: ${context.error}`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : undefined;
}

/** Host-scope ledger: one terminal report per child episode, delivered once to a revived-if-needed parent. */
export async function createChildReportLedger(
  options: ChildReportLedgerOptions,
): Promise<PoChildReportService & { sweep(): Promise<void>; close(): Promise<void> }> {
  const { sessions, onNotice } = options;
  const { storage: database, now = Date.now } = options;
  // A prior host's revival is not ownership of a parent on this host.
  await database.resetRevivals();

  type ParentAttachment = { workspaceId: string; sink: PoChildReportSink };
  const sinks = new Map<string, ParentAttachment>();
  const delivering = new Map<string, { dirty: boolean; done: Promise<void> }>();
  const lifetime = Scope.makeUnsafe();
  const releaseScope = Scope.makeUnsafe();
  const releases = Effect.runSync(FiberSet.make<void>().pipe(Scope.provide(releaseScope)));
  const sweepLane = Semaphore.makeUnsafe(1);
  // ponytail: an open episode whose child is gone on two consecutive sweeps is filed as a fallback.
  // A restored child reattaches within one sweep; raise the count if restores ever take longer.
  // Stamp candidate rows instead of retaining every missing child ID in memory.
  // A fresh token on restart also gives restored sessions their full grace sweep.
  let previousSweep: string | undefined;
  let closed = false;

  const findSession = (sessionId: string) =>
    sessions.scopes?.().find((entry) => entry.sessionId === sessionId) ??
    sessions.dormant?.().find((entry) => entry.sessionId === sessionId);

  const latestEpisode = (id: string, sql: ChildReportTransaction = database) => sql.latest(id);

  const markReported = async (
    row: ReportRow,
    outcome: PoChildReportOutcome,
    text: string,
    extra?: PoChildReportContext,
    sql: ChildReportTransaction = database,
  ) => {
    const context = { ...boundContext(readContext(row)), ...boundContext(extra) };
    // A fallback keeps the outcome a host already merged: a finished run the child never reported is still done.
    await sql.report(
      extra?.errorClass && row.outcome ? row.outcome : outcome,
      text.trim().slice(0, TEXT_MAX),
      JSON.stringify(context),
      now(),
      now(),
      row.report_key,
    );
  };

  const setState = (keys: readonly string[], state: ReportRow['state']) => database.setState(keys, state, now());

  /** Close only a child whose work is finished: closing is final for the parent, so a blocked page asks to resolve first. */
  const closingLine = (rows: readonly ReportRow[]): string => {
    if (rows.length === 0 || rows.some((row) => !row.child_session_id))
      return 'Resolve any blocker it reports, or continue the work. To give the child more work, message it with network.send.';
    if (rows.every((row) => row.outcome === 'done'))
      return 'If no more work is needed, close the child with sessions.close({ sessionId }). Closing is final for you: you cannot message or wake it again. To give it more work, message it with network.send.';
    return 'Resolve any blocker it reports, or continue the work by messaging the child with network.send. Close it with sessions.close only once its work is finished; closing is final for you.';
  };
  const render = (rows: readonly ReportRow[]): string =>
    rows
      .map((row) => {
        const child = row.child_session_id ? findSession(row.child_session_id) : undefined;
        const who = row.child_session_id
          ? `Child session ${child?.name ? `"${oneLine(child.name, 80)}" ` : ''}(${row.child_session_id})`
          : 'A run you started';
        const lines = [`${who} ended: ${row.outcome ?? 'interrupted'}.`];
        if (row.text) lines.push(`Report: ${row.text}`);
        if (row.summary) lines.push(row.summary);
        const context = describeContext(readContext(row));
        if (context) lines.push(`Context: ${context}`);
        return lines.join('\n');
      })
      .concat(closingLine(rows))
      .join('\n\n');

  const deliverPage = async (
    parentSessionId: string,
    admitted: (revived: boolean, owner: ParentAttachment, settled?: Promise<void>) => void,
  ) => {
    // Retry the exact outstanding receipt before adding new episodes, even across clock changes.
    const page = await database.pending(parentSessionId, PAGE_SIZE);

    if (!page.length || closed) return;
    const { workspace_id: workspaceId, delivery_id: pinned } = page[0]!;
    const rows = page.filter((row) => row.workspace_id === workspaceId && row.delivery_id === pinned);
    const more = page.length === PAGE_SIZE || page.length > rows.length;
    const keys = rows.map((row) => row.report_key);
    const parent = findSession(parentSessionId);
    if (!parent || (parent.workspaceId && parent.workspaceId !== workspaceId)) {
      if (!parent && !sessions.directoryReady?.(workspaceId)) return;
      await setState(keys, 'unavailable');
      onNotice(`A child session report could not reach its parent session ${parentSessionId}: it no longer exists.`);
      return more;
    }
    let revived = rows.some((row) => row.revived_parent === 1);
    if (!sessions.isLive(parentSessionId)) {
      if (!sessions.revive) return;
      const result = await sessions.revive(parentSessionId, { automatic: true });
      if (result === 'not_found') {
        await setState(keys, 'unavailable');
        return more;
      }
      if (result !== 'revived') return;
      revived = true;
      await database.revive(keys);
    }
    // The revived parent attaches its sink at session start, which schedules this again.
    const sink = sinks.get(parentSessionId);
    if (!sink || sink.workspaceId !== workspaceId) return;
    // Retain ordinary request IDs. A comma inside a key is ambiguous with a list of keys.
    const requestId =
      pinned ??
      (keys.some((key) => key.includes(','))
        ? 'child-report-batch:' + crypto.randomUUID()
        : 'child-report:' + [...keys].sort().join(','));
    if (pinned === null) {
      // Commit membership before crossing into the parent. Never hold SQLite across admission.
      await database.transaction(async (sql) => {
        const claimed = await sql.claim(keys, requestId);

        if (claimed !== keys.length) throw new Error('Child report membership changed before admission.');
      });
    }
    if (closed || sinks.get(parentSessionId) !== sink || !sessions.isLive(parentSessionId)) return;
    let receipt: { settled?: Promise<void> } | void;
    try {
      receipt = await sink.sink.admit(
        {
          type: PO_CHILD_REPORT_TYPE,
          text: render(rows),
          display: true,
          details: {
            notice: oneLine(
              `Child report · ${rows
                .map((row) => {
                  const child = row.child_session_id ? findSession(row.child_session_id) : undefined;
                  return `${child?.name ?? row.child_session_id ?? 'run'} ${row.outcome ?? 'interrupted'}`;
                })
                .join(', ')}`,
              LINE_MAX,
            ),
            reports: rows.map((row) => ({
              key: row.report_key,
              childSessionId: row.child_session_id ?? undefined,
              outcome: row.outcome ?? 'interrupted',
              context: readContext(row),
            })),
          },
        },
        requestId,
      );
    } catch (error) {
      await database.fail(keys);

      if (Math.max(...rows.map((row) => Number(row.admit_failures))) + 1 === ADMIT_ATTEMPTS)
        onNotice(
          `A child session report is waiting for parent session ${parentSessionId}: ${oneLine(String(error), LINE_MAX)}`,
        );
      return;
    }
    await setState(keys, 'delivered');
    admitted(revived, sink, receipt?.settled);
    return more;
  };

  const releaseAfterTurns = (parentSessionId: string, owner: ParentAttachment, settled: Promise<void>) => {
    // A paused turn may outlive the host. Interrupt only our wait, never a release already underway.
    Effect.runSync(
      FiberSet.run(
        releases,
        Effect.promise(() => settled).pipe(
          Effect.andThen(
            Effect.promise(async () => {
              if (closed || sinks.get(parentSessionId) !== owner) return;
              try {
                await sessions.release?.(parentSessionId, { onlyIfIdle: true });
              } catch (error) {
                onNotice(`Releasing revived parent session failed: ${oneLine(String(error), LINE_MAX)}`);
              }
            }).pipe(Effect.uninterruptible),
          ),
        ),
      ),
    );
  };

  const permits = Semaphore.makeUnsafe(PARENT_LIMIT);
  const schedule = (parentSessionId: string, recovery = false): Promise<void> => {
    if (closed) return Promise.resolve();
    const previous = delivering.get(parentSessionId);
    if (previous) {
      previous.dirty = true;
      return previous.done;
    }
    // At saturation SQLite is the queue. Coalesce notifications into a trailing scan,
    // rather than retaining one suspended worker for every distinct parent.
    if (!recovery && delivering.size >= PARENT_LIMIT) {
      return refill();
    }
    const worker = { dirty: true, done: Promise.resolve() };
    delivering.set(parentSessionId, worker);
    worker.done = Promise.resolve().then(async () => {
      // A revived parent can receive several pages. Release only after the drain
      // and all its turns finish, without holding a permit while turns run.
      let revivedOwner: ParentAttachment | undefined;
      let pending = 0;
      let finish: (() => void) | undefined;
      const admitted = (automatic: boolean, owner: ParentAttachment, settled?: Promise<void>) => {
        if (automatic) revivedOwner = owner;
        if (revivedOwner !== owner || !settled) return;
        pending++;
        void settled
          .catch((error) => onNotice(`Revived parent turn failed: ${oneLine(String(error), LINE_MAX)}`))
          .finally(() => {
            if (--pending === 0) finish?.();
          });
      };
      try {
        while (!closed && worker.dirty) {
          worker.dirty = false;
          try {
            const more = await Effect.runPromise(
              permits.withPermits(1)(
                Effect.promise(async () => {
                  if (!closed) return deliverPage(parentSessionId, admitted);
                  return undefined;
                }),
              ),
            );
            if (more) worker.dirty = true;
          } catch (error) {
            onNotice(`Child report delivery failed: ${oneLine(String(error), LINE_MAX)}`);
          }
        }
      } finally {
        delivering.delete(parentSessionId);
        if (revivedOwner) {
          const drained = pending ? Deferred.makeUnsafe<void>() : undefined;
          if (drained) {
            finish = () => {
              Deferred.doneUnsafe(drained, Effect.void);
            };
          }
          releaseAfterTurns(
            parentSessionId,
            revivedOwner,
            drained ? Effect.runPromise(Deferred.await(drained)) : Promise.resolve(),
          );
        }
      }
    });
    return worker.done;
  };

  const scanParents = async () => {
    let after = '';
    let first = true;
    while (!closed) {
      const parents: { parent_session_id: string }[] = await database.parents(after, first, PAGE_SIZE);

      await Effect.runPromise(
        Effect.forEach(parents, (row) => Effect.promise(() => schedule(row.parent_session_id, true)), {
          concurrency: PARENT_LIMIT,
          discard: true,
        }),
      );
      if (parents.length < PAGE_SIZE) return;
      first = false;
      after = parents[parents.length - 1]!.parent_session_id;
    }
  };

  let scanning: Promise<void> | undefined;
  let rescan = false;
  const refill = () => {
    rescan = true;
    return (scanning ??= Promise.resolve().then(async () => {
      try {
        while (!closed && rescan) {
          rescan = false;
          await scanParents();
        }
      } catch (error) {
        onNotice(`Child report delivery failed: ${oneLine(String(error), LINE_MAX)}`);
      } finally {
        scanning = undefined;
      }
    }));
  };

  const sweepOnce = async () => {
    const token = crypto.randomUUID();
    let after = 0;
    while (!closed) {
      const open: ReportRow[] = await database.open(after, PAGE_SIZE);

      const candidates: ReportRow[] = [];
      for (const row of open) {
        if (closed) return;
        after = row.entry_seq;
        const childSessionId = row.child_session_id!;
        if (sessions.isLive(childSessionId) || !sessions.directoryReady?.(row.workspace_id)) continue;
        const context: PoChildReportContext & { staleSweep?: string } = readContext(row);
        if (!previousSweep || context.staleSweep !== previousSweep) {
          candidates.push(row);
          continue;
        }
        const dormant = sessions.dormant?.().some((entry) => entry.sessionId === childSessionId);
        await database.transaction(async (sql) => {
          const current = await latestEpisode(childSessionId, sql);
          if (current?.report_key !== row.report_key || current.state !== 'open') return;
          await markReported(
            current,
            dormant ? 'interrupted' : 'cancelled',
            '',
            {
              errorClass: dormant ? 'host_restart' : 'child_closed',
            },
            sql,
          );
        });
      }
      if (candidates.length) {
        // This internal field is stripped by boundContext when the episode reports.
        await database.transaction(async (sql) => {
          for (const row of candidates) {
            // Do not overwrite a host merge that raced the sweep.
            await sql.markStale(
              JSON.stringify({ ...readContext(row), staleSweep: token }),
              row.report_key,
              row.context_json ?? '',
            );
          }
        });
      }
      if (open.length < PAGE_SIZE) break;
    }
    previousSweep = token;
    if (!closed) await refill();
  };

  const runSweep = sweepLane.withPermits(1)(
    Effect.tryPromise({ try: sweepOnce, catch: (cause) => new ChildReportSweepError({ cause }) }).pipe(
      Effect.uninterruptible,
    ),
  );
  const sweep = () => Effect.runPromise(runSweep);
  if (options.sweepMs !== 0) {
    const period = options.sweepMs ?? 15_000;
    const tick = runSweep.pipe(
      Effect.catch((error) =>
        Effect.sync(() => onNotice(`Child report sweep failed: ${oneLine(String(error.cause), LINE_MAX)}`)),
      ),
    );
    Effect.runSync(
      Effect.forkIn(Effect.sleep(period).pipe(Effect.andThen(Effect.repeat(tick, Schedule.spaced(period)))), lifetime),
    );
  }

  const openEpisode = async (childSessionId: string, sql: ChildReportTransaction) => {
    const child = sessions.scopes?.().find((entry) => entry.sessionId === childSessionId);
    if (!child?.parentSessionId || !child.workspaceId) return undefined;
    const latest = await latestEpisode(childSessionId, sql);
    if (latest?.state === 'open') return toEpisode(latest);
    const episode = Number(latest?.episode ?? 0) + 1;
    await sql.insertEpisode(
      episodeKey(childSessionId, episode),
      childSessionId,
      episode,
      child.parentSessionId,
      child.workspaceId,
      now(),
    );
    return toEpisode(await latestEpisode(childSessionId, sql));
  };

  let closing: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const use = <A>(operation: () => Promise<A>): Promise<A> => {
    if (closed) return Promise.reject(new Error('Child report ledger is closed.'));
    const result = operation();
    active.add(result);
    const finish = () => {
      active.delete(result);
    };
    void result.then(finish, finish);
    return result;
  };
  const ledger: PoChildReportService & { sweep(): Promise<void>; close(): Promise<void> } = {
    openEpisode: (childSessionId) => use(() => database.transaction((sql) => openEpisode(childSessionId, sql))),
    async currentEpisode(childSessionId) {
      return toEpisode(await use(() => latestEpisode(childSessionId)));
    },
    async recordSteer(childSessionId, episode) {
      const row = await use(() => database.steer(now(), episodeKey(childSessionId, episode)));
      return Number(row?.steers ?? 0);
    },
    async reportFromChild({ childSessionId, outcome, text, fallback, expectedEpisode, expectedHostKey }) {
      if (!OUTCOMES.includes(outcome)) throw new TypeError(`Unknown child report outcome '${String(outcome)}'.`);
      const parent = await use(() =>
        database.transaction(async (sql) => {
          let row = await latestEpisode(childSessionId, sql);
          if (expectedEpisode !== undefined && row?.episode !== expectedEpisode) return undefined;
          if (expectedHostKey !== undefined && row?.host_key !== expectedHostKey) return undefined;
          if (!row) {
            await openEpisode(childSessionId, sql);
            row = await latestEpisode(childSessionId, sql);
          }
          if (row?.state !== 'open') return undefined;
          await markReported(row, outcome, text, fallback, sql);
          return row.parent_session_id;
        }),
      );
      if (parent === undefined) return { duplicate: true };
      void schedule(parent);
      return { duplicate: false };
    },
    async reportFromHost(input) {
      if (!OUTCOMES.includes(input.outcome))
        throw new TypeError(`Unknown child report outcome '${String(input.outcome)}'.`);
      const summary = oneLine(input.summary, LINE_MAX);
      // A child can supersede both outcome and context, but not the original host request identity.
      const context = boundContext(input.context);
      const payload = JSON.stringify([input.outcome, context]);
      const result = await use(() =>
        database.transaction(async (sql) => {
          // An earlier merge owns the host key even after that episode has closed.
          const existing = await sql.findHost(input.key);

          if (existing) {
            if (
              existing.parent_session_id !== input.parentSessionId ||
              existing.workspace_id !== input.workspaceId ||
              existing.child_session_id !== (input.childSessionId ?? null)
            )
              throw new Error('Child report key belongs to another owner.');
            if (
              existing.summary !== summary ||
              (existing.host_payload !== null
                ? existing.host_payload !== payload
                : existing.state === 'open' && existing.outcome !== input.outcome)
            )
              throw new Error('Child report key conflicts with the original report.');
            return existing.host_key === input.key && existing.state === 'open' ? 'merged' : 'skipped';
          }
          let row: ReportRow | undefined;
          if (input.childSessionId) {
            // Only a host about to steer the child opens an episode: a child that never takes a turn never idles,
            // so its report would wait forever. Otherwise merge into an episode its own settle already opened.
            if (input.awaitChild) await openEpisode(input.childSessionId, sql);
            row = await latestEpisode(input.childSessionId, sql);
            if (row && (row.parent_session_id !== input.parentSessionId || row.workspace_id !== input.workspaceId))
              throw new Error('Child report owner does not match the episode.');
            if (row?.state === 'open' && row.host_key === null) {
              await sql.merge(
                input.key,
                payload,
                input.outcome,
                summary,
                JSON.stringify({ ...readContext(row), ...context }),
                now(),
                row.report_key,
              );
              return 'merged';
            }
            if (
              row?.reported_at != null &&
              input.unlessChildReportedSince !== undefined &&
              Number(row.reported_at) >= input.unlessChildReportedSince
            )
              return 'skipped';
          }
          // A second run cannot replace another diagnosis. Deliver its own report without
          // shadowing the open child episode that still awaits its matching fallback.
          const inserted = await sql.insertReport(
            input.key,
            input.childSessionId ?? null,
            input.childSessionId && row?.state !== 'open' ? Number(row?.episode ?? 0) + 1 : null,
            input.parentSessionId,
            input.workspaceId,
            input.outcome,
            summary,
            JSON.stringify(context),
            payload,
            now(),
            now(),
          );
          return inserted === 1 ? 'accepted' : 'skipped';
        }),
      );
      if (result === 'accepted') void schedule(input.parentSessionId);
      return result;
    },
    attachParentSink(session, sink) {
      if (closed) return () => undefined;
      const entry = { workspaceId: session.workspaceId, sink };
      sinks.set(session.sessionId, entry);
      void schedule(session.sessionId);
      return () => {
        if (sinks.get(session.sessionId) === entry) sinks.delete(session.sessionId);
      };
    },
    sweep,
    close() {
      return (closing ??= (async () => {
        closed = true;
        sinks.clear();
        await Effect.runPromise(Scope.close(lifetime, Exit.void));
        await sweep();
        await Promise.allSettled(active);
        await scanning;
        await Promise.allSettled([...delivering.values()].map(({ done }) => done));
        await Effect.runPromise(Scope.close(releaseScope, Exit.void));
        await database.close?.();
      })());
    },
  };
  return ledger;
}
