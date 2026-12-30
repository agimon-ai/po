import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-feedback-'));
let server: TestHarness;
beforeAll(async () => {
  const edge = edgeInputOptions(['@agimon-ai/po-user-feedback']);
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/nativeFeedback/entry.ts') },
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
      name: 'po-native-feedback',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'FeedbackProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['FeedbackProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});
it.each([
  ['answer', 'answered'],
  ['decline', 'declined'],
  ['withdraw', 'withdrawn'],
  ['expire', 'expired'],
])('persists %s across eviction and reconnect', async (action, state) => {
  async function call(route: string) {
    const response = await server.fetch('/' + action + '/' + route);
    expect(response.status).toBe(200);
    return response.json();
  }
  const evict = () => server.getWorker().evictDurableObject('FeedbackProbe', { name: action });

  const { id, expiresAt } = (await call('ask')) as { id: string; expiresAt: number };
  await evict();
  expect(await call('foreign?id=' + id)).toContain('not one of this session');
  expect(await call('rollback?id=' + id)).toBe('rollback');
  expect(await call('cards')).toMatchObject([{ id, revision: 1, sessionId: 'owner' }]);

  const query = '?id=' + id + (action === 'expire' ? '&time=' + expiresAt : '');
  if (action === 'expire') expect(await call('cards' + query)).toEqual([]);
  else expect(await call(action + query)).toMatchObject({ record: { id, state, revision: 2 }, errors: [] });
  await evict();
  expect(await call('retry' + query)).toContain(state);
  const keys = action === 'withdraw' ? [] : ['feedback:' + id + ':' + state];
  if (action === 'answer') {
    expect(await call('offline' + query)).toMatchObject({
      keys: [...keys, ...keys, ...keys],
      errors: [expect.stringContaining('offline')],
    });
    await evict();
  }
  expect(await call('connect' + query)).toMatchObject({
    keys,
    errors: [],
    record: { id, state, revision: action === 'withdraw' ? 2 : 3, deliveredAt: expect.any(Number) },
  });
  await evict();
  expect(await call('connect' + query)).toMatchObject({ keys: [], errors: [] });
  expect(await call('cards' + query)).toEqual([]);
});
