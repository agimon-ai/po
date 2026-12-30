import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';

import type { AutostopTelemetrySink } from '../autostopDiagnostics/type';

/** Auto-stop decisions go to the log sink; the edge build swaps in `index.edge.ts`. */
export function createAutostopTelemetry(
  environment: Record<string, string | undefined>,
  cwd?: string,
): AutostopTelemetrySink {
  return createPoTelemetry({
    serviceName: 'po-autostop',
    packageName: '@agimon-ai/po-autostop',
    env: environment,
    cwd,
    enableLogs: true,
    enableTraces: false,
  });
}
