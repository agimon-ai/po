/**
 * Logs Command
 *
 * CLI wrappers for the MCP analysis tools so local shell workflows can use the
 * same capabilities without going through the MCP transport.
 */

import { Command, InvalidArgumentError, Option } from 'commander';
import { Layer } from 'effect';

import {
  type Container,
  createContainer,
  LogMetricsServiceTag,
  type LogSinkHost,
  LogSinkHostTag,
  LogStorageServiceTag,
} from '../container/index.js';
import { AnalyzeAgentIssuesTool } from '../tools/AnalyzeAgentIssuesTool.js';
import { AnalyzeErrorsTool } from '../tools/AnalyzeErrorsTool.js';
import { ClearLogsTool } from '../tools/ClearLogsTool.js';
import { GetLogStatsTool } from '../tools/GetLogStatsTool.js';
import { GetServicesTool } from '../tools/GetServicesTool.js';
import { GetTraceTimelineTool } from '../tools/GetTraceTimelineTool.js';
import { SearchLogsTool } from '../tools/SearchLogsTool.js';
import type { Tool } from '../types/index.js';
import type {
  LogMetricsBucket,
  LogMetricsGroupBy,
  LogMetricsPeriod,
  LogMetricsSort,
  TokenUsageMetrics,
  ToolMetricsSort,
} from '../types/log.types.js';
import { LogLevel } from '../types/log.types.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

const VALID_LOG_LEVELS = new Set<LogLevel>(Object.values(LogLevel));
const VALID_STATS_GROUP_BY = new Set(['level', 'service', 'both', 'agent', 'workflow', 'job', 'signal'] as const);
const VALID_METRICS_GROUP_BY = new Set([
  'session',
  'workflow-run',
  'workflow-name',
  'job',
  'step',
  'agent',
  'model',
  'provider',
] as const);
const VALID_METRICS_PERIOD = new Set(['day', 'week', 'month', 'all'] as const);
const VALID_METRICS_BUCKET = new Set(['hour', 'day', 'week', 'month'] as const);
const VALID_METRICS_SORT = new Set(['last-seen', 'total-tokens', 'issues'] as const);
const VALID_TOOL_METRICS_SORT = new Set(['p90-total-tokens', 'avg-total-tokens', 'invocations'] as const);
const VALID_SIGNAL_TYPES = new Set(['log', 'span', 'all'] as const);

interface CommonLogsCommandOptions extends LogSinkCliOptions {
  dbPath?: string;
  inMemory: boolean;
  format?: 'json' | 'table';
}

interface QueryCommandOptions extends CommonLogsCommandOptions {
  level?: LogLevel[];
  traceId?: string;
  spanId?: string;
  errorType?: string;
  service?: string[];
  sessionId?: string;
  workflowRunId?: string;
  workflowName?: string;
  jobName?: string;
  startTime?: string;
  endTime?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc' | 'relevance';
  includeTotal?: boolean;
}

interface SearchCommandOptions extends QueryCommandOptions {
  mode?: 'fts' | 'semantic' | 'hybrid';
}

interface AnalyzeErrorsCommandOptions extends CommonLogsCommandOptions {
  traceId?: string;
  startTime?: string;
  endTime?: string;
  limit?: number;
}

interface StatsCommandOptions extends CommonLogsCommandOptions {
  startTime?: string;
  endTime?: string;
  groupBy?: 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal';
  signalType?: 'log' | 'span' | 'all';
}

interface MetricsCommandOptions extends CommonLogsCommandOptions {
  groupBy?: LogMetricsGroupBy;
  startTime?: string;
  endTime?: string;
  period?: LogMetricsPeriod;
  bucket?: LogMetricsBucket;
  sessionId?: string;
  workflowRunId?: string;
  workflowName?: string;
  jobName?: string;
  stepName?: string;
  agentName?: string;
  service?: string[];
  model?: string[];
  provider?: string[];
  limit?: number;
  sort?: LogMetricsSort;
  toolLimit?: number;
  toolSort?: ToolMetricsSort;
}

interface AgentIssuesCommandOptions extends CommonLogsCommandOptions {
  sessionId?: string;
  workflowRunId?: string;
  workflowName?: string;
  jobName?: string;
  service?: string[];
  startTime?: string;
  endTime?: string;
  limit?: number;
}

export interface CommandIO {
  stdout(message: string): void;
  stderr(message: string): void;
}

const defaultIO: CommandIO = {
  stdout: (message) => console.log(message),
  stderr: (message) => console.error(message),
};

