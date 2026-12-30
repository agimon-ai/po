import {
  createPoTelemetryService,
  createTelemetryHeaders,
  sanitizeTelemetryAttributes,
  subscribeTelemetryRecords,
} from '@agimon-ai/po-logsink/telemetry/core';
import type { NodeTelemetryHandle, NodeTelemetryHost } from '@agimon-ai/po-logsink/telemetry/node';

import type { PoTelemetry, PoTelemetryOptions, PoTelemetryRuntime, TelemetryFactory } from '../../types/telemetry';

export type {
  PoTelemetry,
  PoTelemetryAttributes,
  PoTelemetryErrorOptions,
  PoTelemetryEventLevel,
  PoTelemetryOptions,
  PoTelemetryRecord,
  PoTelemetryStatus,
  PoTraceContext,
} from '../../types/telemetry';

// Records carry the session (`agent.session.id`), so the exporter only depends on these.
const SESSION_HEADERS = new Set(['x-agent-session-id', 'x-agent-parent-session-id']);
const PIPELINE_ENV = /^(?:OTEL_|LOG_SINK_)|^(?:npm_package_version|PO_ENVIRONMENT|PO_LOG_LEVEL)$/u;
const pipelines = new Map<string, { handle: Promise<NodeTelemetryHandle>; leases: number }>();

/** One exporter pipeline per service and endpoint for the whole process; the last shutdown frees it. */
function shareNodeTelemetry(create: TelemetryFactory, createHost: () => NodeTelemetryHost): TelemetryFactory {
  return async (options) => {
    const shared = {
      ...options,
      cwd: options.resolvedEndpoints ? undefined : options.cwd,
      env: options.env && Object.fromEntries(Object.entries(options.env).filter(([key]) => PIPELINE_ENV.test(key))),
      headers:
        options.headers &&
        Object.fromEntries(Object.entries(options.headers).filter(([key]) => !SESSION_HEADERS.has(key))),
    };
    const key = JSON.stringify(shared);
    let entry = pipelines.get(key);
    if (!entry) {
      const created = { handle: create({ ...shared, host: shared.host ?? createHost() }), leases: 0 };
      created.handle.catch(() => {
        if (pipelines.get(key) === created) pipelines.delete(key);
      });
      pipelines.set(key, created);
      entry = created;
    }
    const lease = entry;
    lease.leases += 1;
    let handle: NodeTelemetryHandle;
    try {
      handle = await lease.handle;
    } catch (error) {
      lease.leases -= 1;
      throw error instanceof Error ? error : new Error('Telemetry pipeline failed to start.', { cause: error });
    }
    let released = false;
    return {
      ...handle,
      async shutdown() {
        if (released) return;
        released = true;
        lease.leases -= 1;
        if (lease.leases > 0) return;
        if (pipelines.get(key) === lease) pipelines.delete(key);
        await handle.shutdown();
      },
    };
  };
}

async function loadNodeTelemetryRuntime(): Promise<PoTelemetryRuntime> {
  const [module, hostModule] = await Promise.all([
    import('@agimon-ai/po-logsink/telemetry/node'),
    import('@agimon-ai/po-logsink'),
  ]);
  return {
    createNodeTelemetry: shareNodeTelemetry(module.createNodeTelemetry, hostModule.createNodeTelemetryHost),
    resolveNodeTelemetryEndpoints: module.resolveNodeTelemetryEndpoints,
  };
}

export function createPoTelemetry(options: PoTelemetryOptions): PoTelemetry {
  return createPoTelemetryService(options, loadNodeTelemetryRuntime);
}

export { createTelemetryHeaders, sanitizeTelemetryAttributes, subscribeTelemetryRecords };
