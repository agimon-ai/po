import { Effect, Exit, Scope } from 'effect';
import { onTestFinished } from 'vitest';

import { createMetricsForwarder as forwarder } from '../../src/services/metricsForwarder';
import { createServerTelemetry as telemetry } from '../../src/services/serverTelemetry';

function scoped<A>(program: Effect.Effect<A, never, Scope.Scope>): A {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return Effect.runSync(Scope.provide(program, scope));
}
export const createMetricsForwarder = (...args: Parameters<typeof forwarder>) => scoped(forwarder(...args));
export const createServerTelemetry = (...args: Parameters<typeof telemetry>) => scoped(telemetry(...args));
