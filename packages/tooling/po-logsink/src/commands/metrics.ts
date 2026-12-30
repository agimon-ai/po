/**
 * `po-logsink metrics` , read the process and runtime time series.
 *
 * DESIGN PATTERNS:
 * - Commander subcommand group, one pre-built Command per file
 * - Injectable IO so tests assert on output instead of stdout
 *
 * CODING STANDARDS:
 * - JSON by default, matching `logs metrics`, with an opt-in table for humans
 * - Every query is bounded by a window
 *
 * AVOID:
 * - Overloading `logs metrics`, which serves the token-usage report the
 *   Po log overlay depends on
 */

import { Command, InvalidArgumentError } from 'commander';
import { Layer } from 'effect';

import {
  type Container,
  createContainer,
  type LogSinkHost,
  LogSinkHostTag,
  LogStorageServiceTag,
  MetricPointServiceTag,
} from '../container/index.js';
import { METRIC_CPU_PERCENT, METRIC_RSS_BYTES } from '../services/HostProcessSamplerService.js';
import type { MetricSummaryRow } from '../services/MetricPointService.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import type { CommandIO } from './logs.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

const DEFAULT_WINDOW = '5m';
const DEFAULT_TOP = 20;
const BYTES_PER_MEGABYTE = 1024 * 1024;
const PROCESS_METRICS = [METRIC_CPU_PERCENT, METRIC_RSS_BYTES];
const WINDOW_PATTERN = /^(\d+)([smhd])$/;
const WINDOW_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export interface MetricsCommandOptions extends LogSinkCliOptions {
  dbPath?: string;
  inMemory?: boolean;
  window: number;
  top: number;
  metric?: string[];
  service?: string[];
  format: 'json' | 'table';
}

const defaultIO: CommandIO = {
  stdout: (message) => console.log(message),
  stderr: (message) => console.error(message),
};

/** Accepts `30s`, `5m`, `2h`, `1d` and returns milliseconds. */
export function parseWindow(value: string): number {
  const match = WINDOW_PATTERN.exec(value.trim());
  const unitMs = match?.[2] ? WINDOW_UNIT_MS[match[2]] : undefined;
  if (!match?.[1] || unitMs === undefined) {
    throw new InvalidArgumentError("Expected a duration like '30s', '5m', '2h' or '1d'.");
  }

  const amount = Number.parseInt(match[1], 10);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new InvalidArgumentError('Expected a positive duration.');
  }

  return amount * unitMs;
}

function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }

  return parsed;
}

