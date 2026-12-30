import type { MetricsSource, MetricsSourceOptions, MetricsTransport } from '../../types/metricsSource';
import { queryHttp } from './http';

export async function resolveMetricsEndpoint(options: MetricsSourceOptions = {}): Promise<string | undefined> {
  const endpoint = options.env?.LOG_SINK_ENDPOINT;
  if (!endpoint) return undefined;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid log sink endpoint protocol.');
  return endpoint.replace(/\/+$/, '');
}

/** Edge hosts query the admitted collector, never a machine-local worker or database. */
export function createMetricsSource(options: MetricsSourceOptions = {}): MetricsSource {
  let transport: MetricsTransport | undefined;
  return {
    instance: () => undefined,
    lastTransport: () => transport,
    async query(params, signal) {
      const endpoint = await resolveMetricsEndpoint(options);
      if (!endpoint) throw new Error('Historical metrics require LOG_SINK_ENDPOINT on this host.');
      const report = await queryHttp(endpoint, params, options.fetchImpl ?? globalThis.fetch, signal);
      transport = 'http';
      return report;
    },
    async close() {},
  };
}
