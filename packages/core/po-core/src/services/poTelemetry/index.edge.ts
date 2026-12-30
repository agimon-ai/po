import {
  createPoTelemetryService,
  createTelemetryHeaders,
  sanitizeTelemetryAttributes,
  subscribeTelemetryRecords,
} from '@agimon-ai/po-logsink/telemetry/core';

import type { PoTelemetry, PoTelemetryOptions } from '../../types/telemetry';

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

// ponytail: the edge has no log-sink exporter in M1 (it is Node-only: fs, os, http, net).
// Export is switched off through the standard disable flag; records still reach observers.
// Upgrade path: an OTLP-over-fetch runtime passed as the loader here.
export function createPoTelemetry(options: PoTelemetryOptions): PoTelemetry {
  if (options.backend || (options.telemetryFactory && options.endpointResolver))
    return createPoTelemetryService(options);
  return createPoTelemetryService({ ...options, env: { ...options.env, AGENT_TELEMETRY_DISABLED: '1' } });
}

export { createTelemetryHeaders, sanitizeTelemetryAttributes, subscribeTelemetryRecords };
