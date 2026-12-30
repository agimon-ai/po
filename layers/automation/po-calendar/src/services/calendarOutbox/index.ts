import type { FederationFireRequest } from '@agimon-ai/po-core';
import { Cause, Effect } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { CalendarEvent, CalendarOccurrence } from '../../types/calendar';
import type { CalendarOutboxRow } from '../calendarStore/type';
import type { CalendarOutbox, CalendarOutboxOptions } from './type';

const MAX_BACKOFF = 60 * 60 * 1000;
/** Stored in the same transaction as occurrence admission, before any remote effect. */
export async function calendarOutboxRow(
  event: CalendarEvent,
  occurrence: CalendarOccurrence,
  now: number,
): Promise<CalendarOutboxRow> {
  const target = event.target;
  const workspaceId =
    target.kind === 'newSession'
      ? target.workspaceId
      : event.owner.level !== 'global'
        ? event.owner.workspaceId
        : undefined;
  if (
    !workspaceId ||
    !target.hostId ||
    target.hostId === event.homeHostId ||
    !event.prompt ||
    event.workflow ||
    event.action ||
    event.assignment
  )
    throw new Error('Remote targets require a workspace and prompt-only execution.');
  const action = {
    record: { hostId: event.homeHostId, recordId: event.id },
    occurrenceId: occurrence.id,
    destinationHostId: target.hostId,
    workspaceId,
    ...(target.kind === 'existingSession' ? { sessionId: target.sessionId } : { cwd: target.cwd }),
    title: event.title,
    prompt: event.prompt,
  };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(action)));
  const request: FederationFireRequest = { ...action, actionDigest: Base64Url.encode(new Uint8Array(digest)) };
  return {
    occurrenceId: occurrence.id,
    workId: `${event.homeHostId}/${event.id}`,
    request,
    attempts: 0,
    nextRetryAt: now,
  };
}
export function createCalendarOutbox({
  store,
  run,
  client,
  now = Date.now,
  ownerGone,
}: CalendarOutboxOptions): CalendarOutbox {
  let draining: Promise<void> | undefined;
  const prepare = async (row: CalendarOutboxRow) => {
    if (row.nextRetryAt > now()) return;
    const occurrence = await store.getOccurrence(row.occurrenceId);
    const event = await store.get(row.request.record.recordId);
    if (
      !event ||
      !occurrence ||
      occurrence.state !== 'queued' ||
      event.status === 'cancelled' ||
      event.revision !== occurrence.revision
    ) {
      await store.deleteOutbox(row.occurrenceId);
      return;
    }
    if (event.status === 'paused') return;
    const owner = ownerGone ? await ownerGone(event).catch(() => 'unknown' as const) : 'exists';
    if (owner === 'missing') {
      // The root cancels the event and skips this occurrence; the row is only dropped once that held.
      if ((await store.get(event.id))?.status === 'cancelled') await store.deleteOutbox(row.occurrenceId);
      return;
    }
    if (owner === 'unknown') {
      const attempts = row.attempts + 1;
      await store.putOutbox({
        ...row,
        attempts,
        nextRetryAt: now() + Math.min(MAX_BACKOFF, 1000 * 2 ** Math.min(attempts - 1, 12)),
      });
      return;
    }
    return event;
  };
  const fire = (row: CalendarOutboxRow) =>
    client.fire(row.workId, row.request).catch((error: unknown) => ({
      ok: false as const,
      reason: 'unavailable' as const,
      retryable: true,
      message: String(error),
    }));
  const acknowledge = async (
    row: CalendarOutboxRow,
    event: CalendarEvent,
    outcome: Awaited<ReturnType<typeof fire>>,
  ) => {
    if (outcome.ok) {
      // Admission is not completion. External prompt effects are not exactly-once.
      await store.setOccurrence(
        row.occurrenceId,
        {
          state: 'succeeded',
          sessionId: outcome.receipt.sessionId,
          summary: `Admitted by ${row.request.destinationHostId} (not completion)`,
        },
        'queued',
      );
      await store.deleteOutbox(row.occurrenceId);
    } else if (outcome.reason === 'grant-expired') {
      await store.setOccurrence(row.occurrenceId, { state: 'blocked', error: 'grant-expired' }, 'queued');
      if (event.target.hostId && event.target.hostId !== event.homeHostId)
        await store.update(event.id, { status: 'paused', pauseReason: 'grant-expired' });
      await store.deleteOutbox(row.occurrenceId);
    } else if (outcome.retryable) {
      const attempts = row.attempts + 1;
      await store.putOutbox({
        ...row,
        attempts,
        nextRetryAt: now() + Math.min(MAX_BACKOFF, 1000 * 2 ** Math.min(attempts - 1, 12)),
      });
    } else {
      await store.setOccurrence(
        row.occurrenceId,
        { state: 'failed', error: outcome.message ?? outcome.reason },
        'queued',
      );
      await store.deleteOutbox(row.occurrenceId);
    }
  };
  const drain = async () => {
    // Standalone Cloudflare alarms have no mounted invocation.
    if (!run) {
      for (const row of await store.outbox(now())) {
        const event = await prepare(row);
        if (event) await acknowledge(row, event, await fire(row));
      }
      return;
    }
    return run(
      Effect.gen(function* () {
        const rows = yield* Effect.tryPromise({
          try: () => store.outbox(now()),
          catch: (cause) => new Cause.UnknownError(cause),
        });
        // Never start the next row after scope retirement. The current remote admission
        // and its durable acknowledgement remain one unit.
        yield* Effect.forEach(
          rows,
          (row) =>
            Effect.gen(function* () {
              const event = yield* Effect.tryPromise({
                try: () => prepare(row),
                catch: (cause) => new Cause.UnknownError(cause),
              });
              if (!event) return;
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const outcome = yield* Effect.tryPromise({
                    try: () => fire(row),
                    catch: (cause) => new Cause.UnknownError(cause),
                  });
                  yield* Effect.tryPromise({
                    try: () => acknowledge(row, event, outcome),
                    catch: (cause) => new Cause.UnknownError(cause),
                  });
                }),
              );
            }),
          {
            discard: true,
          },
        );
      }),
    );
  };
  const outbox: CalendarOutbox = {
    async dispatch(event, occurrence) {
      if (!event.target.hostId || event.target.hostId === event.homeHostId)
        throw new Error('Outbox requires a remote target.');
      if (!event.prompt || event.workflow || event.action || event.assignment)
        throw new Error('Cross-host events support prompt only.');
      if ((await store.getOccurrence(occurrence.id))?.state !== 'queued') return;
      if (!(await store.hasOutbox(occurrence.id))) {
        await store.putOutbox(await calendarOutboxRow(event, occurrence, now()));
      }
      await outbox.drain();
    },
    drain() {
      if (draining) return draining;
      draining = drain().finally(() => {
        draining = undefined;
      });
      return draining;
    },
    nextRetry: () => store.nextOutboxRetry(),
  };
  return outbox;
}
