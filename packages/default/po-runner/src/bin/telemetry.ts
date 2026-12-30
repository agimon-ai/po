import { createPoTelemetryService } from '@agimon-ai/po-logsink/telemetry/core';

/** Binary-only composition. Embedded runner services keep borrowing their host. */
export function createRunnerTelemetry(options: Parameters<typeof createPoTelemetryService>[0]) {
  return createPoTelemetryService(options, async () => {
    const [{ createNodeTelemetryHost }, { createStandaloneTelemetry, resolveNodeTelemetryEndpoints }] =
      await Promise.all([import('@agimon-ai/po-logsink'), import('@agimon-ai/po-logsink/telemetry/node')]);
    return {
      createNodeTelemetry: (telemetryOptions) =>
        createStandaloneTelemetry({
          ...telemetryOptions,
          host: telemetryOptions.host ?? createNodeTelemetryHost(),
        }),
      resolveNodeTelemetryEndpoints,
    };
  });
}
