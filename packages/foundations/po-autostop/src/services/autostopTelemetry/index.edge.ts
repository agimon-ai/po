import type { AutostopTelemetrySink } from '../autostopDiagnostics/type';

/**
 * Telemetry sockets are off on the edge in M1, so decisions are not delivered anywhere. Diagnostics
 * already treat delivery as best effort and ignore its failures, so nothing waits on this effect.
 */
export function createAutostopTelemetry(
  _environment: Record<string, string | undefined>,
  _cwd?: string,
): AutostopTelemetrySink {
  return { recordEvent: async () => undefined, shutdown: async () => undefined };
}
