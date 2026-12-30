import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { ObservabilityOptions } from '@agimon-ai/po-contract/observability';
import type { Effect, Scope } from 'effect';

export type { TelemetryAttributes, TelemetrySanitizer } from '@agimon-ai/po-contract/observability';

/** Explicit signal destinations admitted by the Node host. */
export type NodeObservabilityOptions = Omit<ObservabilityOptions, 'resourceAttributes'> & {
  readonly consoleLogs?: boolean;
  readonly localLogs?: Effect.Effect<Pick<PoHostTelemetryService, 'logger' | 'flush'>, never, Scope.Scope>;
};
