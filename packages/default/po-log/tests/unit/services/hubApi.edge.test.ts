import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { describe, expect, it, vi } from 'vitest';

import { api, createLogHubApi } from '../../../src/services/hubApi';
import { createIssuesSource } from '../../../src/services/issuesSource/index.edge';
import { createLogQuerySource } from '../../../src/services/logQuerySource/index.edge';

vi.mock('../../../src/services/metricsSource', () => import('../../../src/services/metricsSource/index.edge'));
vi.mock('../../../src/services/issuesSource', () => import('../../../src/services/issuesSource/index.edge'));

const MESSAGE = 'Local Log Sink queries are unavailable on this host.';

describe('log history on the Worker', () => {
  it('refuses local SQLite and CLI queries explicitly', async () => {
    expect(() => createLogQuerySource()).toThrow('session binding');
    await expect(createIssuesSource().query({ limit: 10 })).rejects.toThrow(MESSAGE);
  });

  it('reports unavailable history rather than fabricated empty reports', async () => {
    const app = createLogHubApi();
    const metrics = await app.request('https://po.test/metrics');
    expect(await metrics.json()).toMatchObject({
      unavailable: 'query-error',
      detail: expect.stringContaining('LOG_SINK_ENDPOINT'),
    });
    const issues = await app.request('https://po.test/issues');
    expect(await issues.json()).toEqual({
      unavailable: 'unsupported',
      detail: 'Detailed issue records are not available on this host.',
    });
    const ingest = await app.request('https://po.test/v1/logs', { method: 'POST' });
    expect(ingest.status).toBe(503);
  });

  it('forwards bounded client batches to an admitted HTTP collector', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ ok: true }));
    const app = createLogHubApi({ env: { LOG_SINK_ENDPOINT: 'https://collector.example/' }, fetchImpl });
    const response = await app.request('https://po.test/v1/logs', {
      method: 'POST',
      body: '{"resourceLogs":[]}',
    });
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://collector.example/v1/logs',
      expect.objectContaining({ method: 'POST', body: '{"resourceLogs":[]}' }),
    );
  });

  it('mounts without SQLite or a subprocess and closes cleanly', async () => {
    expect(api.basePath).toBe('log');
    const handler = api.start({ environment: {} } as PoApiContext);
    const response = await handler.fetch(new Request('https://po.test/metrics'));
    expect(await response.json()).toMatchObject({ unavailable: 'query-error' });
    handler.close();
  });
});
