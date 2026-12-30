/**
 * po-logsink - Public API
 *
 * DESIGN PATTERNS:
 * - Barrel export pattern for clean public API
 * - Named exports only (no default exports)
 * - Organized by module type (server, types, transports)
 *
 * CODING STANDARDS:
 * - Export only public-facing interfaces and classes
 * - Group related exports with comments
 * - Use explicit named exports (no wildcard exports)
 * - Keep in sync with module structure
 *
 * AVOID:
 * - Default exports (use named exports)
 * - Wildcard exports (be explicit)
 * - Exporting internal implementation details
 * - Mixing CLI and library concerns
 */

import type { Server } from '@modelcontextprotocol/server';

import { createNodeLogSinkConfigHost, createNodeStdioTransportHost } from './bin/nodeHost.js';
import { nodeQueryPath } from './bin/workerHost.js';
import {
  StdioTransportHandler as StdioTransportHandlerWithHost,
  type ServeStdioFn,
  type StdioServerHandle,
  type StdioTransportHost,
} from './transports/stdio.js';
import {
  resolveLogSinkInstance as resolveLogSinkInstanceWithHost,
  type ResolvedLogSinkInstance,
  type ResolveLogSinkInstanceOptions,
} from './utils/logSinkConfig.js';
import {
  resolveGlobalLogSinkPort as resolveGlobalLogSinkPortWithPath,
  resolveLogSinkPort as resolveLogSinkPortWithHost,
  type LogSinkPath,
  type LogSinkPortResult,
  type ResolveGlobalLogSinkPortOptions,
  type ResolveLogSinkPortOptions,
} from './utils/resolveLogSinkPort.js';

const nodeLogSinkPath: LogSinkPath = {
  resolve: (...segments) => createNodeLogSinkConfigHost().path.resolve(...segments),
  join: nodeQueryPath.join,
  isAbsolute: nodeQueryPath.isAbsolute,
};

// Server
export { createServer } from './server/index.js';
// Transports
export class StdioTransportHandler extends StdioTransportHandlerWithHost {
  constructor(server: Server | (() => Server), host: StdioTransportHost = createNodeStdioTransportHost()) {
    super(server, host);
  }
}
export type { ServeStdioFn, StdioServerHandle, StdioTransportHost };
// Telemetry
export { createPiTelemetryExtension } from './extensions/piTelemetry.js';
export type { PiTelemetryExtensionOptions } from './extensions/piTelemetry.js';
export {
  createNodeTelemetry,
  getLogSinkOtelEndpoint,
  log,
  resolveNodeTelemetryEndpoints,
  SpanKind,
  SpanStatusCode,
  trace,
} from './telemetry/node.js';
export type {
  NodeTelemetryBackend,
  NodeTelemetryEndpointSource,
  NodeTelemetryFs,
  NodeTelemetryHandle,
  NodeTelemetryHost,
  NodeTelemetryLogOptions,
  NodeTelemetryLogger,
  NodeTelemetryOptions,
  NodeTelemetryPath,
  NodeTelemetrySpanOptions,
  ResolvedNodeTelemetryEndpoints,
  TelemetryLevel,
} from './telemetry/node.js';
// Metrics - programmatic access for dashboards and TUI overlays
export {
  createAsyncLogMetricsReader,
  createLogMetricsReader,
  readLogMetrics,
  readLogMetricsAsync,
} from './api/metrics.js';
export type {
  AsyncLogMetricsReader,
  AsyncLogMetricsReaderOptions,
  LogMetricsQueryOptions,
  LogMetricsReader,
  LogMetricsReaderOptions,
} from './api/metrics.js';
// Read-only investigation API. Contracts also have a host-neutral subpath.
export {
  createAsyncLogQueryReader,
  createLogQueryReader,
  resolveGlobalLogQueryDbPath,
  resolveLogStoreId,
} from './api/queries.js';
export { LogQueryError } from './dataTypes/LogQueryError.js';
export type { AsyncLogQueryReaderOptions, LogQueryReader } from './api/queries.js';
export { LOG_QUERY_INPUT_SCHEMAS, parseLogQueryInput } from './api/queryContracts.js';
export type { LogQueryInputs, LogQueryJson, LogQueryMethod, LogQueryResults } from './api/queryContracts.js';
export { LOG_SINK_GLOBAL_DB_PATH } from './bin/nodeHost.js';
export { createNodeTelemetryHost } from './bin/telemetryHost.js';
export function resolveLogSinkInstance(options: ResolveLogSinkInstanceOptions = {}): ResolvedLogSinkInstance {
  return resolveLogSinkInstanceWithHost({
    ...options,
    host: options.host ?? createNodeLogSinkConfigHost(),
  });
}
export type {
  LogSinkConfigHost,
  ResolvedLogSinkInstance,
  ResolveLogSinkInstanceOptions,
} from './utils/logSinkConfig.js';
// Types
export type {
  AgentIssue,
  AgentIssueCategory,
  AgentIssueFilters,
  AgentIssuesReport,
  LogAggregation,
  LogEntry,
  LogLevel,
  LogMetricGroupRow,
  LogMetricsBucket,
  LogMetricsFilters,
  LogMetricsGroupBy,
  LogMetricsPeriod,
  LogMetricsReport,
  LogMetricsSort,
  LogMetricsTimelineBucket,
  LogQueryPage,
  NewLogEntry,
  QueryFilters,
  SearchOptions,
  TokenDistributionMetrics,
  TokenUsageMetrics,
  Tool,
  ToolDefinition,
  ToolMetricRow,
  ToolMetricsSort,
  ToolTokenAttribution,
  TraceTimelineEntry,
  TransportConfig,
  TransportHandler,
  TransportMode,
  UsageCoverage,
  UsageItem,
  UsageItemType,
  UsageOrder,
  UsageReport,
  UsageSort,
  UsageTotals,
} from './types/index.js';

// Tools - Add tool exports here as you create them
// Example: export { MyTool } from './tools/MyTool.js';

// Services - Add service exports here as you create them
// Example: export { MyService } from './services/MyService.js';

// Prompts - Add prompt exports here as you create them
// Example: export { MyPrompt } from './prompts/MyPrompt.js';

// Utils
export { clearLogSinkPortCache } from './utils/resolveLogSinkPort.js';
export function resolveLogSinkPort(options: ResolveLogSinkPortOptions = {}): Promise<LogSinkPortResult | undefined> {
  const host = options.host ?? createNodeLogSinkConfigHost();
  return resolveLogSinkPortWithHost({
    ...options,
    env: options.env ?? host.env,
    host,
    path: options.path ?? nodeLogSinkPath,
  });
}
export function resolveGlobalLogSinkPort(
  options: ResolveGlobalLogSinkPortOptions,
): Promise<LogSinkPortResult | undefined> {
  return resolveGlobalLogSinkPortWithPath({
    ...options,
    path: options.path ?? nodeLogSinkPath,
  });
}
export async function resolveLogSinkOtelEndpoint(options: ResolveLogSinkPortOptions = {}): Promise<string | undefined> {
  const result = await resolveLogSinkPort(options);
  return result?.endpoint;
}
export type {
  LogSinkPath,
  LogSinkPortResult,
  ResolveGlobalLogSinkPortOptions,
  ResolveLogSinkPortOptions,
} from './utils/resolveLogSinkPort.js';
