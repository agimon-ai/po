import { describe, expect, it, vi } from 'vitest';

import { createMetricsSource, resolveMetricsEndpoint } from '../src/services/metricsSource/index.edge';

const QUERY = { groupBy: 'session', period: 'day', limit: 6 } as const;

describe('edge historical metrics source', () => {
  it('uses only the admitted collector and preserves bounded filters', async () => {
    const fetchImpl = vi.fn(async (_input: unknown) => Response.json({ timeline: [] }));
    const source = createMetricsSource({ env: { LOG_SINK_ENDPOINT: 'https://collector.example/' }, fetchImpl });
    await expect(source.query({ ...QUERY, filter: { sessionId: 'session-1', model: 'model-1' } })).resolves.toEqual({
      timeline: [],
    });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.origin).toBe('https://collector.example');
    expect(url.pathname).toBe('/api/metrics');
    expect(url.searchParams.get('sessionId')).toBe('session-1');
    expect(url.searchParams.get('model')).toBe('model-1');
    expect(url.searchParams.get('limit')).toBe('6');
    expect(source.lastTransport()).toBe('http');
    expect(source.instance?.()).toBeUndefined();
  });

  it('reports an unconfigured or failed collector instead of fabricated empty history', async () => {
    await expect(createMetricsSource().query(QUERY)).rejects.toThrow('LOG_SINK_ENDPOINT');
    const fetchImpl = vi.fn(async () => new Response('down', { status: 503 }));
    const source = createMetricsSource({ env: { LOG_SINK_ENDPOINT: 'https://collector.example' }, fetchImpl });
    await expect(source.query(QUERY)).rejects.toThrow('503');
    expect(source.lastTransport()).toBeUndefined();
    await expect(resolveMetricsEndpoint({ env: { LOG_SINK_ENDPOINT: 'file:///etc/passwd' } })).rejects.toThrow(
      'protocol',
    );
  });
});
