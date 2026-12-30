import type { FederationEnvelope, PoFederationClient } from '@agimon-ai/po-core';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarOutbox } from '../../../src/services/calendarOutbox';
import { createCalendarScope } from '../../../src/services/calendarScope';
import { prefix, eventInput, fixtureStore } from './calendarTestSupport';

const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
const target = { kind: 'existingSession' as const, sessionId: 'remote-session', hostId: 'destination' };
function grant(now: number): FederationEnvelope<'po/grant/v1'> {
  return {
    tag: 'po/grant/v1',
    signature: 'signed',
    payload: {
      issuer: 'https://identity.example',
      subject: 'person',
      grantId: 'grant',
      deviceKeyId: 'device',
      networkId: 'network',
      workspaceId: 'workspace',
      callingHostId: 'home',
      targetHostId: 'destination',
      operations: ['fire'],
      constraints: { package: '@agimon-ai/po-calendar', eventId: 'event' },
      notBefore: now,
      issuedAt: now,
      expiresAt: now + 1000000,
      redelegable: false,
    },
  };
}
function client(): PoFederationClient {
  return {
    hostId: () => 'home',
    saveGrant: vi.fn(async () => undefined),
    fire: vi.fn(async () => ({
      ok: true as const,
      receipt: { receiptId: 'receipt', firstAdmission: true, admittedAt: 100000, sessionId: 'remote-session' },
    })),
  };
}
async function setup(networked = true) {
  const f = await fixtureStore(':memory:', undefined, { hostId: 'home' });
  const network = client();
  const scope = createCalendarScope({
    owner,
    store: f.store,
    now: f.now,
    client: networked ? network : undefined,
    directory: { workspaces: () => [], sessions: () => [], dormant: () => [], canonicalPath: async (value) => value },
    scheduler: { changed: vi.fn(), runNow: vi.fn() },
  });
  const draft = {
    title: 'Remote',
    prompt: 'Check',
    target,
    schedule: { kind: 'interval' as const, seconds: 30 },
    grant: grant(f.now()),
  };
  return { ...f, network, scope, draft };
}
describe('calendar cross-host admission outbox', () => {
  it('refuses a non-networked host with 409', async () => {
    const f = await setup(false);
    try {
      await expect(f.scope.create(f.draft)).rejects.toMatchObject({
        status: 409,
        message: 'Cross-host events need a networked host.',
      });
    } finally {
      await f.store.close();
    }
  });
  it('refuses missing consent with 400 and writes nothing', async () => {
    const f = await setup();
    try {
      await expect(f.scope.create({ ...f.draft, grant: undefined })).rejects.toMatchObject({ status: 400 });
      expect(await f.store.list()).toEqual([]);
    } finally {
      await f.store.close();
    }
  });
  it.each([
    'id',
    'empty-id',
    'long-id',
    'package',
    'target',
    'home',
    'workspace',
    'operation',
    'expiry',
    'duration',
    'signature',
  ] as const)('refuses mismatched grant %s with 400', async (kind) => {
    const f = await setup();
    try {
      const consent = grant(f.now());
      if (kind === 'id') consent.payload.constraints.eventId = 'bad/id';
      if (kind === 'empty-id') consent.payload.constraints.eventId = '';
      if (kind === 'long-id') consent.payload.constraints.eventId = 'a'.repeat(257);
      if (kind === 'package') consent.payload.constraints.package = 'other';
      if (kind === 'target') consent.payload.targetHostId = 'other';
      if (kind === 'home') consent.payload.callingHostId = 'other';
      if (kind === 'workspace') consent.payload.workspaceId = 'other';
      if (kind === 'operation') consent.payload.operations = ['list'];
      if (kind === 'expiry') consent.payload.expiresAt = f.now() - 1;
      if (kind === 'duration') consent.payload.expiresAt = f.now() + 31 * 86400000;
      if (kind === 'signature') consent.signature = '';
      await expect(f.scope.create({ ...f.draft, grant: consent })).rejects.toMatchObject({ status: 400 });
      expect(await f.store.list()).toEqual([]);
    } finally {
      await f.store.close();
    }
  });
  it('saves consent before committing, keeps the supplied id, and refuses collision without overwrite', async () => {
    const f = await setup();
    try {
      const save = vi.mocked(f.network.saveGrant);
      save.mockImplementationOnce(async () => {
        expect(f.native.prepare(`SELECT COUNT(*) AS n FROM ${prefix}_events`).get()).toMatchObject({ n: 0 });
      });
      expect(await f.scope.create(f.draft)).toMatchObject({ id: 'event', homeHostId: 'home' });
      expect(save).toHaveBeenCalledWith('home/event', f.draft.grant);
      await expect(f.scope.create(f.draft)).rejects.toMatchObject({ status: 409 });
      expect(await f.store.list()).toHaveLength(1);
    } finally {
      await f.store.close();
    }
  });
  it('creates no event when grant storage fails', async () => {
    const f = await setup();
    try {
      vi.mocked(f.network.saveGrant).mockRejectedValueOnce(new Error('grant storage failed'));
      await expect(f.scope.create(f.draft)).rejects.toMatchObject({ status: 400 });
      expect(await f.store.list()).toEqual([]);
    } finally {
      await f.store.close();
    }
  });
  it('refuses remote workflows and assignments', async () => {
    const f = await setup();
    try {
      await expect(
        f.scope.create({
          ...f.draft,
          prompt: undefined,
          workflow: { key: 'check' },
          target: { kind: 'newSession', hostId: 'destination', workspaceId: 'workspace', cwd: '/repo' },
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        f.scope.create({
          ...f.draft,
          assignment: { profile: 'agent' },
          target: { kind: 'newSession', hostId: 'destination', workspaceId: 'workspace', cwd: '/repo' },
        }),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      await f.store.close();
    }
  });
  it('removes paused retries from the deadline and keysets tied retry times', async () => {
    const f = await setup();
    try {
      const event = await f.scope.create(f.draft);
      await f.store.claim(event.id, f.now());
      const [first] = await f.store.outbox();
      for (let i = 0; i < 201; i++) await f.store.putOutbox({ ...first!, occurrenceId: String(i) });
      expect(new Set((await f.store.outbox(f.now())).map((row) => row.occurrenceId)).size).toBe(202);
      await f.store.update(event.id, { status: 'paused' });
      expect(await f.store.nextOutboxRetry()).toBeUndefined();
      expect(await f.store.outbox(f.now())).toEqual([]);
      expect(await f.store.outbox()).toHaveLength(202);
      await f.store.update(event.id, { status: 'cancelled' });
      expect(await f.store.nextOutboxRetry()).toBe(f.now());
    } finally {
      await f.store.close();
      await f.poDb.close();
    }
  });
  it('retries durably with backoff, then records admission once even for a duplicate receipt', async () => {
    const f = await setup();
    try {
      const event = await f.scope.create(f.draft);
      const { occurrence } = (await f.store.claim(event.id, f.now()))!;
      const fire = vi.mocked(f.network.fire);
      fire.mockResolvedValueOnce({ ok: false, reason: 'unavailable', retryable: true });
      fire.mockResolvedValueOnce({
        ok: true as const,
        receipt: { receiptId: 'receipt', firstAdmission: false, admittedAt: f.now(), sessionId: 'remote-session' },
      });
      let outbox = createCalendarOutbox({
        run: (program) => Effect.runPromise(program),
        store: f.store,
        client: f.network,
        now: f.now,
      });
      await outbox.dispatch(event, occurrence);
      expect(await outbox.nextRetry()).toBe(f.now() + 1000);
      // Reconstruct the service to prove retry is stored, not held in memory.
      outbox = createCalendarOutbox({
        run: (program) => Effect.runPromise(program),
        store: f.store,
        client: f.network,
        now: f.now,
      });
      await outbox.drain();
      expect(fire).toHaveBeenCalledTimes(1);
      f.setNow(f.now() + 1000);
      await outbox.drain();
      expect(await f.store.getOccurrence(occurrence.id)).toMatchObject({
        state: 'succeeded',
        summary: 'Admitted by destination (not completion)',
      });
      expect(await f.store.outbox()).toEqual([]);
      await outbox.dispatch(event, occurrence);
      await outbox.drain();
      expect(fire).toHaveBeenCalledTimes(2);
    } finally {
      await f.store.close();
    }
  });
  it('finishes the active admission on retirement and leaves later jobs durable', async () => {
    const f = await setup();
    try {
      for (const id of ['first', 'second']) {
        const event = await f.store.create(eventInput({ owner, target }), id);
        await f.store.claim(event.id, f.now());
      }
      const retirement = new AbortController();
      const fire = vi.mocked(f.network.fire);
      fire.mockImplementationOnce(async () => {
        retirement.abort();
        return {
          ok: true,
          receipt: { receiptId: 'receipt', firstAdmission: true, admittedAt: f.now(), sessionId: 'remote-session' },
        };
      });
      const outbox = createCalendarOutbox({
        run: (program) => Effect.runPromise(program, { signal: retirement.signal }),
        store: f.store,
        client: f.network,
        now: f.now,
      });
      await expect(outbox.drain()).rejects.toThrow();
      expect(fire).toHaveBeenCalledTimes(1);
      expect(await f.store.outbox()).toHaveLength(1);
      const admitted = fire.mock.calls[0]![1].occurrenceId;
      expect((await f.store.getOccurrence(admitted))?.state).toBe('succeeded');
    } finally {
      await f.store.close();
    }
  });
  it('grant expiry pauses the remote event only', async () => {
    const f = await setup();
    try {
      const local = await f.store.create(eventInput());
      const event = await f.scope.create(f.draft);
      const { occurrence } = (await f.store.claim(event.id, f.now()))!;
      vi.mocked(f.network.fire).mockResolvedValue({ ok: false, reason: 'grant-expired', retryable: false });
      await createCalendarOutbox({
        run: (program) => Effect.runPromise(program),
        store: f.store,
        client: f.network,
        now: f.now,
      }).dispatch(event, occurrence);
      expect(await f.store.get(event.id)).toMatchObject({ status: 'paused', pauseReason: 'grant-expired' });
      expect(await f.store.get(local.id)).toMatchObject({ status: 'active' });
    } finally {
      await f.store.close();
    }
  });
});
