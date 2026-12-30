import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarQueueWorker } from '../../../src/services/calendarQueueWorker';
import type { CalendarQueueWorkerOptions } from '../../../src/services/calendarQueueWorker/type';
import { createCalendarStore } from '../../../src/services/calendarStore';
import type { CalendarJobReservation, CalendarVerifiedWorkerContext } from '../../../src/types/calendarApi';
import { prefix, eventInput, fixtureStore, calendarNamespace } from './calendarTestSupport';

const lane = { securityScope: 'private', setupDigest: 'setup' };
const context: CalendarVerifiedWorkerContext = {
  hostId: 'worker',
  workspaceId: 'w',
  principal: { issuer: 'issuer', subject: 'person' },
  ...lane,
};
async function fixture() {
  const f = await fixtureStore();
  return { ...f, ...(await central(f.store, f.now, f.database)) };
}

async function central(
  store: Awaited<ReturnType<typeof createCalendarStore>>,
  now: () => number,
  database: CalendarQueueWorkerOptions['database'],
) {
  const event = await store.create(
    eventInput({
      owner: { level: 'global', principal: context.principal },
      centralJob: { origin: { hostId: 'origin', owner: { level: 'global', principal: context.principal } }, lane },
    }),
  );
  const claim = await store.claim(event.id, now());
  const call: CalendarQueueWorkerOptions['call'] = async (ctx, request) => {
    switch (request.operation) {
      case 'receive':
        return store.receive(ctx, request.input, now());
      case 'start':
        return store.start(ctx, request.input, now());
      case 'settle':
        return store.settle(ctx, request.input, now());
      case 'reconcile':
        return store.reconcile(ctx, request.input, now());
    }
  };
  const execute = vi.fn(async () => ({ state: 'succeeded' as const, summary: 'done' }));
  const options: CalendarQueueWorkerOptions = {
    database,
    call,
    execute,
    ready: async () => true,
    onError: vi.fn(),
  };
  return { claim: claim!, call, execute, options };
}

