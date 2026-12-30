import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../../src/constants/calendar';
import { delayMs } from '../../../src/services/calendarSchedule';
import { prefix, eventInput, fixtureStore } from './calendarTestSupport';

describe('calendar durable store', () => {
  it.each(['existingSession', 'newSession'] as const)(
    'publishes a %s profile grant atomically and reads it only for the exact live occurrence',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'po-calendar-profile-grant-'));
      const file = join(root, 'calendar.sqlite');
      const hostId = 'cloud';
      const owner = { level: 'session' as const, hostId, workspaceId: 'workspace', sessionId: 'session' };
      const lane = { targetHostId: hostId, setupDigest: 'setup', securityScope: 'private' };
      const principal = { issuer: 'https://po.test', subject: 'creator' };
      const member = { issuer: principal.issuer, subject: 'enabler', org: 'org' };
      const pin = { ref: { scope: 'org' as const, id: 'writer' }, version: 1, personaPrompt: 'Exact saved persona' };
      const draft = eventInput({
        owner,
        ...(kind === 'existingSession'
          ? { target: { kind, hostId, sessionId: owner.sessionId } }
          : {
              target: { kind, hostId, workspaceId: owner.workspaceId, cwd: '/workspace' },
              assignment: { profile: pin.ref.id },
            }),
        centralJob: { origin: { hostId, owner, principal, workspaceId: owner.workspaceId }, lane },
      });
      const context = { ...lane, hostId, principal, workspaceId: owner.workspaceId, sessionId: owner.sessionId };
      let lookup: Parameters<Awaited<ReturnType<typeof fixtureStore>>['store']['readProfileGrant']>;
      try {
        const first = await fixtureStore(file, undefined, { hostId });
        try {
          const { native, store, now } = first;
          await expect(
            store.create(draft, 'invalid', undefined, { member, pin: { ...pin, version: 0 } }),
          ).rejects.toThrow('Invalid Calendar profile grant.');
          native.exec(
            `CREATE TRIGGER deny_event BEFORE INSERT ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'no event'); END`,
          );
          await expect(store.create(draft, 'atomic', undefined, { member, pin })).rejects.toThrow('no event');
          expect(native.prepare(`SELECT event_id FROM ${prefix}_profile_grants`).all()).toEqual([]);
          native.exec('DROP TRIGGER deny_event');
          const event = await store.create(draft, 'atomic', undefined, { member, pin });
          const claim = (await store.claim(event.id, now()))!;
          expect(
            native.prepare(`SELECT external_eligible,local_pinned_session_id FROM ${prefix}_pending_jobs`).get(),
          ).toEqual({ external_eligible: 0, local_pinned_session_id: owner.sessionId });
          const snapshot = claim.occurrence.centralJob!.snapshot;
          expect(JSON.stringify({ event, snapshot })).not.toContain(pin.personaPrompt);
          for (const sessionId of ['peer', undefined]) {
            expect(
              await store.receive({ ...context, sessionId }, { requestId: `unbound-${sessionId}`, lane }, now()),
            ).toEqual({ status: 'empty' });
          }
          const reserved = await store.receive(context, { requestId: 'reserve', lane }, now());
          if (reserved.status !== 'reserved') throw new Error('Expected a reservation');
          lookup = [reserved.reservation, owner.workspaceId, owner.sessionId, snapshot.digest];
          expect(await store.readProfileGrant(...lookup)).toEqual({ member, pin });
          expect(await store.start(context, { ...reserved.reservation, requestId: 'start' }, now())).toMatchObject({
            status: 'started',
          });
        } finally {
          await first.store.close();
          await first.poDb.close();
        }
        const reopened = await fixtureStore(file, undefined, { hostId });
        try {
          const { store, native, now } = reopened;
          expect(await store.readProfileGrant(...lookup)).toEqual({ member, pin });
          const [reservation, workspaceId, sessionId, digest] = lookup;
          const receipt = await store.start(context, { ...reservation, requestId: 'start' }, now());
          expect(receipt).toMatchObject({ status: 'started', occurrence: { id: reservation.occurrenceId } });
          expect(await store.start(context, { ...reservation, requestId: 'duplicate-start' }, now())).toMatchObject({
            status: 'rejected',
          });
          expect(await store.receive(context, { requestId: 'duplicate-receive', lane }, now())).toEqual({
            status: 'empty',
          });
          expect(await store.readProfileGrant(reservation, workspaceId, 'peer', digest)).toBeUndefined();
          expect(await store.readProfileGrant(reservation, workspaceId, sessionId, 'other-snapshot')).toBeUndefined();
          expect(
            await store.readProfileGrant(
              { ...reservation, generation: reservation.generation + 1 },
              workspaceId,
              sessionId,
              digest,
            ),
          ).toBeUndefined();
          await expect(store.update('atomic', { prompt: 'Changed execution' })).rejects.toThrow('new profile grant');
          expect(await store.readProfileGrant(...lookup)).toEqual({ member, pin });
          expect(await store.update('atomic', { status: 'paused' })).toMatchObject({ status: 'paused', revision: 2 });
          expect(await store.readProfileGrant(...lookup)).toBeUndefined();
          expect(await store.update('atomic', { status: 'active' })).toMatchObject({ status: 'active', revision: 3 });
          expect(await store.readProfileGrant(...lookup)).toBeUndefined();
          const recovery = { ...reservation, requestId: 'reconcile', result: { state: 'interrupted' as const } };
          const interrupted = await store.reconcile(context, recovery, now());
          expect(interrupted).toMatchObject({
            status: 'settled',
            occurrence: { id: reservation.occurrenceId, state: 'interrupted' },
          });
          expect(await store.reconcile(context, recovery, now())).toEqual(interrupted);
          expect(await store.readProfileGrant(...lookup)).toBeUndefined();
          const { occurrence } = await store.runNow('atomic', now() + 1);
          expect(occurrence.revision).toBe(3);
          const resumed = await store.receive(context, { requestId: 'resumed', lane }, now());
          if (resumed.status !== 'reserved') throw new Error('Expected a resumed reservation');
          expect(resumed.reservation.occurrenceId).toBe(occurrence.id);
          const resumedLookup = [resumed.reservation, workspaceId, sessionId, digest] as const;
          expect(await store.readProfileGrant(...resumedLookup)).toEqual({ member, pin });
          const replacement = {
            member: { ...member, subject: 'editor' },
            pin: { ...pin, version: 2, personaPrompt: 'Reauthorized persona' },
          };
          const patch = { prompt: 'Reauthorized prompt' };
          await expect(store.update('atomic', patch, 2, owner, replacement)).rejects.toThrow(
            'changed after it was reviewed',
          );
          await expect(
            store.update('atomic', patch, 3, owner, { ...replacement, member: { ...member, org: 'other' } }),
          ).rejects.toThrow('Invalid Calendar profile grant');
          native.exec(
            `CREATE TRIGGER deny_edit BEFORE UPDATE ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'no edit'); END`,
          );
          await expect(store.update('atomic', patch, 3, owner, replacement)).rejects.toThrow('no edit');
          expect(await store.readProfileGrant(...resumedLookup)).toEqual({ member, pin });
          native.exec('DROP TRIGGER deny_edit');
          expect(await store.update('atomic', patch, 3, owner, replacement)).toMatchObject({ ...patch, revision: 4 });
          expect(await store.readProfileGrant(...resumedLookup)).toBeUndefined();
          const { occurrence: edited } = await store.runNow('atomic', now() + 2);
          const editedReservation = await store.receive(context, { requestId: 'edited', lane }, now());
          if (editedReservation.status !== 'reserved') throw new Error('Expected a reauthorized reservation');
          const editedLookup = [
            editedReservation.reservation,
            workspaceId,
            sessionId,
            edited.centralJob!.snapshot.digest,
          ] as const;
          expect(await store.readProfileGrant(...editedLookup)).toEqual(replacement);
          await store.update('atomic', { status: 'cancelled' });
          expect(await store.readProfileGrant(...editedLookup)).toBeUndefined();
        } finally {
          await reopened.store.close();
          await reopened.poDb.close();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it.each([CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE])(
    'fences old central $externalId jobs before both receive and start even though snapshots omit source',
    async (source) => {
      const { store, native, now } = await fixtureStore();
      const principal = { issuer: 'issuer', subject: 'person' };
      const lane = { securityScope: 'private', setupDigest: 'setup' };
      const context = { hostId: 'worker', principal, ...lane };
      try {
        for (const reservedBeforeUpgrade of [false, true]) {
          const event = await store.create(
            eventInput({
              owner: { level: 'global', principal },
              centralJob: { origin: { hostId: 'origin', owner: { level: 'global', principal } }, lane },
            }),
          );
          const claim = (await store.claim(event.id, now()))!;
          expect(claim.occurrence.centralJob!.snapshot.event).not.toHaveProperty('source');
          const reserved = reservedBeforeUpgrade
            ? await store.receive(context, { requestId: `reserve-${event.id}`, lane }, now())
            : undefined;
          // Model an old authority row; reservations may already be in a worker's durable inbox.
          native
            .prepare(`UPDATE ${prefix}_events SET data = ? WHERE id = ?`)
            .run(JSON.stringify({ ...event, source }), event.id);
          if (reserved?.status === 'reserved') {
            expect(
              await store.start(context, { requestId: `start-${event.id}`, ...reserved.reservation }, now()),
            ).toMatchObject({ status: 'rejected' });
          } else {
            expect(await store.receive(context, { requestId: `receive-${event.id}`, lane }, now())).toEqual({
              status: 'empty',
            });
          }
          expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({
            state: 'skipped',
            error: 'retired-wake-source',
            centralJob: { phase: 'cancelled' },
          });
        }
      } finally {
        await store.close();
      }
    },
  );
  it.each([true, false])(
    'binds direct workflow reservations to the owner, with session context %s',
    async (sessionScoped) => {
      const { store, now } = await fixtureStore();
      const principal = { issuer: 'issuer', subject: 'person' };
      const lane = { securityScope: 'private', setupDigest: 'setup', targetHostId: 'worker' };
      const owner = { level: 'session' as const, workspaceId: 'w', sessionId: 'owner', hostId: 'worker' };
      const context = {
        hostId: 'worker',
        workspaceId: 'w',
        principal,
        securityScope: lane.securityScope,
        setupDigest: lane.setupDigest,
      };
      try {
        const event = await store.create(
          eventInput({
            prompt: undefined,
            workflow: { key: 'daily' },
            owner,
            target: { kind: 'newSession', workspaceId: 'w', cwd: '/repo', hostId: 'worker' },
            centralJob: { origin: { hostId: 'worker', owner, principal, workspaceId: 'w' }, lane },
          }),
        );
        const claim = (await store.claim(event.id, now()))!;
        if (sessionScoped) {
          expect(await store.receive({ ...context, sessionId: 'peer' }, { requestId: 'peer', lane }, now())).toEqual({
            status: 'empty',
          });
          expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({ centralJob: { phase: 'pending' } });
        }
        const worker = { ...context, ...(sessionScoped ? { sessionId: 'owner' } : {}) };
        const reserved = await store.receive(worker, { requestId: 'owner', lane }, now());
        expect(reserved.status).toBe('reserved');
        if (reserved.status !== 'reserved') throw new Error('Expected owner reservation');
        if (sessionScoped)
          expect(
            await store.start(
              { ...context, sessionId: 'peer' },
              { requestId: 'peer-start', ...reserved.reservation },
              now(),
            ),
          ).toMatchObject({ status: 'rejected' });
        expect(await store.start(worker, { requestId: 'owner-start', ...reserved.reservation }, now())).toMatchObject({
          status: 'started',
        });
      } finally {
        await store.close();
      }
    },
  );
  it('keeps host-pinned lanes independent and expires or cancels unstarted jobs', async () => {
    const { store, now } = await fixtureStore();
    const principal = { issuer: 'issuer', subject: 'person' };
    const lane = { securityScope: 'private', setupDigest: 'setup' };
    const context = { hostId: 'worker', principal, ...lane };
    const input = (pin?: string) =>
      eventInput({
        owner: { level: 'global', principal },
        centralJob: {
          origin: { hostId: 'origin', owner: { level: 'global', principal } },
          lane: { ...lane, ...(pin ? { targetHostId: pin } : {}) },
          pendingExpiryMs: 60000,
        },
      });
    try {
      const first = await store.create(input('other'));
      const second = await store.create(input());
      const firstClaim = (await store.claim(first.id, now()))!;
      const secondClaim = (await store.claim(second.id, now()))!;
      await expect(
        store.receive(context, { requestId: 'wrong-host', lane: { ...lane, targetHostId: 'other' } }, now()),
      ).rejects.toThrow('lane mismatch');
      const reserved = await store.receive(context, { requestId: 'next', lane }, now());
      await store.update(first.id, { status: 'cancelled' });
      expect(await store.getOccurrence(firstClaim.occurrence.id)).toMatchObject({ centralJob: { phase: 'cancelled' } });
      if (reserved.status !== 'reserved') throw new Error('Expected reservation');
      expect(reserved.occurrence.id).toBe(secondClaim.occurrence.id);
      expect(await store.nextQueueDeadline!()).toBe(now() + 30000);
      await store.maintainQueue!(now() + 60000);
      expect(
        await store.start(context, { requestId: 'expired', ...reserved.reservation }, now() + 60000),
      ).toMatchObject({ status: 'rejected' });
      expect(await store.getOccurrence(reserved.occurrence.id)).toMatchObject({ centralJob: { phase: 'expired' } });
    } finally {
      await store.close();
    }
  });
  it('merges global and workspace seeks in queue order without admitting another workspace', async () => {
    const hostId = 'cloud';
    const { store, poDb, now } = await fixtureStore(':memory:', undefined, { hostId });
    const principal = { issuer: 'issuer', subject: 'person' };
    const owner = { level: 'global' as const, principal };
    const lane = { securityScope: 'private', setupDigest: 'setup', targetHostId: hostId };
    const context = { ...lane, principal, hostId, workspaceId: 'mine', sessionId: 'session' };
    try {
      for (const workspaceId of ['other', 'mine', undefined]) {
        const origin = { hostId, owner, ...(workspaceId ? { workspaceId } : {}) };
        const event = await store.create(eventInput({ owner, centralJob: { origin, lane } }), workspaceId ?? 'global');
        await store.claim(event.id, now());
      }
      for (const eventId of ['mine', 'global']) {
        expect(await store.receive(context, { lane, requestId: eventId }, now())).toMatchObject({
          status: 'reserved',
          occurrence: { eventId },
        });
      }
      expect(await store.receive(context, { lane, requestId: 'done' }, now())).toEqual({ status: 'empty' });
    } finally {
      await store.close();
      await poDb.close();
    }
  });

  it('keysets past 64 ineligible jobs without changing them and expires the request after 30 days', async () => {
    const { store, native, poDb, now } = await fixtureStore();
    const principal = { issuer: 'issuer', subject: 'person' };
    const owner = { level: 'global' as const, principal };
    const lane = { securityScope: 'private', setupDigest: 'setup' };
    try {
      for (let index = 0; index < 65; index++) {
        const event = await store.create(
          eventInput({
            owner,
            target: { kind: 'existingSession', sessionId: index === 64 ? 'mine' : 'other' },
            centralJob: { origin: { hostId: 'origin', owner }, lane },
          }),
          String(index),
        );
        await store.claim(event.id, now());
      }
      const context = { principal, hostId: 'worker', sessionId: 'mine', ...lane };
      expect(await store.receive(context, { lane, requestId: 'pickup' }, now())).toMatchObject({
        status: 'reserved',
        occurrence: { eventId: '64' },
      });
      expect(native.prepare(`SELECT count(*) AS n FROM ${prefix}_pending_jobs`).get()).toEqual({ n: 64 });
      expect(native.prepare(`SELECT expires_at FROM ${prefix}_queue_requests`).get()).toEqual({
        expires_at: now() + 30 * 86400000,
      });
      expect(
        await store.receive({ ...context, sessionId: undefined }, { lane, requestId: 'external' }, now()),
      ).toMatchObject({ status: 'reserved', occurrence: { eventId: '0' } });
    } finally {
      await store.close();
      await poDb.close();
    }
  });
  it('durably fences FIFO reservations, requeues only prestart and remembers request digests', async () => {
    const { store, now } = await fixtureStore();
    const principal = { issuer: 'issuer', subject: 'person' };
    const lane = { securityScope: 'private', setupDigest: 'setup' };
    const context = { hostId: 'worker', principal, ...lane };
    try {
      const input = eventInput({
        owner: { level: 'global', principal },
        centralJob: { origin: { hostId: 'origin', owner: { level: 'global', principal } }, lane },
      });
      const first = await store.create(input);
      const second = await store.create(input);
      const claims = await Promise.all([
        store.claim(first.id, now()),
        store.claim(first.id, now()),
        store.claim(second.id, now()),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(2);
      const receive = { requestId: 'receive-1', lane };
      const reserved = await store.receive(context, receive, now());
      expect(reserved.status).toBe('reserved');
      if (reserved.status !== 'reserved') throw new Error('Expected reservation');
      expect(reserved.occurrence.eventId).toBe(first.id);
      expect(JSON.stringify(reserved.occurrence)).not.toContain(reserved.reservation.token);
      expect(await store.receive(context, receive, now() + 1)).toEqual(reserved);
      await expect(
        store.receive(context, { ...receive, lane: { ...lane, targetHostId: 'worker' } }, now()),
      ).rejects.toThrow('reused');
      const again = await store.receive(context, { requestId: 'receive-2', lane }, now() + 30000);
      if (again.status !== 'reserved') throw new Error('Expected re-reservation');
      expect(again.occurrence.id).toBe(reserved.occurrence.id);
      expect(again.reservation.generation).toBe(2);
      expect(await store.start(context, { ...reserved.reservation, requestId: 'stale' }, now() + 30000)).toMatchObject({
        status: 'rejected',
      });
      expect(await store.start(context, { ...again.reservation, requestId: 'start' }, now() + 30000)).toMatchObject({
        status: 'started',
      });
      await store.resume(now() + 40000);
      await store.recover(now() + 40000);
      expect(await store.getOccurrence(again.occurrence.id)).toMatchObject({ state: 'running' });
      expect(
        await store.reconcile(context, { ...again.reservation, requestId: 'unknown' }, now() + 40000),
      ).toMatchObject({ status: 'unknown' });
      const next = await store.receive(context, { requestId: 'receive-3', lane }, now() + 40000);
      expect(next.status === 'reserved' && next.occurrence.eventId).toBe(second.id);
      // An unconfirmed attempt stops holding the event once its late-result window passes.
      expect(await store.nextQueueDeadline!()).toBeLessThanOrEqual(now() + 70000);
      await store.maintainQueue!(now() + 69999);
      expect(await store.getOccurrence(again.occurrence.id)).toMatchObject({ state: 'running' });
      await store.maintainQueue!(now() + 70000);
      expect(await store.getOccurrence(again.occurrence.id)).toMatchObject({
        state: 'interrupted',
        centralJob: { phase: 'settled' },
      });
    } finally {
      await store.close();
    }
  });
  it('rolls back a due claim if schedule advancement fails, then admits exactly one retry', async () => {
    const changed = vi.fn();
    const { store, now, native } = await fixtureStore(':memory:', changed);
    try {
      const event = await store.create(eventInput());
      changed.mockClear();
      native.exec(
        `CREATE TRIGGER reject_claim BEFORE UPDATE ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
      );
      await expect(store.claim(event.id, now())).rejects.toThrow('rejected');
      expect(await store.get(event.id)).toEqual(event);
      expect(await store.history(event.id)).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
      native.exec('DROP TRIGGER reject_claim');
      const claims = await Promise.all([store.claim(event.id, now()), store.claim(event.id, now())]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await store.history(event.id)).toHaveLength(1);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });
  it('notifies after committed event and history changes, not reads, no-op claims or rollback', async () => {
    const changed = vi.fn();
    const { store, now, native } = await fixtureStore(':memory:', changed);
    try {
      const event = await store.create(eventInput());
      expect(changed).toHaveBeenCalledTimes(1);
      for (const patch of [{ title: 'Updated' }, { status: 'paused' as const }, { status: 'active' as const }]) {
        changed.mockClear();
        await store.update(event.id, patch);
        expect(changed).toHaveBeenCalledTimes(1);
      }
      changed.mockClear();
      const claim = (await store.claim(event.id, now()))!;
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      await store.get(event.id);
      await store.list();
      await store.history(event.id);
      await store.claim(event.id, now());
      expect(changed).not.toHaveBeenCalled();
      await store.setOccurrence(claim.occurrence.id, { state: 'succeeded' });
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      await store.runNow(event.id, now());
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      await store.recover(now());
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      native.exec(
        `CREATE TRIGGER reject_update BEFORE UPDATE ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
      );
      await expect(store.update(event.id, { status: 'cancelled' })).rejects.toThrow('rejected');
      expect(changed).not.toHaveBeenCalled();
      native.exec('DROP TRIGGER reject_update');
      await store.update(event.id, { status: 'cancelled' });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      await store.close();
    }
  });
  it('atomically removes the reviewed cancelled event, its run history and notices only after its run settles', async () => {
    const changed = vi.fn();
    const { store, now, native } = await fixtureStore(':memory:', changed);
    try {
      const event = await store.create(eventInput());
      const other = await store.create(eventInput());
      await expect(store.deleteCancelled(event)).rejects.toThrow('Only cancelled');
      const { occurrence } = await store.runNow(event.id, now());
      const otherRun = await store.runNow(other.id, now());
      await store.setOccurrence(occurrence.id, { state: 'running' }, 'queued');
      const cancelled = await store.update(event.id, { status: 'cancelled' });
      await expect(store.deleteCancelled(event)).rejects.toThrow('changed after');
      await expect(store.deleteCancelled(cancelled)).rejects.toThrow('settle');
      await store.setOccurrence(occurrence.id, { state: 'succeeded' }, 'running');
      native.prepare(`INSERT INTO ${prefix}_notices (occurrence_id, data) VALUES (?, ?)`).run(occurrence.id, '{}');
      changed.mockClear();
      native.exec(
        `CREATE TRIGGER reject_delete BEFORE DELETE ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'rejected'); END`,
      );
      await expect(store.deleteCancelled(cancelled)).rejects.toThrow('rejected');
      expect(await store.history(event.id)).toHaveLength(1);
      expect(changed).not.toHaveBeenCalled();
      native.exec('DROP TRIGGER reject_delete');
      await store.deleteCancelled(cancelled);
      expect(await store.get(event.id)).toBeUndefined();
      expect(await store.history(event.id)).toEqual([]);
      expect(await store.notice(occurrence.id)).toBeUndefined();
      expect(await store.get(other.id)).toBeDefined();
      expect(await store.getOccurrence(otherRun.occurrence.id)).toBeDefined();
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });
  it('reopens a real database and recovers interrupted delivery without resending it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'po-calendar-store-'));
    const file = join(root, 'calendar.sqlite');
    try {
      const first = await fixtureStore(file);
      const event = await first.store.create(eventInput());
      const claim = (await first.store.claim(event.id, first.now()))!;
      await first.store.setOccurrence(claim.occurrence.id, { state: 'running' }, 'queued');
      await first.store.close();
      await first.poDb.close();
      const second = await fixtureStore(file);
      try {
        await second.store.recover(195000);
        expect(await second.store.get(event.id)).toMatchObject({ nextDueAt: 220000 });
        expect(await second.store.getOccurrence(claim.occurrence.id)).toMatchObject({ state: 'interrupted' });
        expect(await second.store.claim(event.id, 195000)).toBeUndefined();
      } finally {
        await second.store.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('coalesces a delayed timer without an exact-boundary catch-up burst', async () => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      await store.claim(event.id, now() + 90000);
      expect((await store.get(event.id))?.nextDueAt).toBe(now() + 120000);
      expect(await store.claim(event.id, now() + 90000)).toBeUndefined();
      expect(await store.history(event.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ state: 'skipped', skippedCount: 3, skipUntil: now() + 90000 }),
        ]),
      );
    } finally {
      await store.close();
    }
  });
  it('interval is immediately due; competing claims fire once', async () => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput());

      expect(event.nextDueAt).toBe(now());
      const claims = await Promise.all([store.claim(event.id, now()), store.claim(event.id, now())]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect((await store.get(event.id))?.nextDueAt).toBe(now() + 30000);
      expect(await store.history(event.id)).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
  it('rolls occurrence claim back if advancing the event fails', async () => {
    const { store, native, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      native.exec(
        `CREATE TRIGGER reject_advance BEFORE UPDATE ON ${prefix}_events BEGIN SELECT RAISE(ABORT, 'advance failed'); END`,
      );
      await expect(store.claim(event.id, now())).rejects.toThrow('advance failed');
      expect(await store.history(event.id)).toHaveLength(0);
      expect((await store.get(event.id))?.nextDueAt).toBe(now());
    } finally {
      await store.close();
    }
  });
  it('records same-millisecond manual runs without violating the unique key', async () => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      await store.runNow(event.id, now());
      await expect(store.runNow(event.id, now())).resolves.toMatchObject({
        occurrence: { state: 'skipped', error: 'busy' },
      });
      expect((await store.history(event.id)).map((run) => run.state)).toEqual(['skipped', 'queued']);
    } finally {
      await store.close();
    }
  });
  it('preserves an exact downtime skip range and never replays running or queued work', async () => {
    const { store, now, setNow } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      const claim = await store.claim(event.id, now());
      await store.setOccurrence(claim!.occurrence.id, { state: 'running' }, 'queued');
      setNow(now() + 95000);
      await store.recover(now());
      const history = await store.history(event.id);
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ state: 'interrupted' }),
          expect.objectContaining({ state: 'skipped', dueAt: 130000, skipUntil: 190000, skippedCount: 3 }),
        ]),
      );
      expect((await store.get(event.id))?.nextDueAt).toBe(220000);
      await store.recover(now());
      expect(await store.history(event.id)).toHaveLength(2);
      const queued = await store.runNow(event.id, now());
      await store.recover(now());
      expect((await store.getOccurrence(queued.occurrence.id))?.state).toBe('skipped');
    } finally {
      await store.close();
    }
  });
  it('marks overdue once done with one skipped row and no next due', async () => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput({ schedule: { kind: 'once', at: now() - 1, tz: 'UTC' } }));
      await store.recover(now());
      expect(await store.get(event.id)).toMatchObject({ status: 'done', nextDueAt: null });
      expect(await store.history(event.id)).toEqual([expect.objectContaining({ state: 'skipped', skippedCount: 1 })]);
    } finally {
      await store.close();
    }
  });
  it('skips a fire while an earlier one is queued or running, and invalidates queued work after edits', async () => {
    const { store, now, setNow } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      const first = (await store.claim(event.id, now()))!;
      setNow(now() + 30000);
      const second = (await store.claim(event.id, now()))!;
      expect(first.occurrence.state).toBe('queued');
      expect(second.occurrence).toMatchObject({ state: 'skipped', error: 'busy' });
      await store.setOccurrence(first.occurrence.id, { state: 'running' }, 'queued');
      setNow(now() + 1000);
      expect((await store.runNow(event.id, now())).occurrence).toMatchObject({ state: 'skipped', error: 'busy' });
      await store.setOccurrence(first.occurrence.id, { state: 'succeeded' }, 'running');
      setNow(now() + 30000);
      const third = (await store.claim(event.id, now()))!;
      expect(third.occurrence.state).toBe('queued');
      await store.update(event.id, { prompt: 'New prompt' });
      expect((await store.getOccurrence(third.occurrence.id))?.state).toBe('skipped');
      expect(await store.setOccurrence(third.occurrence.id, { state: 'running' }, 'queued')).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});

