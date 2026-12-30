/**
 * Effect Composition Root
 *
 * Central service wiring for po-logsink.
 * Every service is built once per container so all consumers share the same
 * LogStorageService instance (and therefore the same database connection).
 *
 * DESIGN PATTERNS:
 * - Plain constructor injection
 * - Effect Context.Service tags + Layer + ManagedRuntime as composition root
 *
 * AVOID:
 * - Hardcoding service instantiation at call sites
 * - Creating multiple containers for one process
 */

import { Context, Effect, Layer, ManagedRuntime, Option } from 'effect';

import { type EmbeddingHost, EmbeddingService } from '../services/EmbeddingService.js';
import {
  type HostProcessSample,
  HostProcessSamplerService,
  parsePsOutput,
  PS_ARGUMENTS,
} from '../services/HostProcessSamplerService.js';
import { HttpServerHealthCheck } from '../services/HttpServerHealthCheck.js';
import { HttpServerManager, type HttpServerManagerHost } from '../services/HttpServerManager.js';
import { LogMetricsService } from '../services/LogMetricsService.js';
import { LogQueryService } from '../services/LogQueryService.js';
import { LogRetentionService } from '../services/LogRetentionService.js';
import { LogSearchService } from '../services/LogSearchService.js';
import { type LogStorageHost, LogStorageService } from '../services/LogStorageService.js';
import { MetricPointService } from '../services/MetricPointService.js';
import { SemanticSearchService } from '../services/SemanticSearchService.js';
import type { NodeTelemetryHost } from '../telemetry/node.js';
import type { StdioTransportHost } from '../transports/stdio.js';
import { isEmbeddingsEnabled } from '../utils/env.js';
import { createLogSinkLogger } from '../utils/logger.js';
export interface LogSinkPath {
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  isAbsolute(filePath: string): boolean;
}

export interface LogSinkProcessHost {
  readonly argv: readonly string[];
  readonly pid: number;
  readonly env: Record<string, string | undefined>;
  readonly exit: (code: number) => never | void;
  readonly onSignal: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  readonly onStdinEvent: (event: 'end' | 'close', listener: () => void) => void;
}

export interface LogSinkHost {
  readonly listProcesses: (
    parsePsOutput: (stdout: string) => HostProcessSample[],
    args: readonly string[],
  ) => Promise<HostProcessSample[]>;
  readonly hostName: () => string;
  readonly statFile: (filePath: string) => Promise<{ size: number }>;
  readonly path: LogSinkPath;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly embeddings?: EmbeddingHost;
  readonly httpServer?: HttpServerManagerHost;
  readonly storage?: LogStorageHost;
  readonly process?: LogSinkProcessHost;
  readonly stdio?: StdioTransportHost;
  readonly telemetry?: NodeTelemetryHost;
}
export const LogSinkHostTag = Context.Service<LogSinkHost>('po-logsink/LogSinkHost');

export const LogStorageServiceTag = Context.Service<LogStorageService>('po-logsink/LogStorageService');
export const EmbeddingServiceTag = Context.Service<EmbeddingService>('po-logsink/EmbeddingService');
export const LogQueryServiceTag = Context.Service<LogQueryService>('po-logsink/LogQueryService');
export const LogMetricsServiceTag = Context.Service<LogMetricsService>('po-logsink/LogMetricsService');
export const MetricPointServiceTag = Context.Service<MetricPointService>('po-logsink/MetricPointService');
export const HostProcessSamplerServiceTag = Context.Service<HostProcessSamplerService>(
  'po-logsink/HostProcessSamplerService',
);
export const LogSearchServiceTag = Context.Service<LogSearchService>('po-logsink/LogSearchService');
export const SemanticSearchServiceTag = Context.Service<SemanticSearchService>('po-logsink/SemanticSearchService');
export const LogRetentionServiceTag = Context.Service<LogRetentionService>('po-logsink/LogRetentionService');
export const HttpServerHealthCheckTag = Context.Service<HttpServerHealthCheck>('po-logsink/HttpServerHealthCheck');
export const HttpServerManagerTag = Context.Service<HttpServerManager>('po-logsink/HttpServerManager');

const withStorage = <S>(make: (storage: LogStorageService) => S) => Effect.map(LogStorageServiceTag, make);