describe('durable Calendar worker', () => {
  it.each(['timeout', 'shutdown'])('bounds provider readiness on %s without starting effects', async (mode) => {
    const f = await fixture();
    const ready = vi.fn(() => new Promise<boolean>(() => undefined));
    const worker = await createCalendarQueueWorker({ ...f.options, ready });
    vi.useFakeTimers();
    try {
      await worker.receive(context, lane);
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      if (mode === 'timeout') await vi.advanceTimersByTimeAsync(10_001);
      else worker.close();
      await worker.idle();
      expect(f.execute).not.toHaveBeenCalled();
      expect(await f.store.getOccurrence(f.claim.occurrence.id)).toMatchObject({ centralJob: { phase: 'reserved' } });
    } finally {
      worker.close();
      vi.useRealTimers();
      await f.poDb.close();
    }
  });

  it('persists inbox and start permission before effects, then acknowledges the result', async () => {
    const f = await fixture();
    let received: CalendarJobReservation | undefined;
    const worker = await createCalendarQueueWorker({
      ...f.options,
      call: async (ctx, request) => {
        const reply = await f.call(ctx, request);
        if (request.operation === 'receive' && reply.status === 'reserved') received = reply.reservation;
        return reply;
      },
      execute: async (occurrence, signal, admitted, reservation) => {
        expect(received).toBeDefined();
        expect(reservation).toEqual(received);
        expect(reservation).toEqual({
          occurrenceId: occurrence.id,
          generation: received!.generation,
          token: received!.token,
        });
        const inbox = f.native.prepare(`SELECT data FROM ${prefix}_worker_inbox`).get() as { data: string };
        expect(reservation).toEqual(JSON.parse(inbox.data).delivery.reservation);
        expect(JSON.stringify(occurrence)).not.toContain(reservation.token);
        expect(admitted).toEqual(context);
        expect(signal.aborted).toBe(false);
        expect(f.native.prepare(`SELECT phase FROM ${prefix}_worker_inbox`).get()).toEqual({ phase: 'executing' });
        expect(await f.store.getOccurrence(occurrence.id)).toMatchObject({ centralJob: { phase: 'started' } });
        return f.execute();
      },
    });
    try {
      expect(await worker.receive(context, lane)).toBe(true);
      await worker.idle();
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(await f.store.getOccurrence(f.claim.occurrence.id)).toMatchObject({ state: 'succeeded', summary: 'done' });
      expect(f.native.prepare(`SELECT phase FROM ${prefix}_worker_inbox`).get()).toEqual({ phase: 'acked' });
    } finally {
      worker.close();
      await f.poDb.close();
    }
  });

  it('commits the completion notice with the inbox result before the remote settle, so a lost settle keeps it', async () => {
    const f = await fixture();
    const onNotice = vi.fn();
    const worker = await createCalendarQueueWorker({
      ...f.options,
      onNotice,
      call: async (ctx, request) => {
        if (request.operation === 'settle') throw new Error('settle response lost');
        return f.call(ctx, request);
      },
      execute: async (occurrence) => {
        await f.store.openNotice({
          occurrenceId: occurrence.id,
          eventId: occurrence.eventId,
          recipient: { sessionId: 'creator', workspaceId: 'w' },
          title: 'Check status',
        });
        return { state: 'failed' as const, error: 'secret-token-123' };
      },
    });
    try {
      await worker.receive(context, lane);
      await worker.idle();
      expect(f.native.prepare(`SELECT phase FROM ${prefix}_worker_inbox`).get()).toEqual({ phase: 'settled' });
      const notice = await f.store.notice(f.claim.occurrence.id);
      expect(notice).toMatchObject({ state: 'pending', outcome: 'failed' });
      expect(JSON.stringify(notice)).not.toContain('secret-token-123');
      expect(onNotice).toHaveBeenCalled();
    } finally {
      worker.close();
      await f.poDb.close();
    }
  });

  it('turns an attempt interrupted mid-execution into an interrupted notice on resume', async () => {
    const f = await fixture();
    const first = await createCalendarQueueWorker({
      ...f.options,
      execute: async (occurrence) => {
        await f.store.openNotice({
          occurrenceId: occurrence.id,
          eventId: occurrence.eventId,
          recipient: { sessionId: 'creator', workspaceId: 'w' },
          title: 'Check status',
        });
        return new Promise(() => undefined);
      },
    });
    await first.receive(context, lane);
    await vi.waitFor(() =>
      expect(f.native.prepare(`SELECT phase FROM ${prefix}_worker_inbox`).get()).toEqual({ phase: 'executing' }),
    );
    const second = await createCalendarQueueWorker(f.options);
    try {
      await second.resume();
      await second.idle();
      expect(await f.store.notice(f.claim.occurrence.id)).toMatchObject({ state: 'pending', outcome: 'interrupted' });
      expect(f.execute).not.toHaveBeenCalled();
    } finally {
      first.close();
      second.close();
      await f.poDb.close();
    }
  });

  it('retries a lost receive response with the same durable request id', async () => {
    const f = await fixture();
    const requests: string[] = [];
    let lost = true;
    const worker = await createCalendarQueueWorker({
      ...f.options,
      call: async (ctx, request) => {
        const reply = await f.call(ctx, request);
        if (request.operation === 'receive') {
          requests.push(request.input.requestId);
          if (lost) {
            lost = false;
            throw new Error('lost receive response');
          }
        }
        return reply;
      },
    });
    try {
      await expect(worker.receive(context, lane)).rejects.toThrow('lost receive');
      await worker.receive(context, lane);
      await worker.idle();
      expect(requests).toHaveLength(2);
      expect(requests[0]).toBe(requests[1]);
      expect(f.execute).toHaveBeenCalledTimes(1);
    } finally {
      worker.close();
      await f.poDb.close();
    }
  });

  it('recovers lost start and settlement responses without repeating effects', async () => {
    const f = await fixture();
    let lostStart = true;
    let lostSettle = true;
    const options = {
      ...f.options,
      call: async (...args: Parameters<typeof f.call>) => {
        const reply = await f.call(...args);
        if (args[1].operation === 'start' && lostStart) {
          lostStart = false;
          throw new Error('lost start');
        }
        if (args[1].operation === 'settle' && lostSettle) {
          lostSettle = false;
          throw new Error('lost settle');
        }
        return reply;
      },
    };
    const first = await createCalendarQueueWorker(options);
    await first.receive(context, lane);
    await first.idle();
    expect(options.onError).toHaveBeenNthCalledWith(1, new Error('lost start'));
    expect(f.execute).not.toHaveBeenCalled();
    first.close();
    const second = await createCalendarQueueWorker(options);
    try {
      await second.resume();
      await second.idle();
      expect(options.onError).toHaveBeenNthCalledWith(2, new Error('lost settle'));
      expect(f.execute).toHaveBeenCalledTimes(1);
      await second.resume();
      await second.idle();
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.native.prepare(`SELECT phase FROM ${prefix}_worker_inbox`).get()).toEqual({ phase: 'acked' });
    } finally {
      second.close();
      await f.poDb.close();
    }
  });

  it('reconciles interrupted executing work as unknown and accepts its late result', async () => {
    const f = await fixture();
    let finish!: (value: { state: 'succeeded' }) => void;
    const executing = new Promise<{ state: 'succeeded' }>((resolve) => {
      finish = resolve;
    });
    const execute = vi.fn(() => executing);
    const first = await createCalendarQueueWorker({ ...f.options, execute });
    await first.receive(context, lane);
    await expect.poll(() => execute.mock.calls.length).toBe(1);
    first.close();
    const second = await createCalendarQueueWorker({ ...f.options, execute });
    try {
      await second.resume();
      await second.idle();
      expect(await f.store.getOccurrence(f.claim.occurrence.id)).toMatchObject({ centralJob: { phase: 'unknown' } });
      expect(execute).toHaveBeenCalledTimes(1);
      finish({ state: 'succeeded' });
      await first.idle();
      await second.resume();
      await second.idle();
      expect(await f.store.getOccurrence(f.claim.occurrence.id)).toMatchObject({
        state: 'succeeded',
        centralJob: { phase: 'settled' },
      });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      second.close();
      await f.poDb.close();
    }
  });

  it('does not obtain start permission while the requested setup is unavailable', async () => {
    const f = await fixture();
    const worker = await createCalendarQueueWorker({ ...f.options, ready: async () => false });
    try {
      await worker.receive(context, lane);
      await worker.idle();
      expect(f.execute).not.toHaveBeenCalled();
      expect(await f.store.getOccurrence(f.claim.occurrence.id)).toMatchObject({ centralJob: { phase: 'reserved' } });
    } finally {
      worker.close();
      await f.poDb.close();
    }
  });
});

it('completes the durable queue protocol on PostgreSQL', async () => {
  const db = await createTestPoDb(await openPgliteConnection());
  try {
    const { connection } = await calendarNamespace(db);
    const now = () => 1_800_000_000_000;
    const store = await createCalendarStore({ database: connection, now });
    const f = await central(store, now, connection);
    expect(await store.nextQueueDeadline?.()).toBeGreaterThan(now());
    const worker = await createCalendarQueueWorker(f.options);
    try {
      expect(await worker.receive(context, lane)).toBe(true);
      await worker.idle();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(await store.getOccurrence(f.claim.occurrence.id)).toMatchObject({ state: 'succeeded' });
      expect(await connection.get('SELECT phase FROM calendar_worker_inbox')).toEqual({ phase: 'acked' });
    } finally {
      worker.close();
    }
  } finally {
    await db.close();
  }
}, 30000);
