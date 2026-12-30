import { HostTelemetry } from '@agimon-ai/po-contract';
import { isPoLogLevelEnabled, leveledLogger, ObservabilityLive } from '@agimon-ai/po-contract/observability';
import { Effect, Layer } from 'effect';

import type { NodeObservabilityOptions } from './type';

export { sanitizedLogger, sanitizedTracer } from '@agimon-ai/po-contract/observability';
export type { NodeObservabilityOptions, TelemetryAttributes, TelemetrySanitizer } from './type';

export function NodeObservabilityLive({ localLogs, ...options }: NodeObservabilityOptions) {
  if (
    localLogs !== undefined &&
    options.endpointSource === 'none' &&
    !options.logsUrl &&
    !options.tracesUrl &&
    !options.metricsUrl
  ) {
    const minimumLogLevel = options.minimumLogLevel ?? 'info';
    return Layer.effect(
      HostTelemetry,
      Effect.gen(function* () {
        const local = yield* localLogs;
        return {
          ...local,
          ...(options.consoleLogs === undefined ? {} : { consoleLogs: options.consoleLogs }),
          minimumLogLevel,
          isLevelEnabled: (level) => isPoLogLevelEnabled(level, minimumLogLevel),
          logger: leveledLogger(minimumLogLevel, local.logger),
          tracer: yield* Effect.tracer,
          endpointSource: 'none' as const,
        };
      }),
    );
  }
  const { consoleLogs, ...observabilityOptions } = options;
  const base = ObservabilityLive({
    ...observabilityOptions,
    resourceAttributes: { 'process.pid': process.pid, 'process.parent_pid': process.ppid },
  });
  if (consoleLogs === undefined) return base;
  return Layer.effect(
    HostTelemetry,
    Effect.map(HostTelemetry, (service) => ({ ...service, consoleLogs })),
  ).pipe(Layer.provide(base));
}