it.each([false, true])(
  'makes an identical plugin upsert a no-op including timestamps, due time and queued work (reordered owner: %s)',
  async (reorderOwner) => {
    const { store, now, setNow } = await fixtureStore();
    try {
      const source = { packageName: '@agimon-ai/po-agiflow', externalId: 'daily' };
      const input = eventInput({ owner: { level: 'workspace', workspaceId: 'workspace' } });
      const first = await store.writeSourced(input, source, 'upsert');
      const queued = (await store.claim(first.event.id, now()))!;
      const before = await store.get(first.event.id);
      setNow(now() + 1000);
      const identical = await store.writeSourced(
        {
          ...input,
          owner: reorderOwner ? { workspaceId: 'workspace', level: 'workspace' } : input.owner,
          schedule: { seconds: 30, kind: 'interval' },
          target: { sessionId: 'session', kind: 'existingSession' },
        },
        source,
        'upsert',
      );
      expect(identical).toEqual({ event: before, changed: false });
      expect(await store.history(first.event.id)).toEqual([queued.occurrence]);
    } finally {
      await store.close();
    }
  },
);

it('keeps manual pause and cancel through changed plugin syncs and a database restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'po-calendar-sync-'));
  const file = join(root, 'calendar.sqlite');
  const source = { packageName: '@agimon-ai/po-agiflow', externalId: 'daily' };
  const input = eventInput({ owner: { level: 'workspace', workspaceId: 'workspace' } });
  try {
    const first = await fixtureStore(file);
    let paused;
    let cancelled;
    try {
      const event = (await first.store.writeSourced(input, source, 'upsert')).event;
      const other = (await first.store.writeSourced(input, { ...source, externalId: 'other' }, 'upsert')).event;
      await first.store.update(event.id, { status: 'paused', pauseReason: 'manual' });
      await first.store.update(other.id, { status: 'cancelled' });
      const changed = { ...input, title: 'Synced', schedule: { kind: 'interval' as const, seconds: 60 } };
      paused = (await first.store.writeSourced(changed, source, 'upsert')).event;
      cancelled = await first.store.get(other.id);
      expect(paused).toMatchObject({ title: 'Synced', status: 'paused', pauseReason: 'manual', nextDueAt: null });
      expect(await first.store.writeSourced(changed, { ...source, externalId: 'other' }, 'upsert')).toEqual({
        event: cancelled,
        changed: false,
      });
    } finally {
      await first.store.close();
    }
    const second = await fixtureStore(file);
    try {
      await second.store.recover(195000);
      expect(await second.store.get(paused!.id)).toEqual(paused);
      expect(await second.store.get(cancelled!.id)).toEqual(cancelled);
      const synced = await second.store.writeSourced({ ...input, title: 'After restart' }, source, 'upsert');
      expect(synced.event).toMatchObject({ id: paused!.id, status: 'paused', pauseReason: 'manual', nextDueAt: null });
      expect(await second.store.writeSourced(input, { ...source, externalId: 'other' }, 'upsert')).toEqual({
        event: cancelled,
        changed: false,
      });
      expect(await second.store.history(paused!.id)).toEqual([]);
    } finally {
      await second.store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('serializes concurrent sourced upserts into one event', async () => {
  const { store } = await fixtureStore();
  try {
    const source = { packageName: '@agimon-ai/po-agiflow', externalId: 'daily' };
    const input = eventInput({ owner: { level: 'workspace', workspaceId: 'workspace' } });
    const results = await Promise.all(Array.from({ length: 3 }, () => store.writeSourced(input, source, 'upsert')));
    expect(new Set(results.map((result) => result.event.id)).size).toBe(1);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(await store.list()).toEqual([results[0]!.event]);
  } finally {
    await store.close();
  }
});

it('blocks scheduled and manual runs across revisions until the earlier running occurrence finishes', async () => {
  const { store, now, setNow } = await fixtureStore();
  try {
    const event = await store.create(eventInput());
    const first = (await store.claim(event.id, now()))!;
    await store.setOccurrence(first.occurrence.id, { state: 'running' }, 'queued');
    const updated = await store.update(event.id, { title: 'New revision' });
    expect(updated.revision).toBe(event.revision + 1);
    setNow(now() + 30000);
    const scheduled = (await store.claim(event.id, now()))!;
    const manual = await store.runNow(event.id, now() + 1);
    for (const claim of [scheduled, manual])
      expect(claim.occurrence).toMatchObject({ revision: updated.revision, state: 'skipped', error: 'busy' });
    expect(await store.getOccurrence(first.occurrence.id)).toMatchObject({
      revision: event.revision,
      state: 'running',
    });
    expect((await store.get(event.id))?.nextDueAt).toBe(now() + 30000);
    await store.setOccurrence(first.occurrence.id, { state: 'succeeded' }, 'running');
    expect((await store.runNow(event.id, now() + 2)).occurrence.state).toBe('queued');
  } finally {
    await store.close();
  }
});

it.each([
  { order: 'scheduled', offset: 1 },
  { order: 'manual', offset: 1 },
  { order: 'scheduled', offset: 0 },
  { order: 'manual', offset: 0 },
] as const)(
  'admits one concurrent scheduled/manual run with $order first and manual offset $offset',
  async ({ order, offset }) => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(eventInput());
      const operations = {
        scheduled: () => store.claim(event.id, now()),
        manual: () => store.runNow(event.id, now() + offset),
      };
      const other = order === 'scheduled' ? 'manual' : 'scheduled';
      const claims = await Promise.all([operations[order](), operations[other]()]);
      expect(claims.map((claim) => claim?.occurrence.state)).toEqual(['queued', 'skipped']);
      expect(claims[1]?.occurrence.error).toBe('busy');
      expect((await store.get(event.id))?.nextDueAt).toBe(now() + 30000);
      expect(await store.history(event.id)).toHaveLength(2);
    } finally {
      await store.close();
    }
  },
);

it('gives a claimed host its owner global events, made before or after the claim, and leaves other events alone', async () => {
  let owner: { issuer: string; subject: string } | undefined;
  let hostId: string | undefined;
  const { store } = await fixtureStore(':memory:', undefined, { hostId: () => hostId, owner: () => owner });
  try {
    await store.create(eventInput({ title: 'Before' }));
    await store.create(eventInput({ title: 'Workspace', owner: { level: 'workspace', workspaceId: 'w' } }));
    const other = { issuer: 'https://identity.test', subject: 'someone-else' };
    await store.create(eventInput({ title: 'Other', owner: { level: 'global', principal: other } }));
    expect((await store.list()).find((event) => event.title === 'Before')).toMatchObject({
      owner: { level: 'global' },
      homeHostId: 'local',
    });
    owner = { issuer: 'https://identity.test', subject: 'person' };
    hostId = 'hub';
    expect((await store.create(eventInput({ title: 'After' }))).owner).toEqual({ level: 'global', principal: owner });
    const listed = Object.fromEntries((await store.list()).map((event) => [event.title, event]));
    expect(listed.Before).toMatchObject({ owner: { level: 'global', principal: owner }, homeHostId: 'hub' });
    expect(listed.After).toMatchObject({ owner: { level: 'global', principal: owner }, homeHostId: 'hub' });
    expect(listed.Workspace!.owner).toEqual({ level: 'workspace', workspaceId: 'w' });
    expect(listed.Other!.owner).toEqual({ level: 'global', principal: other });
  } finally {
    await store.close();
  }
});

describe('calendar random delay in the store', () => {
  const delayed = (extra: Partial<Parameters<typeof eventInput>[0]> = {}) =>
    eventInput({ schedule: { kind: 'interval', seconds: 60, randomDelaySeconds: 30 }, ...extra });

  it('seeds the delay with the final requested event id', async () => {
    const { store, now } = await fixtureStore();
    try {
      const input = delayed();
      const event = await store.create(input, 'reviewed-event-1');
      expect(event.nextDueAt).toBe(now() + delayMs(input.schedule, now(), event.id));
      const updated = await store.update(event.id, { schedule: { kind: 'interval', seconds: 60 } });
      expect(updated.nominalDueAt).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it('accepts a future delayed once, rejects a past nominal one, and records the nominal tick without drift', async () => {
    const { store, now } = await fixtureStore();
    try {
      const once = (at: number) => eventInput({ schedule: { kind: 'once', at, tz: 'UTC', randomDelaySeconds: 600 } });
      await expect(store.create(once(now() - 1000))).rejects.toThrow('no future run');
      const single = await store.create(once(now() + 1000));
      expect(single).toMatchObject({ nominalDueAt: now() + 1000 });
      expect(single.nextDueAt! - (now() + 1000)).toBeLessThan(600001);
      const done = (await store.claim(single.id, single.nextDueAt!))!;
      expect(done.occurrence).toMatchObject({ dueAt: single.nextDueAt, nominalAt: now() + 1000 });
      expect(await store.get(single.id)).toMatchObject({ status: 'done', nextDueAt: null });
      const event = await store.create(delayed());
      expect(event.nominalDueAt).toBe(now());
      expect(event.nextDueAt! - event.nominalDueAt!).toBeLessThan(30001);
      const fire = event.nextDueAt!;
      const claim = (await store.claim(event.id, fire))!;
      expect(claim.occurrence).toMatchObject({ dueAt: fire, nominalAt: now() });
      const next = (await store.get(event.id))!;
      expect(next.nominalDueAt).toBe(now() + 60000);
      expect(next.nextDueAt! - next.nominalDueAt!).toBeLessThan(30001);
    } finally {
      await store.close();
    }
  });
  it('keeps the delayed time through a restart and a non-schedule edit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'po-calendar-delay-'));
    const file = join(root, 'calendar.sqlite');
    try {
      const first = await fixtureStore(file);
      const event = await first.store.create(delayed());
      await first.store.update(event.id, { title: 'Renamed' });
      expect(await first.store.get(event.id)).toMatchObject({
        nominalDueAt: event.nominalDueAt,
        nextDueAt: event.nextDueAt,
      });
      await first.store.close();
      await first.poDb.close();
      const second = await fixtureStore(file);
      try {
        await second.store.recover(first.now());
        expect(await second.store.get(event.id)).toMatchObject({
          nominalDueAt: event.nominalDueAt,
          nextDueAt: event.nextDueAt,
        });
        await second.store.recover(event.nextDueAt! + 1);
        const after = (await second.store.get(event.id))!;
        expect(after.nominalDueAt).toBe(event.nominalDueAt! + 60000);
        expect(await second.store.history(event.id)).toEqual([
          expect.objectContaining({ state: 'skipped', error: 'host-offline', skippedCount: 1 }),
        ]);
      } finally {
        await second.store.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('runs now immediately without touching the delayed schedule', async () => {
    const { store, now } = await fixtureStore();
    try {
      const event = await store.create(delayed());
      const { occurrence } = await store.runNow(event.id, now() + 5);
      expect(occurrence.dueAt).toBe(now() + 5);
      expect(occurrence.nominalAt).toBeUndefined();
      expect(await store.get(event.id)).toMatchObject({
        nominalDueAt: event.nominalDueAt,
        nextDueAt: event.nextDueAt,
      });
    } finally {
      await store.close();
    }
  });
  it('keys a central job by its delayed time, stable across the claim', async () => {
    const { store } = await fixtureStore();
    const principal = { issuer: 'issuer', subject: 'person' };
    const lane = { securityScope: 'private', setupDigest: 'setup' };
    try {
      const event = await store.create(
        delayed({
          owner: { level: 'global', principal },
          centralJob: { origin: { hostId: 'origin', owner: { level: 'global', principal } }, lane },
        }),
      );
      const claim = (await store.claim(event.id, event.nextDueAt!))!;
      expect(claim.occurrence.centralJob?.idempotencyKey).toBe(
        JSON.stringify([event.id, event.revision, event.nextDueAt]),
      );
      expect(await store.claim(event.id, event.nextDueAt!)).toBeUndefined();
    } finally {
      await store.close();
    }
  });
  it('treats a reordered schedule from a plugin sync as unchanged', async () => {
    const { store } = await fixtureStore();
    const source = { packageName: '@agimon-ai/po-agiflow', externalId: 'delayed' };
    try {
      const input = delayed();
      const first = await store.writeSourced(input, source, 'upsert');
      const reordered = { ...input, schedule: { randomDelaySeconds: 30, seconds: 60, kind: 'interval' as const } };
      const again = await store.writeSourced(reordered, source, 'upsert');
      expect(again.changed).toBe(false);
      expect(again.event.nextDueAt).toBe(first.event.nextDueAt);
    } finally {
      await store.close();
    }
  });
});

describe('delayed once schedule', () => {
  it('keeps its delayed time across edits and restart, and skips it once as host-offline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'po-calendar-once-'));
    const file = join(root, 'calendar.sqlite');
    try {
      const first = await fixtureStore(file);
      const at = first.now() + 1000;
      const event = await first.store.create(
        eventInput({ schedule: { kind: 'once', at, tz: 'UTC', randomDelaySeconds: 600 } }),
      );
      await first.store.update(event.id, { title: 'Renamed' });
      expect(await first.store.get(event.id)).toMatchObject({ nominalDueAt: at, nextDueAt: event.nextDueAt });
      await first.store.close();
      await first.poDb.close();
      const second = await fixtureStore(file);
      try {
        await second.store.recover(at + 1);
        expect(await second.store.get(event.id)).toMatchObject({ nominalDueAt: at, nextDueAt: event.nextDueAt });
        await second.store.recover(event.nextDueAt! + 1);
        expect(await second.store.get(event.id)).toMatchObject({ status: 'done', nextDueAt: null });
        expect(await second.store.history(event.id)).toEqual([
          expect.objectContaining({
            state: 'skipped',
            error: 'host-offline',
            skippedCount: 1,
            nominalAt: at,
            dueAt: event.nextDueAt,
            skipUntil: event.nextDueAt,
          }),
        ]);
      } finally {
        await second.store.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
