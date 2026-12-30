import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { createNodeLogShardHost } from '../../src/bin/nodeHost.js';
import { createContainer } from '../../src/container/index.js';
import { createHttpServer } from '../../src/server/http.js';
import { LogShardStore } from '../../src/services/LogShardStore.js';

it.each([true, false])('rotates HTTP writes and searches only the head (shared metrics: %s)', async (shared) => {
  const dir = await mkdtemp(join(tmpdir(), 'po-http-'));
  const store = new LogShardStore(createNodeLogShardHost(dir), {
    shardBytes: 1,
    metricsPath: shared ? join(dir, 'metrics.sqlite') : undefined,
  });
  try {
    const history = vi.spyOn(store, 'withReaders');
    const app = createHttpServer(createContainer(), { shardStore: store });
    const read = async (url: string) => (await app.request(url)).json();
    expect(await read('/api/logs')).toMatchObject({ count: 0 });
    expect(await read('/api/metrics')).toMatchObject({ totals: { totalRecords: 0 } });
    for (const message of ['needle first', 'needle latest']) {
      const res = await app.request('/logs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ logs: [{ message, service: 'test', level: 'info' }] }),
      });
      expect(res.status).toBe(201);
    }
    for (const url of ['/api/logs', '/api/logs?search=needle'])
      expect(await read(url)).toMatchObject({ count: 1, logs: [{ message: 'needle latest' }] });
    expect(await read('/api/metrics')).toMatchObject({ totals: { totalRecords: shared ? 2 : 1 } });
    expect(await read('/api/stats')).toMatchObject({ totalLogs: shared ? 2 : 1 });
    expect((await app.request('/')).status).toBe(200);
    expect(history).not.toHaveBeenCalled();
  } finally {
    await store.disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects shard links before opening SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'po-http-'));
  try {
    const target = join(dir, 'legacy.db');
    await writeFile(target, 'untouched');
    await symlink(target, join(dir, 'po-raw-0000000000000001.sqlite'));
    await expect(createNodeLogShardHost(dir).listShardFiles()).rejects.toThrow('exclusive');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