function addPageOptions(command: Command) {
  return command
    .option('--offset <number>', 'Skip matching rows', parsePageInteger)
    .option('--limit <number>', 'Maximum rows (1-1000)', parsePageInteger)
    .option('--include-total', 'Compute exact matching total')
    .option('--order <order>', 'desc (default), asc, or relevance (text only)')
    .addOption(new Option('--format <format>', 'Output format').choices(['json', 'table']).default('json'));
}
function parsePageInteger(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new InvalidArgumentError('Expected a non-negative integer.');
  return Number(value);
}
function formatSearchTable(output: string) {
  const { mode, count, total, window, pagination, results, truncated } = JSON.parse(output);
  return [
    mode + ' count: ' + count + (total === undefined ? '' : ' total: ' + total),
    'window: ' + window.startTime + ' to ' + window.endTime,
    pagination
      ? 'truncated: ' +
        truncated +
        ' hasMore: ' +
        pagination.hasMore +
        ' nextOffset: ' +
        (pagination.nextOffset ?? 'none')
      : 'Pagination unavailable',
    ...results.map((row: { timestamp: string; level: string; service: string; message: string }) =>
      [row.timestamp, row.level, row.service, row.message].join('\t'),
    ),
  ].join('\n');
}
function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }

  return parsed;
}

function parseStatsGroupBy(value: string): 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal' {
  if (!VALID_STATS_GROUP_BY.has(value as 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal')) {
    throw new InvalidArgumentError(
      "Expected one of: 'level', 'service', 'both', 'agent', 'workflow', 'job', 'signal'.",
    );
  }

  return value as 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal';
}

function parseMetricsGroupBy(value: string): LogMetricsGroupBy {
  if (!VALID_METRICS_GROUP_BY.has(value as LogMetricsGroupBy)) {
    throw new InvalidArgumentError(
      "Expected one of: 'session', 'workflow-run', 'workflow-name', 'job', 'step', 'agent', 'model', 'provider'.",
    );
  }

  return value as LogMetricsGroupBy;
}

function parseMetricsPeriod(value: string): LogMetricsPeriod {
  if (!VALID_METRICS_PERIOD.has(value as LogMetricsPeriod)) {
    throw new InvalidArgumentError("Expected one of: 'day', 'week', 'month', 'all'.");
  }

  return value as LogMetricsPeriod;
}

function parseMetricsBucket(value: string): LogMetricsBucket {
  if (!VALID_METRICS_BUCKET.has(value as LogMetricsBucket)) {
    throw new InvalidArgumentError("Expected one of: 'hour', 'day', 'week', 'month'.");
  }

  return value as LogMetricsBucket;
}

function parseMetricsSort(value: string): LogMetricsSort {
  if (!VALID_METRICS_SORT.has(value as LogMetricsSort)) {
    throw new InvalidArgumentError("Expected one of: 'last-seen', 'total-tokens', 'issues'.");
  }

  return value as LogMetricsSort;
}

function parseToolMetricsSort(value: string): ToolMetricsSort {
  if (!VALID_TOOL_METRICS_SORT.has(value as ToolMetricsSort)) {
    throw new InvalidArgumentError("Expected one of: 'p90-total-tokens', 'avg-total-tokens', 'invocations'.");
  }

  return value as ToolMetricsSort;
}

function parseSignalType(value: string): 'log' | 'span' | 'all' {
  if (!VALID_SIGNAL_TYPES.has(value as 'log' | 'span' | 'all')) {
    throw new InvalidArgumentError("Expected one of: 'log', 'span', 'all'.");
  }

  return value as 'log' | 'span' | 'all';
}

function parseLogLevel(value: string, prev: LogLevel[] = []): LogLevel[] {
  if (!VALID_LOG_LEVELS.has(value as LogLevel)) {
    throw new InvalidArgumentError(
      `Invalid log level '${value}'. Expected one of: ${Array.from(VALID_LOG_LEVELS).join(', ')}`,
    );
  }

  return [...prev, value as LogLevel];
}

function getCommandTextContent(result: Awaited<ReturnType<Tool<unknown>['execute']>>): string {
  return result.content
    .map((content) => {
      if (content.type === 'text') {
        return content.text;
      }

      return JSON.stringify(content);
    })
    .join('\n');
}

function addDatabaseOptions<T extends Command>(command: T): T {
  return addLogSinkOptions(command)
    .option('--db-path <path>', 'Path to SQLite database file')
    .option('--in-memory', 'Use in-memory database', false);
}

