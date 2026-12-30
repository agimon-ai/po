import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-peer-inbox-'));
let server: TestHarness;
beforeAll(async () => {
  const edge = edgeInputOptions([]);
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/peerInbox/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edge,
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-peer-inbox',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'PeerInboxProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['PeerInboxProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

async function call(object: string, route: string) {
  const response = await server.fetch('/' + object + '/' + route);
  expect(response.status).toBe(200);
  return response.json();
}

it('isolates colliding session and peer IDs across orgs and members despite stale unregister', async () => {
  const owners = ['org-a.shared', 'org-a.alice', 'org-b.shared', 'org-b.ben'];
  for (const owner of owners) await call(owner, 'register');
  for (const owner of owners) {
    expect(await call(owner, 'child/forbidden')).toBeNull();
    expect(await call(owner, 'same-session/' + owner)).toBe('accepted');
  }
  for (const owner of owners) expect(await call(owner, 'received')).toEqual([owner]);
});

it('fences, closes and evicts one object without disturbing its peer', async () => {
  const a = 'org-a.restart';
  const b = 'org-b.restart';
  await call(a, 'register');
  await call(b, 'register');
  await call(a, 'fence');
  expect(await call(a, 'same-session/fenced')).toBeNull();
  expect(await call(b, 'same-session/before')).toBe('accepted');
  await call(a, 'close');
  await call(a, 'register');
  expect(await call(a, 'same-session/closed')).toBeNull();
  expect(await call(a, 'received')).toEqual([]);
  await server.getWorker().evictDurableObject('PeerInboxProbe', { name: a });
  expect(await call(a, 'same-session/unregistered')).toBeNull();
  await call(a, 'register');
  expect(await call(a, 'same-session/reopened')).toBe('accepted');
  expect(await call(b, 'same-session/after')).toBe('accepted');
  expect(await call(a, 'received')).toEqual(['reopened']);
  await server.getWorker().evictDurableObject('PeerInboxProbe', { name: a });
  expect(await call(a, 'same-session/stale')).toBeNull();
  expect(await call(b, 'same-session/survived')).toBe('accepted');
  expect(await call(b, 'received')).toEqual(['before', 'after', 'survived']);
});
