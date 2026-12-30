export type BrowseLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
export type BrowseEmitLogLevel = Exclude<BrowseLogLevel, 'none'>;

const LOG_LEVEL_RANK: Readonly<Record<BrowseLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function parseBrowseLogLevel(value: unknown): BrowseLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized in LOG_LEVEL_RANK) return normalized as BrowseLogLevel;
  if (normalized === 'warning') return 'warn';
  if (normalized === 'silent' || normalized === 'off') return 'none';
  if (normalized === 'all') return 'trace';
  return undefined;
}

export function isBrowseLogLevelEnabled(candidate: BrowseEmitLogLevel, minimum: BrowseLogLevel): boolean {
  return minimum !== 'none' && LOG_LEVEL_RANK[candidate] >= LOG_LEVEL_RANK[minimum];
}

export interface BrowseDiagnosticSink {
  emit(level: BrowseEmitLogLevel, message: string, ...args: unknown[]): void;
}

const defaultStderrSink: BrowseDiagnosticSink = {
  emit(level, message, ...args) {
    if (level === 'warn') {
      console.warn(message, ...args);
      return;
    }
    console.error(message, ...args);
  },
};

let activeMinimumLevel: BrowseLogLevel = 'info';
let activeSink: BrowseDiagnosticSink = defaultStderrSink;

export function configureBrowseLogger(options: {
  minimumLogLevel?: BrowseLogLevel;
  sink?: BrowseDiagnosticSink;
}): void {
  if (options.minimumLogLevel !== undefined) {
    activeMinimumLevel = options.minimumLogLevel;
  }
  if (options.sink !== undefined) {
    activeSink = options.sink;
  }
}

export function resetBrowseLogger(): void {
  activeMinimumLevel = 'info';
  activeSink = defaultStderrSink;
}

function write(level: BrowseEmitLogLevel, message: string, ...args: unknown[]): void {
  if (!isBrowseLogLevelEnabled(level, activeMinimumLevel)) return;
  activeSink.emit(level, message, ...args);
}

/** Stderr-only leveled diagnostic logger for browse-tool runtime code. Never writes to stdout. */
export const browseLog = {
  trace: (message: string, ...args: unknown[]): void => write('trace', message, ...args),
  debug: (message: string, ...args: unknown[]): void => write('debug', message, ...args),
  info: (message: string, ...args: unknown[]): void => write('info', message, ...args),
  warn: (message: string, ...args: unknown[]): void => write('warn', message, ...args),
  error: (message: string, ...args: unknown[]): void => write('error', message, ...args),
  fatal: (message: string, ...args: unknown[]): void => write('fatal', message, ...args),
};
