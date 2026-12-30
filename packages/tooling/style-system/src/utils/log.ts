import pino from 'pino';
import { requireStyleSystemHost, type StyleSystemHost } from '../services/host';

const DEFAULT_LEVEL = 'info';

const PINO_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);

export function resolveLogLevel(env?: Record<string, string | undefined>, explicit?: string): string {
  const candidate = explicit ?? env?.PO_LOG_LEVEL ?? env?.LOG_LEVEL;
  if (typeof candidate !== 'string') return DEFAULT_LEVEL;
  const normalized = candidate.trim().toLowerCase();
  if (PINO_LEVELS.has(normalized)) return normalized;
  if (normalized === 'warning') return 'warn';
  if (normalized === 'none' || normalized === 'off') return 'silent';
  if (normalized === 'all') return 'trace';
  return DEFAULT_LEVEL;
}

let activeLogger = pino({
  level: DEFAULT_LEVEL,
  timestamp: pino.stdTimeFunctions.isoTime,
  enabled: false,
});

export function configureLogHost(host: StyleSystemHost): void {
  // One directory per user: a shared /tmp directory owned by another user fails with EACCES.
  const uid = host.process?.getuid?.() ?? 'user';
  const logsDir = host.path.join(host.os.tmpdir(), `style-system-logs-${uid}`);
  activeLogger = pino(
    {
      level: resolveLogLevel(host.process?.env),
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    pino.destination({
      dest: host.path.join(logsDir, 'style-system.log'),
      mkdir: true,
      sync: true,
    }),
  );
}

export function createLog(directory?: string, host?: StyleSystemHost, minimumLogLevel?: string) {
  if (directory === undefined) {
    return {
      debug: (msg: string, ...args: unknown[]) => activeLogger.debug({ args }, msg),
      info: (msg: string, ...args: unknown[]) => activeLogger.info({ args }, msg),
      warn: (msg: string, ...args: unknown[]) => activeLogger.warn({ args }, msg),
      error: (msg: string, ...args: unknown[]) => activeLogger.error({ args }, msg),
    };
  }
  const resolvedHost = requireStyleSystemHost(host, 'createLog');
  const target = pino(
    { level: resolveLogLevel(resolvedHost.process?.env, minimumLogLevel), timestamp: pino.stdTimeFunctions.isoTime },
    pino.destination({ dest: resolvedHost.path.join(directory, 'style-system.log'), mkdir: true, sync: true }),
  );
  return {
    debug: (msg: string, ...args: unknown[]) => target.debug({ args }, msg),
    info: (msg: string, ...args: unknown[]) => target.info({ args }, msg),
    warn: (msg: string, ...args: unknown[]) => target.warn({ args }, msg),
    error: (msg: string, ...args: unknown[]) => target.error({ args }, msg),
  };
}

export const log = createLog();