const baseLayer = Layer.mergeAll(
  Layer.effect(
    LogStorageServiceTag,
    Effect.gen(function* () {
      const host = yield* Effect.serviceOption(LogSinkHostTag);
      if (Option.isSome(host) && host.value.storage) {
        const logger = createLogSinkLogger({
          env: host.value.env,
          writeStderr: host.value.telemetry?.writeStderr,
        });
        return new LogStorageService({
          ...host.value.storage,
          logger: host.value.storage.logger ?? logger,
        });
      }
      return Option.isSome(host) ? new LogStorageService(host.value.storage) : new LogStorageService();
    }),
  ),
  Layer.sync(HttpServerHealthCheckTag, () => new HttpServerHealthCheck()),
);

const storageDependentLayer = Layer.mergeAll(
  Layer.effect(
    EmbeddingServiceTag,
    Effect.gen(function* () {
      const storage = yield* LogStorageServiceTag;
      const host = yield* Effect.serviceOption(LogSinkHostTag);
      if (Option.isSome(host) && host.value.embeddings) {
        return new EmbeddingService(storage, {
          ...host.value.embeddings,
          env: host.value.embeddings.env ?? host.value.env,
        });
      }
      return new EmbeddingService(storage);
    }),
  ),
  Layer.effect(
    LogQueryServiceTag,
    withStorage((s) => new LogQueryService(s)),
  ),
  Layer.effect(
    LogMetricsServiceTag,
    withStorage((s) => new LogMetricsService(s)),
  ),
  Layer.effect(
    MetricPointServiceTag,
    withStorage((s) => new MetricPointService(s)),
  ),
  Layer.effect(
    LogSearchServiceTag,
    withStorage((s) => new LogSearchService(s)),
  ),
  Layer.effect(
    LogRetentionServiceTag,
    withStorage((s) => new LogRetentionService(s)),
  ),
  Layer.effect(
    HttpServerManagerTag,
    Effect.gen(function* () {
      const healthCheck = yield* HttpServerHealthCheckTag;
      const host = yield* Effect.serviceOption(LogSinkHostTag);
      return Option.isSome(host)
        ? new HttpServerManager(healthCheck, undefined, undefined, host.value.httpServer)
        : new HttpServerManager(healthCheck);
    }),
  ),
).pipe(Layer.provideMerge(baseLayer));

/** All po-logsink services, each built once per layer build. */
export const ServicesLayer = Layer.mergeAll(
  Layer.effect(
    SemanticSearchServiceTag,
    Effect.gen(function* () {
      const host = yield* Effect.serviceOption(LogSinkHostTag);
      const logger = Option.isSome(host)
        ? createLogSinkLogger({
            env: host.value.env,
            writeStderr: host.value.telemetry?.writeStderr,
          })
        : undefined;
      return new SemanticSearchService(
        yield* LogStorageServiceTag,
        yield* LogSearchServiceTag,
        yield* EmbeddingServiceTag,
        logger,
      );
    }),
  ),
  Layer.effect(
    HostProcessSamplerServiceTag,
    Effect.gen(function* () {
      const m = yield* MetricPointServiceTag;
      const host = yield* Effect.serviceOption(LogSinkHostTag);
      return Option.isSome(host)
        ? new HostProcessSamplerService(m, {
            listProcesses: () => host.value.listProcesses(parsePsOutput, PS_ARGUMENTS),
            hostName: host.value.hostName(),
            logger: createLogSinkLogger({
              env: host.value.env,
              writeStderr: host.value.telemetry?.writeStderr,
            }),
          })
        : new HostProcessSamplerService(m);
    }),
  ),
).pipe(Layer.provideMerge(storageDependentLayer));

/** Minimal service lookup surface handed to tools, routers and commands. */
export interface Container {
  get<I, S>(tag: Context.Key<I, S>): S;
}

/**
 * Build the services runtime and return a lookup over its context.
 *
 * @returns Container resolving services from the shared runtime context
 */
export function createContainer(hostLayer?: Layer.Layer<LogSinkHost>): Container {
  const layer = hostLayer ? ServicesLayer.pipe(Layer.provideMerge(hostLayer)) : ServicesLayer;
  const runtime = ManagedRuntime.make(layer);
  const context = runtime.runSync(runtime.contextEffect);
  const container: Container = { get: (tag) => Context.get(context as Context.Context<unknown>, tag as never) };
  const host = Context.getOption(
    context as Context.Context<unknown>,
    LogSinkHostTag as never,
  ) as Option.Option<LogSinkHost>;
  const hostEnv = Option.isSome(host) ? (host.value.env ?? host.value.embeddings?.env) : undefined;
  if (isEmbeddingsEnabled(hostEnv)) {
    const embeddingService = container.get(EmbeddingServiceTag);
    container.get(LogStorageServiceTag).setEmbeddingWriter((logs) => embeddingService.indexLogs(logs));
  }
  return container;
}
