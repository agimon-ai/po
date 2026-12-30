import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { FederationEnvelope, FederationFireRequest } from '@agimon-ai/po-core';
import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import { createSessionCalendar, type CalendarAuthorityRpc } from '../src/composition/cloudCalendar';
import { cloudRoute } from '../src/composition/cloudRouting';

const root = mkdtempSync(join(tmpdir(), 'po-calendar-'));
// The fixture's fixed clock, far ahead of real time, so workerd never fires a real alarm mid-test.
const now = 4_000_000_000_000;
let server: TestHarness;
const grant: FederationEnvelope<'po/grant/v1'> = {
  tag: 'po/grant/v1',
  signature: 'signed',
  payload: {
    issuer: 'https://identity.example',
    subject: 'person',
    grantId: 'grant',
    deviceKeyId: 'device',
    networkId: 'org',
    workspaceId: 'workspace',
    callingHostId: 'cloud',
    targetHostId: 'destination',
    operations: ['fire'],
    constraints: { package: '@agimon-ai/po-calendar', eventId: 'event' },
    notBefore: now,
    issuedAt: now,
    expiresAt: now + 1_000_000,
    redelegable: false,
  },
};

beforeAll(async () => {
  // Resolve the real Worker bindings with the same edge variants as deployment.
  await build({
    entry: { worker: resolve(import.meta.dirname, 'fixtures/calendar/entry.ts') },
    outDir: root,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  writeFileSync(
    join(root, 'wrangler.json'),
    JSON.stringify({
      name: 'po-calendar-test',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat'],
      vars: { PO_CLOUD_HOST_ID: 'cloud', PO_IDENTITY_ISSUER: 'https://identity.example' },
      durable_objects: {
        bindings: [
          { name: 'PO_WORKSPACES', class_name: 'CalendarObject' },
          { name: 'PO_IDENTITY', class_name: 'IdentityObject' },
          { name: 'FIRE', class_name: 'FireObject' },
        ],
      },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['CalendarObject', 'IdentityObject', 'FireObject'] }],
    }),
  );
  server = createTestHarness({ root, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);
afterAll(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('Cloud org calendar federation', () => {
  it('binds writes to the applied portable setup, validates assignment, and leaves reads independent of readiness', async () => {
    const requests: Parameters<CalendarAuthorityRpc['calendarCall']>[1][] = [];
    const authority: CalendarAuthorityRpc = {
      calendarCall: async (_caller, request) => {
        requests.push(request);
        return {
          ok: true,
          value:
            request.method === 'create'
              ? {
                  ...(request.args[0] as Record<string, unknown>),
                  owner: request.owner,
                  id: 'event',
                  revision: 1,
                  homeHostId: 'cloud',
                  status: 'active',
                  nextDueAt: null,
                  createdAt: now,
                  updatedAt: now,
                }
              : request.args[0],
        };
      },
      calendarWorkerLanes: async () => [],
      calendarWorkerCall: async () => ({ status: 'empty' }),
      calendarPresence: async () => undefined,
    };
    const calendar = createSessionCalendar(
      authority,
      { org: 'org', workspaceId: 'w', sessionId: 's' },
      (error) => {
        throw error;
      },
      true,
    );
    let portable = false;
    let reads = 0;
    const assignment = { profile: 'profile', preset: 'work', domains: ['automation'], modes: ['calendar'] };
    calendar.setSetup(async () => {
      reads++;
      return { digest: 'verified-implementation', portable, assignment };
    });
    const scope = calendar.root.forOwner({ level: 'session', workspaceId: 'w', sessionId: 's' }).scope;
    const input = {
      title: 'Check',
      prompt: 'Check',
      schedule: { kind: 'interval', seconds: 30 },
      target: { kind: 'newSession', workspaceId: 'w', cwd: '/workspace' },
      centralJob: { portable: true },
    };
    await expect(scope.create(input)).rejects.toThrow('not portable');
    portable = true;
    await expect(scope.create({ ...input, assignment: { profile: 'different' } })).rejects.toThrow('not applied');
    await expect(scope.create({ ...input, assignment: { domains: [] } })).rejects.toThrow('not applied');
    for (const invalid of [42, [], null])
      await expect(scope.create({ ...input, assignment: invalid })).rejects.toThrow('Invalid Calendar assignment');
    expect(requests).toEqual([]);
    // A private profile session is refused with its reason and a 409, before any setup read or authority call.
    const privateCalendar = createSessionCalendar(
      authority,
      { org: 'org', workspaceId: 'w', sessionId: 's' },
      (error) => {
        throw error;
      },
      true,
      undefined,
      true,
    );
    const privateReads = reads;
    await expect(
      privateCalendar.root.forOwner({ level: 'session', workspaceId: 'w', sessionId: 's' }).scope.create(input),
    ).rejects.toMatchObject({ message: 'Calendar is unavailable for a private profile session.', status: 409 });
    expect(reads).toBe(privateReads);
    expect(requests).toEqual([]);
    const event = await scope.create(input);
    expect(requests[0]).toMatchObject({ setupDigest: 'verified-implementation', args: [{ ...input, assignment }] });
    await scope.create({
      ...input,
      target: { kind: 'existingSession', sessionId: 's' },
      centralJob: { portable: false },
    });
    expect(requests[1]!.args[0]).not.toHaveProperty('assignment');
    const before = reads;
    await calendar.root.store.get('event');
    expect(reads).toBe(before);
    expect(requests[2]).toMatchObject({ setupDigest: 'identity-only', method: 'get' });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    calendar.root.executors.register('target', {
      run: async ({ occurrence }) => {
        expect(await calendar.root.store.getOccurrence(occurrence.id)).toMatchObject({
          state: 'running',
          sessionId: 'target',
          revision: occurrence.revision,
        });
        await gate;
        return {};
      },
    });
    const occurrence = {
      id: 'first',
      eventId: event.id,
      revision: 1,
      dueAt: now,
      state: 'queued' as const,
      skippedCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const signal = new AbortController().signal;
    const first = calendar.execute('target', event, occurrence, signal);
    await expect(calendar.execute('target', event, { ...occurrence, id: 'same-event' }, signal)).rejects.toThrow(
      'already executing',
    );
    const second = calendar.execute(
      'target',
      { ...event, id: 'another-event' },
      { ...occurrence, id: 'second', eventId: 'another-event' },
      signal,
    );
    finish();
    await Promise.all([first, second]);
    const local = createSessionCalendar(
      authority,
      { org: 'standalone', workspaceId: 'w', sessionId: 's' },
      (error) => {
        throw error;
      },
      false,
    );
    await local.root.forOwner({ level: 'session', workspaceId: 'w', sessionId: 's' }).scope.create(input);
    expect(requests.at(-1)).not.toHaveProperty('setupDigest');
  });

  it('derives C8 operations from the matched route only', () => {
    const token = `e30.${btoa(JSON.stringify({ org: 'org' }))}.signature`;
    const request = (path: string, method = 'POST') =>
      new Request(`https://cloud.example${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
    expect(cloudRoute(request('/api/network/workspaces/workspace/calendar/create'))).toEqual({
      org: 'org',
      workspaceId: 'workspace',
      operation: 'POST:calendar.workspace.create',
    });
    expect(cloudRoute(request('/api/network/workspaces/workspace/calendar/fire'))).toBeUndefined();
    expect(cloudRoute(request('/api/network/workspaces/workspace/calendar/create', 'GET'))).toBeUndefined();
  });

  it('cold resumes after eviction, then alarm admits an occurrence to the durable outbox and re-arms', async () => {
    const response = await server.fetch('/create', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Remote reminder',
        prompt: 'Check status',
        grant,
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 'session', hostId: 'destination' },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const event = (await response.json()) as { id: string; nextDueAt: number };
    const before = (await (await server.fetch('/status')).json()) as { instance: string; alarm: number };
    expect(before.alarm).toBe(event.nextDueAt);
    expect(before.alarm).toBe(now);
    const storage = await server.getWorker().getDurableObjectStorage('CalendarObject', { name: 'org' });
    expect(await storage.exec('SELECT work_id FROM po_federation_work')).toEqual([{ work_id: 'cloud/event' }]);
    expect(await storage.exec('SELECT id FROM calendar_events')).toEqual([{ id: 'event' }]);
    await server.getWorker().evictDurableObject('CalendarObject', { name: 'org' });
    // Invoke the actual alarm hook on the fixed clock. No real-time wait or target fetch before the hook.
    const after = (await (await server.fetch('/alarm')).json()) as {
      instance: string;
      errors: string[];
      alarm: number;
      outbox: { workId: string; attempts: number; nextRetryAt: number; request: FederationFireRequest }[];
      history: { state: string }[];
    };
    expect(after.instance).not.toBe(before.instance);
    expect(after.errors).toEqual([]);
    expect(after.outbox).toHaveLength(1);
    expect(after.outbox[0]).toMatchObject({
      workId: `cloud/${event.id}`,
      attempts: 1,
      request: { destinationHostId: 'destination', record: { hostId: 'cloud', recordId: event.id } },
    });
    expect(after.history).toMatchObject([{ state: 'queued' }]);
    expect(after.alarm).toBe(after.outbox[0].nextRetryAt);
    expect(after.alarm).toBeGreaterThan(event.nextDueAt);
  });

  it('reopens and arms an idle calendar without reading the directory', async () => {
    await server.getWorker().evictDurableObject('CalendarObject', { name: 'org' });
    expect(await (await server.fetch('/alarm')).json()).toMatchObject({ directoryReads: 0, errors: [] });
  });

  it('drains list pages because C8 partial results cannot carry a cursor', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('CalendarObject', { name: 'org' });
    await storage.exec(
      "INSERT INTO calendar_events SELECT 'second', json_set(data, '$.id', 'second') FROM calendar_events WHERE id='event'",
    );
    const response = await server.fetch('/list', {
      method: 'POST',
      body: JSON.stringify({ from: now, to: now + 86_400_000, filters: { limit: 1 } }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { events: { id: string }[] };
    expect(result.events.map((event) => event.id).sort()).toEqual(['event', 'second']);
    await storage.exec('DELETE FROM calendar_events WHERE id=?', 'second');
  });

  it('rolls grant save back when the event insert fails after consent was saved', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('CalendarObject', { name: 'org' });
    await storage.exec(
      "CREATE TRIGGER fail_event BEFORE INSERT ON calendar_events WHEN NEW.id='rollback-event' AND EXISTS (SELECT 1 FROM po_federation_work WHERE work_id='cloud/rollback-event') BEGIN SELECT RAISE(ABORT, 'injected insert failure after grant save'); END",
    );
    const response = await server.fetch('/create', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Fails after grant save',
        prompt: 'Check',
        schedule: { kind: 'interval', seconds: 30 },
        target: { kind: 'existingSession', sessionId: 'session', hostId: 'destination' },
        grant: {
          ...grant,
          payload: { ...grant.payload, constraints: { package: '@agimon-ai/po-calendar', eventId: 'rollback-event' } },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await storage.exec('SELECT id FROM calendar_events WHERE id=?', 'rollback-event')).toEqual([]);
    expect(
      await storage.exec('SELECT work_id FROM po_federation_work WHERE work_id=?', 'cloud/rollback-event'),
    ).toEqual([]);
    await storage.exec('DROP TRIGGER fail_event');
  });

  it.each(['admitted', 'offline'])('maps injected fetch %s outcomes and uses the Node C4 wire shape', async (mode) => {
    const request: FederationFireRequest = {
      record: { hostId: 'cloud', recordId: 'event' },
      occurrenceId: 'occurrence',
      destinationHostId: 'destination',
      workspaceId: 'workspace',
      sessionId: 'session',
      title: 'Reminder',
      prompt: 'Check',
      actionDigest: 'digest',
    };
    const response = await server.fetch('/fire', { method: 'POST', body: JSON.stringify({ grant, request, mode }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const value = (await response.json()) as {
      outcome: unknown;
      calls: { url: string; body: unknown; headers: Record<string, string> }[];
    };
    expect(value.outcome).toMatchObject(
      mode === 'admitted'
        ? { ok: true, receipt: { receiptId: 'receipt', sessionId: 'session' } }
        : { ok: false, reason: 'unavailable', retryable: true },
    );
    expect(value.calls[0]).toMatchObject({
      url: 'https://identity.example/api/auth/delegated-token',
      body: { deviceId: 'device', org: 'org', grant, signature: 'fixture-signature' },
    });
    expect(value.calls[1]).toMatchObject({ url: 'https://destination.example/api/network/fire', body: request });
    const proof = JSON.parse(value.calls[1].headers['x-po-federation-envelope']);
    expect(proof).toMatchObject({
      tag: 'po/host-request/v1',
      payload: {
        callingHostId: 'cloud',
        destinationHostId: 'destination',
        grantId: 'grant',
        canonicalTarget: '/api/network/fire',
        actingPrincipal: { issuer: 'https://identity.example', subject: 'person' },
      },
    });
    expect(proof.payload.tokenHash).toBe(proof.payload.delegatedTokenHash);
    expect(JSON.parse(value.calls[1].headers['x-po-federation-grant'])).toEqual(grant);
  });
});
