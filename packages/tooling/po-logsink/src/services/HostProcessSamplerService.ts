/**
 * HostProcessSamplerService
 *
 * DESIGN PATTERNS:
 * - Sampler service owned by the long-lived sink daemon
 * - Injectable process lister, so tests never shell out
 * - CPU-time deltas between ticks, not the lifetime average ps reports
 *
 * CODING STANDARDS:
 * - One `ps` per tick, no per-process spawning
 * - Skip the first tick: a delta needs two samples
 *
 * AVOID:
 * - Trusting the %CPU column, which is an average over process lifetime
 * - Sampling so often that the profiler shows up in its own results
 */

import type { PoLogger } from '@agimon-ai/po-contract/observability';

import { createLogSinkLogger } from '../utils/logger.js';
import type { MetricPointInput, MetricPointService } from './MetricPointService.js';
/** Low enough to be free, frequent enough to catch a fan episode. */
export const DEFAULT_SAMPLE_INTERVAL_MS = 15_000;
const SERVICE_NAME = 'host';
export const METRIC_CPU_PERCENT = 'process.cpu.percent';
export const METRIC_RSS_BYTES = 'process.memory.rss';
const KILOBYTES_TO_BYTES = 1024;
const PERCENT = 100;
const MILLISECONDS_PER_SECOND = 1000;
/** Below this a CPU sample is idle noise; RSS remains useful independently. */
const MIN_RECORDED_CPU_PERCENT = 0.5;
/** ps output is `pid ppid pgid cputime rss lstart argv...`; argv must stay last. */
export const PS_ARGUMENTS = ['-Ao', 'pid=,ppid=,pgid=,time=,rss=,lstart=,args='];
/** Full argv is what distinguishes an nx daemon from a tsserver, but it can be
 *  kilobytes long, so keep enough to identify the process and no more. */
const MAX_COMMAND_LENGTH = 160;
/** Only executable names a developer can act on. Matching the full argv lets
 * incidental arguments such as `node_modules` turn an unrelated process into noise. */
const TRACKED_EXECUTABLE_PATTERN =
  /^(?:node(?:js)?|workerd|wrangler|cmux|tsserver|esbuild|vite|metro|bun|deno|python(?:\d+(?:\.\d+)*)?)$/i;
const WEEKDAY_PATTERN = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/;
const MONTH_PATTERN = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/;
const DAY_PATTERN = /^\d{1,2}$/;
const CLOCK_PATTERN = /^\d{2}:\d{2}:\d{2}$/;
const YEAR_PATTERN = /^\d{4}$/;

export interface HostProcessSample {
  pid: number;
  ppid: number;
  pgid: number;
  startedAt?: string;
  cpuSeconds: number;
  rssBytes: number;
  command: string;
}

export type ProcessLister = () => Promise<HostProcessSample[]>;

