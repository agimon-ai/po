import { Effect } from 'effect';

import { runWithHostTelemetry } from '../hostTelemetry';

/** Telemetry is diagnostic and must never interrupt the server's critical path. */
export function observe(operation: Promise<unknown>, onNotice?: (message: string) => void): void {
  void operation.catch((error: unknown) =>
    reportTelemetryFailure(error instanceof Error ? error.message : String(error), onNotice),
  );
}

export function reportTelemetryFailure(message: string, onNotice?: (message: string) => void): void {
  const text = `telemetry failed: ${message}`;
  if (onNotice) onNotice(text);
  else runWithHostTelemetry(undefined, Effect.logWarning(text));
}
