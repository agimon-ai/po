import { HostTelemetry } from '@agimon-ai/po-contract';
import { ObservabilityLive } from '@agimon-ai/po-contract/observability';
import { Context, Duration, Effect, Exit, Layer, Option } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { EdgeEventFailure } from '../dataTypes/eventTelemetryErrors';
import { type EdgeLogBindings, resolveEdgeLogLevel } from './edgeLogger';

type EventKind = 'fetch' | 'alarm' | 'rpc' | 'websocket';
type EdgeService = 'worker' | 'session' | 'owner' | 'identity' | 'network' | 'workspace' | 'gateway' | 'spreadsheet';

export interface EdgeTelemetryBindings extends EdgeLogBindings {
  readonly PO_OTLP_TRACES_URL?: string;
}

const FLUSH_TIMEOUT_MS = 250;
// The counter carries no promises or I/O across events. Drop under load rather than queue dispatches.
let activeDrains = 0;

type EventContext = { waitUntil(promise: Promise<unknown>): void };

function traceUrl(env: EdgeTelemetryBindings): string | undefined {
  if (typeof env.PO_OTLP_TRACES_URL !== 'string' || env.PO_OTLP_TRACES_URL.length > 2048) return;
  if (!URL.canParse(env.PO_OTLP_TRACES_URL)) return;
  const url = new URL(env.PO_OTLP_TRACES_URL);
  // Plain HTTP is for the loopback workerd proof only. Never accept embedded credentials.
  if (url.username || url.password || url.search || url.hash) return;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) return url.href;
  return undefined;
}

/** Dispatch-scoped OTLP ownership. A flush never joins an exporter worker or a promise started by another event. */
export function edgeEvent<A>(
  env: EdgeTelemetryBindings,
  ctx: EventContext | undefined,
  service: EdgeService,
  kind: EventKind,
  work: () => Promise<A>,
): Promise<A> {
  const url = ctx && traceUrl(env);
  if (!ctx || !url) return work();
  const start = Date.now();
  return (async () => {
    let failed = true;
    try {
      const result = await work();
      failed = result instanceof Response && result.status >= 500;
      return result;
    } finally {
      record(ctx, url, service, kind, start, failed, env);
    }
  })();
}

/** Non-hibernating socket callbacks have a synchronous ABI; preserve delivery and exception timing. */
export function edgeSocketCallback(
  env: EdgeTelemetryBindings,
  ctx: EventContext,
  service: EdgeService,
  work: () => void,
): void {
  const url = traceUrl(env);
  if (!url) return work();
  const start = Date.now();
  let failed = true;
  try {
    work();
    failed = false;
  } finally {
    record(ctx, url, service, 'websocket', start, failed, env);
  }
}

function record(
  ctx: EventContext,
  url: string,
  service: EdgeService,
  kind: EventKind,
  start: number,
  failed: boolean,
  env: EdgeTelemetryBindings,
): void {
  if (activeDrains >= 16) return;
  const end = Date.now();
  const exportEvent = Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        ObservabilityLive({
          endpointSource: 'env',
          tracesUrl: url,
          serviceName: `po-edge-${service}`,
          minimumLogLevel: resolveEdgeLogLevel(env),
          exportInterval: Duration.infinity,
          maxQueueSize: 8,
          // The exporter starts a worker at equality, so the threshold must be strictly above capacity.
          maxBatchSize: 9,
          flushTimeout: FLUSH_TIMEOUT_MS,
          sanitize: { attributes: () => ({}), error: () => ({ 'error.type': 'EdgeEventFailure' }) },
        }),
      );
      const host = Context.get(services, HostTelemetry);
      const span = host.tracer.span({
        name: `po.edge.${kind}`,
        root: true,
        sampled: true,
        parent: Option.none(),
        annotations: Context.empty(),
        links: [],
        startTime: BigInt(start) * 1_000_000n,
        kind: kind === 'fetch' || kind === 'rpc' ? 'server' : 'internal',
      });
      span.end(BigInt(end) * 1_000_000n, failed ? Exit.fail(new EdgeEventFailure()) : Exit.void);
      // HostTelemetry.flush already bounds the flusher wait with Effect.timeoutOption. The same bound caps disposal.
      yield* Effect.promise(() => host.flush());
    }),
  ).pipe(
    Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
      const deadline = AbortSignal.timeout(FLUSH_TIMEOUT_MS);
      // Flush times out its waiter, not the exporter's worker. Bound the HTTP request itself too.
      return fetch(input, {
        ...init,
        redirect: 'manual',
        signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      });
    }),
  );
  activeDrains++;
  const pending = Effect.runPromise(exportEvent)
    .catch(() => undefined)
    .finally(() => {
      activeDrains--;
    });
  try {
    // Neither exporter defects nor an event that already lost its context may replace the business result.
    ctx.waitUntil(pending);
  } catch {
    // No retry. The run above is bounded and caught even if waitUntil refused it.
  }
}
