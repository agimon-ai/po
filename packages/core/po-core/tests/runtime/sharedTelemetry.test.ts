import type { NodeTelemetryHandle, NodeTelemetryOptions } from '@agimon-ai/po-logsink/telemetry/node';
import { expect, it, vi } from 'vitest';

import { createPoTelemetry } from '../../src/exports/telemetry';

const created = vi.hoisted(() => [] as Array<{ options: NodeTelemetryOptions; handle: NodeTelemetryHandle }>);

vi.mock('@agimon-ai/po-logsink/telemetry/node', () => ({
  resolveNodeTelemetryEndpoints: async () => ({
    endpointSource: 'logsink',
    endpoint: 'http://logsink.test',
    tracesEndpoint: 'http://logsink.test/v1/traces',
    logsEndpoint: 'http://logsink.test/v1/logs',
  }),
  createNodeTelemetry: async (options: NodeTelemetryOptions) => {
    const handle = {
      backend: 'logsink',
      enabled: true,
      endpointSource: 'logsink',
      logger: { info: vi.fn() },
      runInSpan: async (_name: string, _options: unknown, callback: (span: undefined) => unknown) =>
        callback(undefined),
      flush: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
    } as unknown as NodeTelemetryHandle;
    created.push({ options, handle });
    return handle;
  },
}));

it('shares one exporter per service across sessions and frees it on the last shutdown', async () => {
  const first = createPoTelemetry({ serviceName: 'po-test', env: { AGENT_SESSION_ID: 'one' } });
  const second = createPoTelemetry({ serviceName: 'po-test', env: { AGENT_SESSION_ID: 'two' } });

  await first.recordEvent('po.test');
  await second.recordEvent('po.test');

  expect(created).toHaveLength(1);
  const [{ options, handle }] = created;
  expect(options.headers).toEqual({ 'x-agent': 'po-test' });
  const sessions = vi
    .mocked(handle.logger.info)
    .mock.calls.map(([, record]) => record?.attributes?.['agent.session.id']);
  expect(sessions).toEqual([expect.stringMatching(/^id_[0-9a-f]+$/), expect.stringMatching(/^id_[0-9a-f]+$/)]);
  expect(sessions[0]).not.toBe(sessions[1]);

  await first.shutdown();
  expect(handle.shutdown).not.toHaveBeenCalled();
  await second.shutdown();
  expect(handle.shutdown).toHaveBeenCalledTimes(1);
});