/** Remove credential flags and URL credentials before truncating a command for storage. */
export function redactProcessCommand(command: string): string {
  return command
    .replace(/(\b(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n"']+/gi, '$1[redacted]')
    .replace(/((?:^|\s)(?:--header|-H)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s]+)/g, '$1[redacted]')
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s"'<>]+/gi, '$1[redacted]')
    .replace(
      /((?:^|\s)--?[\w.-]*(?:token|secret|password|api[-_]?key|authorization|cookie|credential)[\w.-]*(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
      '$1[redacted]',
    )
    .replace(
      /(\b[A-Z_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE|AUTHORIZATION)[A-Z_]*=)(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
      '$1[redacted]',
    )
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (value) => {
      try {
        const url = new URL(value);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.href;
      } catch {
        return '[redacted-url]';
      }
    });
}

/** `ps` prints cumulative CPU as [[dd-]hh:]mm:ss.ff. */
export function parseCpuSeconds(value: string): number {
  const [clock, fraction = '0'] = value.split('.');
  const daySplit = (clock ?? '').split('-');
  const clockPart = daySplit.length > 1 ? (daySplit[1] ?? '') : (daySplit[0] ?? '');
  const days = daySplit.length > 1 ? Number(daySplit[0]) : 0;
  const parts = clockPart.split(':').map(Number);
  if (parts.some(Number.isNaN) || Number.isNaN(days)) return Number.NaN;

  const [hours, minutes, seconds] =
    parts.length === 3 ? parts : parts.length === 2 ? [0, parts[0], parts[1]] : [0, 0, parts[0]];
  const total = days * 86_400 + (hours ?? 0) * 3_600 + (minutes ?? 0) * 60 + (seconds ?? 0);
  return total + Number(`0.${fraction}`);
}

export function isTrackedProcessCommand(command: string): boolean {
  const executablePath = command.trim().split(/\s+/, 1)[0] ?? '';
  const executable = executablePath.split(/[\\/]/).pop() ?? '';
  return TRACKED_EXECUTABLE_PATTERN.test(executable);
}

function parseProcessStart(tokens: string[]): string | undefined {
  const [weekday, firstDatePart, secondDatePart, clock, year] = tokens;
  const datePartsValid =
    (MONTH_PATTERN.test(firstDatePart ?? '') && DAY_PATTERN.test(secondDatePart ?? '')) ||
    (DAY_PATTERN.test(firstDatePart ?? '') && MONTH_PATTERN.test(secondDatePart ?? ''));
  if (
    !WEEKDAY_PATTERN.test(weekday ?? '') ||
    !datePartsValid ||
    !CLOCK_PATTERN.test(clock ?? '') ||
    !YEAR_PATTERN.test(year ?? '')
  ) {
    return undefined;
  }

  return tokens.slice(0, 5).join(' ');
}

export function parsePsOutput(stdout: string): HostProcessSample[] {
  const samples: HostProcessSample[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const [pid, ppid, pgid, time, rss, ...remaining] = trimmed.split(/\s+/);
    const startedAt = remaining.length >= 6 ? parseProcessStart(remaining) : undefined;
    const command = startedAt ? remaining.slice(5) : remaining;
    const cpuSeconds = parseCpuSeconds(time ?? '');
    const parsed: HostProcessSample = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      ...(startedAt ? { startedAt } : {}),
      cpuSeconds,
      rssBytes: Number(rss) * KILOBYTES_TO_BYTES,
      command: command.join(' '),
    };
    if (
      !Number.isInteger(parsed.pid) ||
      !Number.isInteger(parsed.ppid) ||
      !Number.isInteger(parsed.pgid) ||
      Number.isNaN(cpuSeconds) ||
      Number.isNaN(parsed.rssBytes)
    ) {
      continue;
    }
    samples.push(parsed);
  }
  return samples;
}

const missingProcessLister: ProcessLister = async () => {
  throw new Error('HostProcessSamplerService requires an injected process lister.');
};

export interface HostProcessSamplerOptions {
  listProcesses?: ProcessLister;
  hostName?: string;
  logger?: PoLogger;
}

export class HostProcessSamplerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private previous = new Map<number, { cpuSeconds: number; at: number; startedAt?: string }>();
  private lister: ProcessLister;
  private host: string;
  private logger: PoLogger;
  private generation = 0;
  private pendingSample: Promise<number> | undefined;

  constructor(
    private metrics: MetricPointService,
    options?: HostProcessSamplerOptions,
  ) {
    this.lister = options?.listProcesses ?? missingProcessLister;
    this.host = options?.hostName ?? 'unknown';
    this.logger = options?.logger ?? createLogSinkLogger();
  }
  /** Test seam. The default shells out to `ps`. */
  setProcessLister(lister: ProcessLister): void {
    this.lister = lister;
  }

  start(intervalMs = DEFAULT_SAMPLE_INTERVAL_MS): void {
    if (this.timer) return;
    // Prime CPU deltas immediately; the same tick records an independent RSS snapshot.
    void this.sample().catch((error: unknown) => {
      // A failed sample must never take the sink down.
      this.logger.error('Host process sample failed', { error });
    });
    this.timer = setInterval(() => {
      void this.sample().catch((error: unknown) => {
        // Same: sampling is best-effort.
        this.logger.error('Host process sample failed', { error });
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.previous.clear();
  }

  /**
   * One tick: read every process, turn CPU-time deltas into a percentage of a
   * single core, and record the ones worth looking at.
   */
  sample(now = Date.now()): Promise<number> {
    this.pendingSample ??= this.collect(now, this.generation).finally(() => {
      this.pendingSample = undefined;
    });
    return this.pendingSample;
  }

  private async collect(now: number, generation: number): Promise<number> {
    const processes = await this.lister();
    if (generation !== this.generation) return 0;
    const livePids = new Set(processes.map((entry) => entry.pid));
    const points: MetricPointInput[] = [];
    const seen = new Map<number, { cpuSeconds: number; at: number; startedAt?: string }>();
    const timestamp = new Date(now);

    for (const entry of processes) {
      seen.set(entry.pid, {
        cpuSeconds: entry.cpuSeconds,
        at: now,
        ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
      });
      if (!isTrackedProcessCommand(entry.command)) continue;

      const attributes = {
        command: redactProcessCommand(entry.command).slice(0, MAX_COMMAND_LENGTH),
        ppid: entry.ppid,
        pgid: entry.pgid,
        ...(entry.startedAt ? { processStartedAt: entry.startedAt } : {}),
        // A daemon legitimately sits at ppid 1, so that alone proves nothing.
        // A leak also lost its group leader, which is what this catches.
        orphaned: entry.ppid === 1 && entry.pgid !== entry.pid && !livePids.has(entry.pgid),
      };
      points.push({
        timestamp,
        service: SERVICE_NAME,
        metric: METRIC_RSS_BYTES,
        value: entry.rssBytes,
        unit: 'bytes',
        pid: entry.pid,
        hostname: this.host,
        attributes,
      });

      const last = this.previous.get(entry.pid);
      if (!last) continue;

      const elapsedMs = now - last.at;
      if (elapsedMs <= 0) continue;
      if (last.startedAt && entry.startedAt && last.startedAt !== entry.startedAt) continue;

      // A pid recycled between ticks shows a negative delta; drop it rather
      // than attribute the previous process's time to the new one.
      const cpuDelta = entry.cpuSeconds - last.cpuSeconds;
      if (cpuDelta < 0) continue;

      const cpuPercent = (cpuDelta * MILLISECONDS_PER_SECOND * PERCENT) / elapsedMs;
      if (cpuPercent < MIN_RECORDED_CPU_PERCENT) continue;

      points.push({
        timestamp,
        service: SERVICE_NAME,
        metric: METRIC_CPU_PERCENT,
        value: Number(cpuPercent.toFixed(2)),
        unit: 'percent',
        pid: entry.pid,
        hostname: this.host,
        attributes,
      });
    }

    this.previous = seen;
    if (points.length === 0) return 0;
    return this.metrics.record(points);
  }
}
