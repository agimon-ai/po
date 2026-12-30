import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness, unstable_dev, type Unstable_DevWorker } from 'wrangler';

interface Delivery {
  name: string;
  instance: string;
  fetches: number;
  attempts: number;
  isRetry: boolean;
  retryCount: number;
  due: string[];
  time: number;
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-g7-alarms-'));
const deliveries: Delivery[] = [];
let callback: Server;
let server: TestHarness;

async function start(): Promise<void> {
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}

async function arm(name: string, times: number[], failures = 0) {
  const response = await server.fetch(`/?id=${name}`, {
    method: 'POST',
    body: JSON.stringify({ name, times, failures }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { instance: string; alarm: number };
  expect(body.alarm).toBe(times.at(-1));
  return body;
}

async function status(name: string) {
  const response = await server.fetch(`/?id=${name}`);
  expect(response.status).toBe(200);
  return (await response.json()) as { alarm: number | null; attempts: number };
}

function received(name: string): Delivery[] {
  return deliveries.filter((delivery) => delivery.name === name);
}

beforeAll(async () => {
  callback = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    deliveries.push(JSON.parse(Buffer.concat(chunks).toString()) as Delivery);
    response.writeHead(200).end('ok');
  });
  await new Promise<void>((resolve) => callback.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-g7-alarms',
      main: path.resolve(import.meta.dirname, 'fixtures/alarms/entry.ts'),
      compatibility_date: '2026-10-01',
      vars: { CALLBACK_ORIGIN: `http://127.0.0.1:${(callback.address() as AddressInfo).port}` },
      durable_objects: { bindings: [{ name: 'ALARMS', class_name: 'AlarmObject' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['AlarmObject'] }],
    }),
  );
  await start();
});

afterAll(async () => {
  await server?.close();
  if (callback) await new Promise<void>((resolve) => callback.close(() => resolve()));
  fs.rmSync(out, { recursive: true, force: true });
});

describe('G7 Durable Object alarms in Miniflare/workerd', () => {
  it('persists an alarm through eviction and cold-wakes without a fetch', async () => {
    const due = Date.now() + 2_000;
    const armed = await arm('evicted', [due]);
    await server.getWorker().evictDurableObject('AlarmObject', { name: 'evicted' });
    // Observe the callback, not the target DO: polling it would invalidate cold wake.
    await expect.poll(() => received('evicted').length, { timeout: 15_000 }).toBe(1);
    expect(received('evicted')[0]).toMatchObject({ fetches: 0, attempts: 1, isRetry: false });
    expect(received('evicted')[0].instance).not.toBe(armed.instance);
    expect(received('evicted')[0].time).toBeGreaterThanOrEqual(due);
    await expect.poll(() => status('evicted')).toMatchObject({ alarm: null, attempts: 1 });
  });

  it('restores a persisted alarm after the local runtime is stopped and restarted', async () => {
    // createTestHarness hardcodes persist:false. Use Wrangler's persistent local
    // runtime for this case, with an isolated directory shared only by these starts.
    const startPersistent = () =>
      unstable_dev(path.resolve(import.meta.dirname, 'fixtures/alarms/entry.ts'), {
        config: path.join(out, 'wrangler.json'),
        local: true,
        port: 0,
        inspect: false,
        logLevel: 'none',
        persistTo: path.join(out, 'state'),
        experimental: { disableExperimentalWarning: true },
      });
    let runtime: Unstable_DevWorker | undefined;
    try {
      runtime = await startPersistent();
      const response = await runtime.fetch('/?id=restarted', {
        method: 'POST',
        body: JSON.stringify({ name: 'restarted', times: [Date.now() + 5_000], failures: 0 }),
      });
      expect(response.status).toBe(200);
      const armed = (await response.json()) as { instance: string };
      await runtime.stop();
      runtime = await startPersistent();
      await expect.poll(() => received('restarted').length, { timeout: 20_000 }).toBe(1);
      expect(received('restarted')[0]).toMatchObject({ fetches: 0, attempts: 1, isRetry: false });
      expect(received('restarted')[0].instance).not.toBe(armed.instance);
    } finally {
      await runtime?.stop();
    }
  });

  it('automatically retries a thrown alarm without another setAlarm', async () => {
    await arm('retry', [Date.now() + 500], 1);
    await expect.poll(() => received('retry').length, { timeout: 20_000 }).toBe(2);
    expect(received('retry')).toMatchObject([
      { attempts: 1, isRetry: false, retryCount: 0 },
      { attempts: 2, isRetry: true, retryCount: 1 },
    ]);
    await expect.poll(() => status('retry')).toMatchObject({ alarm: null, attempts: 2 });
  });

  it('keeps the earliest named deadline across competing owners, cancellation and eviction', async () => {
    const first = Date.now() + 2000;
    const later = first + 2000;
    const response = await server.fetch('/?id=named', {
      method: 'POST',
      body: JSON.stringify({
        name: 'named',
        times: [later, first, later + 2000, later + 3000],
        failures: 0,
        named: true,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alarm: first });
    await server.getWorker().evictDurableObject('AlarmObject', { name: 'named' });
    await expect.poll(() => received('named').length, { timeout: 15000 }).toBe(1);
    await expect.poll(() => status('named')).toMatchObject({ alarm: later, attempts: 1 });
    await expect.poll(() => received('named').length, { timeout: 15000 }).toBe(4);
    await expect.poll(() => status('named')).toMatchObject({ alarm: null, attempts: 4 });
  });

  it('cold-fires the assistant wake without consuming a later workflow deadline', async () => {
    const first = Date.now() + 2_000;
    const later = first + 3_000;
    const response = await server.fetch('/?id=bot-wake', {
      method: 'POST',
      body: JSON.stringify({ name: 'bot-wake', times: [first, later], failures: 0, wake: true }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alarm: first });
    await server.getWorker().evictDurableObject('AlarmObject', { name: 'bot-wake' });
    await expect.poll(() => received('bot-wake').length, { timeout: 15_000 }).toBe(1);
    expect(received('bot-wake')[0]).toMatchObject({ fetches: 0, due: ['bot-wake'] });
    await expect.poll(() => status('bot-wake')).toMatchObject({ alarm: later, attempts: 1 });
    await expect.poll(() => received('bot-wake').length, { timeout: 15_000 }).toBe(2);
    expect(received('bot-wake')[1].due).toEqual(['workflow-recovery']);
  });

  it('keeps one alarm per object: a later setAlarm overrides the earlier time', async () => {
    const first = Date.now() + 1_000;
    const replacement = first + 3_000;
    await arm('overridden', [first, replacement]);
    await arm('independent', [first]);
    await delay(Math.max(0, first + 500 - Date.now()));
    expect(received('overridden')).toEqual([]);
    expect(await status('overridden')).toMatchObject({ alarm: replacement, attempts: 0 });
    await expect.poll(() => received('independent').length, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => received('overridden').length, { timeout: 10_000 }).toBe(1);
    expect(received('overridden')[0].time).toBeGreaterThanOrEqual(replacement);
    await expect.poll(() => status('overridden')).toMatchObject({ alarm: null, attempts: 1 });
    await delay(1_000);
    expect(received('overridden')).toHaveLength(1);
    expect(received('independent')).toHaveLength(1);
  });
});