function parseFormat(value: string): 'json' | 'table' {
  if (value !== 'json' && value !== 'table') {
    throw new InvalidArgumentError("Expected 'json' or 'table'.");
  }

  return value;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

async function withInitializedContainer<T>(
  options: MetricsCommandOptions,
  callback: (container: Container) => Promise<T>,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<T> {
  const dbPath = options.dbPath ?? resolveCliLogSinkInstance(options, undefined, configHost).dbPath;
  const container = createContainer(host ? Layer.succeed(LogSinkHostTag, host) : undefined);
  const storage = container.get(LogStorageServiceTag);
  await storage.initializeDatabase(dbPath, options.inMemory);

  try {
    return await callback(container);
  } finally {
    await storage.disconnect();
  }
}

function formatValue(row: MetricSummaryRow, value: number): string {
  if (row.metric === METRIC_RSS_BYTES) return `${(value / BYTES_PER_MEGABYTE).toFixed(0)}MB`;
  if (row.unit === 'percent') return `${value.toFixed(1)}%`;
  return value.toFixed(2);
}

export function renderTable(rows: MetricSummaryRow[]): string {
  if (rows.length === 0) return 'No metric points in this window.';

  const header = ['PID', 'METRIC', 'PEAK', 'AVG', 'LATEST', 'N', 'COMMAND'];
  const body = rows.map((row) => {
    const command = typeof row.attributes?.command === 'string' ? row.attributes.command : '';
    const orphaned = row.attributes?.orphaned === true ? ' (orphan)' : '';
    return [
      row.pid === null ? '-' : String(row.pid),
      row.metric,
      formatValue(row, row.max),
      formatValue(row, row.avg),
      formatValue(row, row.latest),
      String(row.samples),
      `${command}${orphaned}`,
    ];
  });

  const widths = header.map((_, column) =>
    Math.max(header[column]?.length ?? 0, ...body.map((cells) => cells[column]?.length ?? 0)),
  );
  const line = (cells: string[]) => cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ');
  return [line(header), ...body.map(line)].join('\n');
}

export function createMetricsCommand(
  io: CommandIO = defaultIO,
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Command {
  const metricsCommand = new Command('metrics').description(
    'Read process and runtime performance metrics collected by the sink',
  );

  const processCommand = addLogSinkOptions(
    new Command('process')
      .description('CPU and memory per process, ranked by peak, including processes we do not instrument')
      .option('--db-path <path>', 'Path to SQLite database file')
      .option('--in-memory', 'Use in-memory database', false)
      .option('--window <duration>', "Look-back window, e.g. '5m'", parseWindow, parseWindow(DEFAULT_WINDOW))
      .option('--top <number>', 'Maximum series to return per metric', parsePositiveInteger, DEFAULT_TOP)
      .option('--format <format>', "'json' or 'table'", parseFormat, 'json')
      .action(async (options: MetricsCommandOptions) => {
        await runSummary(options, io, PROCESS_METRICS, undefined, host, configHost);
      }),
  );

  const runtimeCommand = addLogSinkOptions(
    new Command('runtime')
      .description('Event loop, CPU and memory self-reported by instrumented services')
      .option('--db-path <path>', 'Path to SQLite database file')
      .option('--in-memory', 'Use in-memory database', false)
      .option('--window <duration>', "Look-back window, e.g. '5m'", parseWindow, parseWindow(DEFAULT_WINDOW))
      .option('--top <number>', 'Maximum series to return per metric', parsePositiveInteger, DEFAULT_TOP)
      .option('--service <name...>', 'Restrict to these service names', collect)
      .option('--metric <name...>', 'Restrict to these metric names', collect)
      .option('--format <format>', "'json' or 'table'", parseFormat, 'json')
      .action(async (options: MetricsCommandOptions) => {
        await runSummary(
          options,
          io,
          options.metric,
          options.metric?.length ? undefined : PROCESS_METRICS,
          host,
          configHost,
        );
      }),
  );

  const listCommand = addLogSinkOptions(
    new Command('list')
      .description('List the metric names currently in the store')
      .option('--db-path <path>', 'Path to SQLite database file')
      .option('--in-memory', 'Use in-memory database', false)
      .action(async (options: MetricsCommandOptions) => {
        const names = await withInitializedContainer(
          options,
          async (container) => container.get(MetricPointServiceTag).listMetrics(),
          host,
          configHost,
        );
        io.stdout(JSON.stringify(names, null, 2));
      }),
  );

  return metricsCommand.addCommand(processCommand).addCommand(runtimeCommand).addCommand(listCommand);
}

async function runSummary(
  options: MetricsCommandOptions,
  io: CommandIO,
  metrics?: string[],
  excludeMetrics?: string[],
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
): Promise<void> {
  const until = new Date();
  const since = new Date(until.getTime() - options.window);

  const rows = await withInitializedContainer(
    options,
    async (container) =>
      container.get(MetricPointServiceTag).summarize({
        since,
        until,
        metrics,
        excludeMetrics,
        services: options.service,
        limit: options.top,
      }),
    host,
    configHost,
  );

  if (options.format === 'table') {
    io.stdout(renderTable(rows));
    return;
  }

  io.stdout(
    JSON.stringify({ generatedAt: until.toISOString(), window: { since: since.toISOString() }, rows }, null, 2),
  );
}

export const metricsCommand = createMetricsCommand();
