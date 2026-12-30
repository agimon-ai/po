import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

interface RecordedEvent {
  type: string;
  instance: string;
  at: number;
  detail: string | null;
}

interface AdmissionRow {
  request_id: string;
  actor_subject: string;
  custom_type: string;
  content: string;
  display: number;
  details: string | null;
  admitted_at: number;
}

interface StateResponse {
  instance: string;
  fetches: number;
  alarm: number | null;
  admissions: AdmissionRow[];
  events: RecordedEvent[];
  pendingDeadlines: Array<Record<string, unknown>>;
}

interface AdmissionScenarioResult {
  admitted?: boolean;
  threw?: string;
  submitCalls: number;
  refusalNotices: number;
  verifyFreshCalls: number;
  alarmAfter: number | null;
  capturedMessage?: {
    role: string;
    customType: string;
    content: string;
    display: boolean;
    details?: unknown;
  };
  capturedActor?: { kind: string; issuer: string; subject: string };
  capturedRequestId?: string;
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-wake-eviction-'));
let server: TestHarness;

async function post<T>(id: string, pathname: string, body: Record<string, unknown>): Promise<T> {
  const response = await server.fetch(`${pathname}?id=${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

async function getState(id: string): Promise<StateResponse> {
  const response = await server.fetch(`/state?id=${encodeURIComponent(id)}`);
  expect(response.status).toBe(200);
  return (await response.json()) as StateResponse;
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/wakeEviction/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-wake-eviction',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'WAKE', class_name: 'WakeEvictionObject' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['WakeEvictionObject'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('WakeAdmission & PoWakeAlarm behavioral tests in workerd', () => {
  it('admits a fresh custom wake message with the recorded member actor and requestId', async () => {
    const result = await post<AdmissionScenarioResult>('admission-fresh', '/run-admission', {
      scenario: 'fresh',
    });
    expect(result.admitted).toBe(true);
    expect(result.submitCalls).toBe(1);
    expect(result.verifyFreshCalls).toBe(2);
    expect(result.refusalNotices).toBe(0);
    expect(result.capturedRequestId).toBe('req-fresh');
    expect(result.capturedActor).toEqual({
      kind: 'member',
      issuer: 'https://issuer.test',
      subject: 'user-a',
    });
    expect(result.capturedMessage).toMatchObject({
      role: 'custom',
      customType: 'po-wake-nudge',
      content: 'Check the upcoming calendar event.',
      display: true,
      details: { initiative: { kind: 'wake', slot: 'reminder' } },
    });
  });

  it('clears the alarm and notifies once when authorization fails', async () => {
    const result = await post<AdmissionScenarioResult>('admission-unauth', '/run-admission', {
      scenario: 'unauthorized',
    });
    expect(result.admitted).toBe(false);
    expect(result.submitCalls).toBe(0);
    expect(result.refusalNotices).toBe(1);
    expect(result.alarmAfter).toBeUndefined();
  });

  it('refuses submission when a starter takeover changed the stored subject', async () => {
    const result = await post<AdmissionScenarioResult>('admission-takeover', '/run-admission', {
      scenario: 'takeover',
    });
    expect(result.admitted).toBe(false);
    expect(result.submitCalls).toBe(0);
    expect(result.verifyFreshCalls).toBe(0);
  });

  it('returns false before submit when verifyFresh reports stale', async () => {
    const result = await post<AdmissionScenarioResult>('admission-stale-before', '/run-admission', {
      scenario: 'stale-before-submit',
    });
    expect(result.admitted).toBe(false);
    expect(result.submitCalls).toBe(0);
    expect(result.verifyFreshCalls).toBe(1);
  });

  it('returns false without throwing when verifyFresh turns stale during verify', async () => {
    const result = await post<AdmissionScenarioResult>('admission-stale-verify', '/run-admission', {
      scenario: 'stale-during-verify',
    });
    expect(result.admitted).toBe(false);
    expect(result.threw).toBeUndefined();
    expect(result.submitCalls).toBe(1);
    expect(result.verifyFreshCalls).toBe(2);
  });

  it('rethrows non-stale submit errors when wake authority was not refused', async () => {
    const result = await post<AdmissionScenarioResult>('admission-non-stale-error', '/run-admission', {
      scenario: 'non-stale-verify-error',
    });
    expect(result.threw).toBe('runtime submit transport failed');
    expect(result.submitCalls).toBe(1);
  });

  it('throws when the wake runtime is unavailable', async () => {
    const result = await post<AdmissionScenarioResult>('admission-no-runtime', '/run-admission', {
      scenario: 'runtime-unavailable',
    });
    expect(result.threw).toBe('Assistant wake runtime is unavailable.');
    expect(result.submitCalls).toBe(0);
  });

  it('preserves a newer bot-wake alarm generation against stale replaceIfGen', async () => {
    const now = Date.now();
    const res = await post<{
      oldGen: number;
      newGen: number;
      replaced: boolean;
      alarmAfter: number;
    }>('gen-fence', '/test-replace-gen', {
      firstAt: now + 5_000,
      secondAt: now + 30_000,
      retryAt: now + 60_000,
    });
    expect(res.newGen).toBeGreaterThan(res.oldGen);
    expect(res.replaced).toBe(false);
    expect(res.alarmAfter).toBe(now + 30_000);
  });
});

describe('Durable Object wake eviction & takeover recovery in workerd', () => {
  it('cold-fires after DO eviction, awaits inline delivery, and admits once', async () => {
    const id = 'evict-cold-admit';
    const dueAt = Date.now() + 1_200;
    const armed = await post<{ instance: string; alarm: number }>(id, '/arm', {
      sessionId: 'sess-1',
      slot: 'reminder',
      dueAt,
      requestId: 'req-cold-1',
      starter: { issuer: 'https://issuer.test', subject: 'user-a' },
      delayMs: 150,
      awaitDeliveries: true,
    });
    expect(armed.alarm).toBe(dueAt);

    await server.getWorker().evictDurableObject('WakeEvictionObject', { name: id });
    // Wait past dueAt before polling /state so the evicted DO wakes strictly from alarm(), not fetch().
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAt + 400 - Date.now())));

    await expect
      .poll(async () => (await getState(id)).events.some((e) => e.type === 'alarm-returned'), {
        timeout: 15_000,
      })
      .toBe(true);

    const state = await getState(id);
    const fired = state.events.find((e) => e.type === 'alarm-fired');
    const returned = state.events.find((e) => e.type === 'alarm-returned');
    expect(fired).toBeDefined();
    expect(fired?.instance).not.toBe(armed.instance);
    expect(fired?.detail).toContain('fetches=0');
    expect(fired?.detail).toContain('awaitDeliveries=true');
    expect(returned?.detail).toBe('deliverySettled=true');
    expect(state.admissions).toHaveLength(1);
    expect(state.admissions[0]).toMatchObject({
      request_id: 'req-cold-1',
      actor_subject: 'user-a',
      custom_type: 'po-wake-nudge',
      display: 1,
    });
    expect(state.pendingDeadlines).toHaveLength(0);
  });

  it('reconciles an already-admitted requestId after eviction without duplicating', async () => {
    const id = 'evict-dedupe';
    const dueAt = Date.now() + 1_200;
    const armed = await post<{ instance: string }>(id, '/arm', {
      sessionId: 'sess-2',
      slot: 'self',
      dueAt,
      requestId: 'req-dup-1',
      starter: { issuer: 'https://issuer.test', subject: 'user-a' },
      alreadyAdmitted: true,
      awaitDeliveries: true,
    });

    await server.getWorker().evictDurableObject('WakeEvictionObject', { name: id });

    await expect
      .poll(async () => (await getState(id)).events.some((e) => e.type === 'alarm-returned'), {
        timeout: 15_000,
      })
      .toBe(true);

    const state = await getState(id);
    const fired = state.events.find((e) => e.type === 'alarm-fired');
    expect(fired?.instance).not.toBe(armed.instance);
    expect(state.events.some((e) => e.type === 'deduped-existing' && e.detail === 'req-dup-1')).toBe(true);
    expect(state.admissions).toHaveLength(1);
    expect(state.admissions[0]?.content).toBe('already-admitted-before-eviction');
    expect(state.pendingDeadlines).toHaveLength(0);
  });

  it('suppresses a stale wake after starter takeover and eviction', async () => {
    const id = 'evict-takeover';
    const dueAt = Date.now() + 1_200;
    const armed = await post<{ instance: string }>(id, '/arm', {
      sessionId: 'sess-3',
      slot: 'routine',
      dueAt,
      requestId: 'req-takeover-1',
      starter: { issuer: 'https://issuer.test', subject: 'user-a' },
      awaitDeliveries: true,
    });

    await post(id, '/set-starter', {
      starter: { issuer: 'https://issuer.test', subject: 'user-b' },
    });

    await server.getWorker().evictDurableObject('WakeEvictionObject', { name: id });

    await expect
      .poll(async () => (await getState(id)).events.some((e) => e.type === 'alarm-returned'), {
        timeout: 15_000,
      })
      .toBe(true);

    const state = await getState(id);
    const fired = state.events.find((e) => e.type === 'alarm-fired');
    expect(fired?.instance).not.toBe(armed.instance);
    expect(state.events.some((e) => e.type === 'suppressed' && e.detail === 'req-takeover-1:user-a')).toBe(true);
    expect(state.admissions).toHaveLength(0);
  });
});
