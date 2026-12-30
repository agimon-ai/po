import { Layer } from 'effect';
import { expect, it, vi } from 'vitest';

import { createNodeLogSinkHost } from '../../src/bin/nodeHost.js';
import { createContainer, LogSinkHostTag, LogStorageServiceTag } from '../../src/container/index.js';
import { createApiRouter } from '../../src/server/dashboard/routes/api.js';

it('polls SQLite without exact totals unless explicitly requested', async () => {
  const container = createContainer(Layer.succeed(LogSinkHostTag, createNodeLogSinkHost()));
  const storage = container.get(LogStorageServiceTag);
  try {
    await storage.initializeDatabase('', true);
    storage.setEmbeddingWriter(async () => {});
    await storage.insertBatch(
      Array.from({ length: 26 }, () => ({ level: 'info' as const, service: 'test', message: 'needle' })),
    );
    const api = createApiRouter(container);
    const prepared = vi.spyOn(storage.getSqliteClient(), 'prepare');
    for (const suffix of ['', '?search=needle', '?includeTotal=false']) {
      const response = await api.request('/logs' + suffix);
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page).toMatchObject({ count: 25, pagination: { nextOffset: 25, hasMore: true } });
      expect(page).not.toHaveProperty('total');
    }
    expect(prepared.mock.calls.filter(([sql]) => /count\s*\(\*/i.test(sql))).toEqual([]);
    for (const suffix of ['', '&search=needle'])
      expect(await (await api.request('/logs?includeTotal=true' + suffix)).json()).toMatchObject({
        count: 25,
        total: 26,
      });
  } finally {
    await storage.disconnect();
  }
});