async function withInitializedContainer<T>(
  options: CommonLogsCommandOptions,
  callback: (container: Container) => Promise<T>,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<T> {
  const dbPath = options.dbPath ?? resolveCliLogSinkInstance(options, undefined, configHost, host?.process?.env).dbPath;
  const container = createContainer(host ? Layer.succeed(LogSinkHostTag, host) : undefined);
  const logStorageService = container.get(LogStorageServiceTag);
  await logStorageService.initializeDatabase(dbPath, options.inMemory);

  try {
    return await callback(container);
  } finally {
    await logStorageService.disconnect();
  }
}

export async function executeToolCommand<TInput>(
  options: CommonLogsCommandOptions,
  createTool: (container: Container) => Tool<TInput>,
  input: TInput,
  io: CommandIO = defaultIO,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<number> {
  try {
    const result = await withInitializedContainer(
      options,
      async (container) => createTool(container).execute(input),
      host,
      configHost,
    );
    const output = getCommandTextContent(result);

    if (result.isError) {
      io.stderr(output);
      return 1;
    }

    io.stdout(options.format === 'table' ? formatSearchTable(output) : output);
    return 0;
  } catch (error) {
    io.stderr(`Error executing logs command: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function runCommand<TInput>(
  options: CommonLogsCommandOptions,
  createTool: (container: Container) => Tool<TInput>,
  input: TInput,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<void> {
  const exitCode = await executeToolCommand(options, createTool, input, defaultIO, host, configHost);
  if (exitCode !== 0) {
    host?.process?.exit(exitCode);
  }
}

function withRequestCacheRates<T extends TokenUsageMetrics>(usage: T) {
  const { requestCache } = usage;
  if (!requestCache) return usage;
  const percent = (part: number, total: number) => (total > 0 ? Number(((part / total) * 100).toFixed(2)) : null);
  return {
    ...usage,
    requestCache: {
      ...requestCache,
      cachedInputTokenPercent: percent(requestCache.cachedInputTokens, requestCache.totalPromptTokens),
      requestsWithCacheHitPercent: percent(requestCache.hitRequests, requestCache.measuredRequests),
    },
  };
}

async function runMetricsCommand(
  options: MetricsCommandOptions,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<void> {
  try {
    const report = await withInitializedContainer(
      options,
      async (container) => {
        const metricsService = container.get(LogMetricsServiceTag);
        return metricsService.getMetrics(
          {
            sessionId: options.sessionId,
            workflowRunId: options.workflowRunId,
            workflowName: options.workflowName,
            jobName: options.jobName,
            stepName: options.stepName,
            agentName: options.agentName,
            service: options.service,
            model: options.model,
            provider: options.provider,
            startTime: options.startTime ? new Date(options.startTime) : undefined,
            endTime: options.endTime ? new Date(options.endTime) : undefined,
          },
          {
            groupBy: options.groupBy,
            sort: options.sort,
            toolSort: options.toolSort,
            limit: options.limit,
            toolLimit: options.toolLimit,
            period: options.period,
            bucket: options.bucket,
          },
        );
      },
      host,
      configHost,
    );

    defaultIO.stdout(
      JSON.stringify(
        {
          ...report,
          totals: withRequestCacheRates(report.totals),
          groups: report.groups.map(withRequestCacheRates),
          timeline: report.timeline.map(withRequestCacheRates),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    defaultIO.stderr(`Error executing metrics command: ${error instanceof Error ? error.message : String(error)}`);
    host?.process?.exit(1);
  }
}

function buildTimeRange(startTime?: string, endTime?: string): { start: string; end: string } | undefined {
  if (!startTime && !endTime) {
    return undefined;
  }

  if (!startTime || !endTime) {
    throw new InvalidArgumentError('Provide both --start-time and --end-time together.');
  }

  return {
    start: startTime,
    end: endTime,
  };
}

export function createLogsCommand(host?: LogSinkHost, configHost?: LogSinkConfigHost): Command {
  const logsCommand = new Command('logs').description('Run log analysis commands that mirror MCP tool capabilities');
  const run = <TInput>(
    options: CommonLogsCommandOptions,
    createTool: (container: Container) => Tool<TInput>,
    input: TInput,
  ) => runCommand(options, createTool, input, host, configHost);

  const queryCommand = addDatabaseOptions(
    addPageOptions(new Command('query'))
      .alias('query-logs')
      .description('Query and filter log entries by level, trace ID, service, or time range')
      .option('--level <level...>', 'Log level(s) to filter by', parseLogLevel)
      .option('--trace-id <traceId>', 'Trace ID to filter by')
      .option('--span-id <spanId>', 'Span ID to filter by')
      .option('--error-type <errorType>', 'Error type to filter by')
      .option('--service <service...>', 'Service name(s) to filter by')
      .option('--session-id <sessionId>', 'Agent session id to filter by')
      .option('--workflow-run-id <workflowRunId>', 'Workflow run id to filter by')
      .option('--workflow-name <workflowName>', 'Workflow name to filter by (all runs of a workflow type)')
      .option('--job-name <jobName>', 'Workflow job name to filter by')
      .option('--start-time <iso8601>', 'Start time for log range (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for log range (ISO 8601)')
      .action(async (options: QueryCommandOptions) => {
        await run(options, (container) => new SearchLogsTool(container), {
          level: options.level,
          traceId: options.traceId,
          spanId: options.spanId,
          errorType: options.errorType,
          service: options.service,
          sessionId: options.sessionId,
          workflowRunId: options.workflowRunId,
          workflowName: options.workflowName,
          jobName: options.jobName,
          startTime: options.startTime,
          endTime: options.endTime,
          limit: options.limit,
          offset: options.offset,
          order: options.order,
          includeTotal: options.includeTotal,
        });
      }),
  );

  const searchCommand = addDatabaseOptions(
    addPageOptions(new Command('search'))
      .alias('search-logs')
      .description('Search or filter log entries with optional full-text search')
      .argument('[search-query]', 'Optional FTS5 search query')
      .option('--mode <mode>', 'Search strategy: fts, semantic, or hybrid', 'fts')
      .option('--service <service...>', 'Service name(s) to filter by')
      .option('--level <level...>', 'Log level(s) to filter by', parseLogLevel)
      .option('--trace-id <traceId>', 'Trace ID to filter by')
      .option('--span-id <spanId>', 'Span ID to filter by')
      .option('--error-type <errorType>', 'Error type to filter by')
      .option('--session-id <sessionId>', 'Agent session id to filter by')
      .option('--workflow-run-id <workflowRunId>', 'Workflow run id to filter by')
      .option('--workflow-name <workflowName>', 'Workflow name to filter by (all runs of a workflow type)')
      .option('--job-name <jobName>', 'Workflow job name to filter by')
      .option('--start-time <iso8601>', 'Start time for log range (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for log range (ISO 8601)')
      .action(async (searchQuery: string | undefined, options: SearchCommandOptions) => {
        await run(options, (container) => new SearchLogsTool(container), {
          searchQuery,
          mode: options.mode,
          service: options.service,
          level: options.level,
          traceId: options.traceId,
          spanId: options.spanId,
          errorType: options.errorType,
          sessionId: options.sessionId,
          workflowRunId: options.workflowRunId,
          workflowName: options.workflowName,
          jobName: options.jobName,
          startTime: options.startTime,
          endTime: options.endTime,
          limit: options.limit,
          offset: options.offset,
          order: options.order,
          includeTotal: options.includeTotal,
        });
      }),
  );

  const traceCommand = addDatabaseOptions(
    new Command('trace')
      .alias('get-trace-timeline')
      .description('Get the complete trace timeline for a trace ID')
      .argument('<trace-id>', 'Trace ID to inspect')
      .action(async (traceId: string, options: CommonLogsCommandOptions) => {
        await run(options, (container) => new GetTraceTimelineTool(container), { traceId });
      }),
  );

  const analyzeErrorsCommand = addDatabaseOptions(
    new Command('analyze-errors')
      .alias('errors')
      .description('Analyze error patterns and group similar errors')
      .option('--trace-id <traceId>', 'Optional trace ID to scope the analysis')
      .option('--start-time <iso8601>', 'Start time for error analysis (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for error analysis (ISO 8601)')
      .option('--limit <number>', 'Maximum number of error entries to analyze', parsePositiveInteger)
      .action(async function (this: Command, options: AnalyzeErrorsCommandOptions) {
        let timeRange: ReturnType<typeof buildTimeRange>;
        try {
          timeRange = buildTimeRange(options.startTime, options.endTime);
        } catch (error) {
          this.error(error instanceof Error ? error.message : String(error));
        }
        await run(options, (container) => new AnalyzeErrorsTool(container), {
          traceId: options.traceId,
          timeRange,
          limit: options.limit,
        });
      }),
  );

  const agentIssuesCommand = addDatabaseOptions(
    new Command('agent-issues')
      .alias('agent-problems')
      .description('Detect and aggregate agent-run problems (tool failures, API errors/refusals, retries, rejections)')
      .option('--session-id <sessionId>', 'Agent session id to scope by')
      .option('--workflow-run-id <workflowRunId>', 'Workflow run id to scope by')
      .option('--workflow-name <workflowName>', 'Workflow name to scope by')
      .option('--job-name <jobName>', 'Workflow job name to scope by')
      .option('--service <service...>', 'Agent/service name(s) to scope by')
      .option('--start-time <iso8601>', 'Start time for the analysis window (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for the analysis window (ISO 8601)')
      .option('--limit <number>', 'Maximum number of issue samples to return', parsePositiveInteger)
      .action(async (options: AgentIssuesCommandOptions) => {
        await run(options, (container) => new AnalyzeAgentIssuesTool(container), {
          sessionId: options.sessionId,
          workflowRunId: options.workflowRunId,
          workflowName: options.workflowName,
          jobName: options.jobName,
          service: options.service,
          startTime: options.startTime,
          endTime: options.endTime,
          limit: options.limit,
        });
      }),
  );

  const statsCommand = addDatabaseOptions(
    new Command('stats')
      .alias('get-log-stats')
      .description('Get aggregated log statistics grouped by level, service, agent, workflow, job, or signal')
      .option('--start-time <iso8601>', 'Start time for statistics (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for statistics (ISO 8601)')
      .option(
        '--group-by <groupBy>',
        'Group statistics by level, service, both, agent, workflow, job, or signal',
        parseStatsGroupBy,
      )
      .option('--signal-type <signalType>', 'Count log records, span records, or all signals', parseSignalType)
      .action(async (options: StatsCommandOptions) => {
        await run(options, (container) => new GetLogStatsTool(container), {
          startTime: options.startTime,
          endTime: options.endTime,
          groupBy: options.groupBy,
          signalType: options.signalType,
        });
      }),
  );

  const metricsCommand = addDatabaseOptions(
    new Command('metrics')
      .description('Get workflow, token, failure, and per-tool consumption metrics')
      .option(
        '--group-by <groupBy>',
        'Group metrics by session, workflow-run, workflow-name, job, step, agent, model, or provider',
        parseMetricsGroupBy,
      )
      .option('--start-time <iso8601>', 'Start time for metrics (ISO 8601)')
      .option('--end-time <iso8601>', 'End time for metrics (ISO 8601)')
      .option(
        '--period <period>',
        'Rolling lookback window: day, week, month, or all (ignored when --start-time is given)',
        parseMetricsPeriod,
      )
      .option('--bucket <bucket>', 'Timeline bucket width: hour, day, week, or month', parseMetricsBucket)
      .option('--session-id <sessionId>', 'Agent session id to scope by')
      .option('--workflow-run-id <workflowRunId>', 'Workflow run id to scope by')
      .option('--workflow-name <workflowName>', 'Workflow name to scope by')
      .option('--job-name <jobName>', 'Workflow job name to scope by')
      .option('--step-name <stepName>', 'Workflow step name to scope by')
      .option('--agent-name <agentName>', 'Agent name to scope by')
      .option('--service <service...>', 'Service name(s) to scope by')
      .option('--model <model...>', 'Model name(s) to scope by')
      .option('--provider <provider...>', 'Provider name(s) to scope by')
      .option('--limit <number>', 'Maximum number of workflow metric rows to return', parsePositiveInteger)
      .option('--sort <sort>', 'Sort workflow rows by last-seen, total-tokens, or issues', parseMetricsSort)
      .option('--tool-limit <number>', 'Maximum number of tool metric rows to return', parsePositiveInteger)
      .option(
        '--tool-sort <sort>',
        'Sort tool rows by p90-total-tokens, avg-total-tokens, or invocations',
        parseToolMetricsSort,
      )
      .action(async (options: MetricsCommandOptions) => {
        await runMetricsCommand(options, host, configHost);
      }),
  );

  const servicesCommand = addDatabaseOptions(
    new Command('services')
      .alias('get-services')
      .description('Get the list of unique services present in the log database')
      .action(async (options: CommonLogsCommandOptions) => {
        await run(options, (container) => new GetServicesTool(container), {});
      }),
  );

  const clearCommand = addDatabaseOptions(
    new Command('clear')
      .alias('clear-logs')
      .description('Clear all logs from the database')
      .action(async (options: CommonLogsCommandOptions) => {
        await run(options, (container) => new ClearLogsTool(container), {});
      }),
  );

  return logsCommand
    .addCommand(queryCommand)
    .addCommand(searchCommand)
    .addCommand(traceCommand)
    .addCommand(analyzeErrorsCommand)
    .addCommand(agentIssuesCommand)
    .addCommand(statsCommand)
    .addCommand(metricsCommand)
    .addCommand(servicesCommand)
    .addCommand(clearCommand);
}

export const logsCommand = createLogsCommand();
