import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = mkdtempSync(join(tmpdir(), 'po-edge-otlp-'));
const bodies: string[] = [];
let mode: 'ok' | 'slow' | 'down' | 'redirect' = 'ok';
let redirected = 0;
const collector = createServer((req, res) => {
  if (req.url === '/redirect-target') redirected++;
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => (body += chunk));
  req.on('end', () => {
    bodies.push(body);
    if (mode === 'slow') return;
    if (mode === 'redirect') {
      res.writeHead(307, { location: '/redirect-target' }).end();
      return;
    }
    res.writeHead(mode === 'down' ? 503 : 200, { 'content-type': 'application/json' }).end('{}');
  });
});
let server: TestHarness;

beforeAll(async () => {
  const wrangler = createRequire(import.meta.resolve('wrangler/package.json'));
  expect(wrangler('workerd/package.json').version).toBe('1.20261208.1');
  await new Promise<void>((done) => collector.listen(0, '127.0.0.1', done));
  await build({
    entry: { worker: join(import.meta.dirname, 'fixtures/eventTelemetry/entry.ts') },
    outDir: out,
    config: false,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  writeFileSync(
    join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-otlp',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'Probe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Probe'] }],
      vars: { PO_OTLP_TRACES_URL: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/traces` },
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  collector.closeAllConnections();
  await server?.close();
  await new Promise<void>((done) => collector.close(() => done()));
  rmSync(out, { recursive: true, force: true });
});

it('drains in owning workerd events and isolates slow or failing loopback collectors', async () => {
  expect(await (await server.fetch('/disabled')).text()).toBe('ok');
  expect(bodies).toHaveLength(0);
  expect(await (await server.fetch('/schedule?secret=never-export')).text()).toBe('scheduled');
  await vi.waitFor(async () => expect(await (await server.fetch('/rpc')).json()).toBe(true));
  const reply = await server.fetch('/ws', { headers: { Upgrade: 'websocket' } });
  const socket = reply.webSocket!;
  socket.accept();
  const message = new Promise((resolve) => socket.addEventListener('message', (event) => resolve(event.data)));
  socket.send('private-message');
  expect(await message).toBe('private-message');
  socket.close(1000);
  await vi.waitFor(() => {
    for (const kind of ['fetch', 'alarm', 'rpc', 'websocket']) expect(bodies.join()).toContain(`po.edge.${kind}`);
    expect(bodies.join()).not.toMatch(/never-export|private-message/);
  });
  expect(await (await server.fetch('/rejection-proof')).json()).toEqual({ sameFailure: true, calls: 1 });
  await vi.waitFor(() => {
    const rpc = bodies.find((body) => body.includes('po-edge-owner'));
    expect(rpc).toContain('po.edge.rpc');
    expect(rpc).toContain('EdgeEventFailure');
    expect(rpc).not.toContain('private-business-failure');
  });
  for (const outage of ['slow', 'down'] as const) {
    mode = outage;
    const before = bodies.length;
    const replies = await Promise.all(Array.from({ length: 4 }, () => server.fetch('/health')));
    expect(await Promise.all(replies.map((res) => res.text()))).toEqual(['ok', 'ok', 'ok', 'ok']);
    await vi.waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(before + 4));
    if (outage === 'slow') {
      const proof = (await (await server.fetch('/drain-proof')).json()) as {
        status: number;
        drains: number;
        elapsed: number;
      };
      expect(proof).toMatchObject({ status: 503, drains: 1 });
      expect(proof.elapsed).toBeLessThan(1_000);
      expect(bodies.join()).toContain('EdgeEventFailure');
    }
  }
  mode = 'redirect';
  const before = bodies.length;
  expect(await (await server.fetch('/health')).text()).toBe('ok');
  await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(before));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(redirected).toBe(0);
});
