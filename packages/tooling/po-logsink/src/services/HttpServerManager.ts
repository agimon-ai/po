import type { RegistryClient } from '@agimon-ai/po-registry-client';
import { Context, Duration, Effect, References } from 'effect';

import {
  acquire,
  collectorKey,
  registry,
  resource,
  releaseClaim,
  registryError,
  fingerprint,
} from '../utils/collectorRegistry.js';
import { LOG_SINK_PACKAGE_NAME, type LogSinkConfigHost, resolveLogSinkInstance } from '../utils/logSinkConfig.js';
import type { HttpServerHealthCheck } from './HttpServerHealthCheck.js';

const REGISTERED_SERVICE_TIMEOUT_MS = 5_000;
const REGISTERED_SERVICE_DELAY_MS = 250;
const STARTUP_HEALTH_TIMEOUT_MS = 500;
const HTTP_LOG_MAX_BYTES = 5 * 1024 * 1024;

const standaloneRunEffect = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));
export interface HttpServerLogFileHandle {
  readonly fd: number;
  close(): Promise<void>;
}

export interface HttpServerChildProcess {
  readonly pid?: number;
  unref(): void;
}

export interface HttpServerSpawnOptions {
  readonly detached: boolean;
  readonly stdio: ['ignore', number, number];
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface HttpServerManagerHost {
  readonly path: {
    resolve(...segments: string[]): string;
    join(...segments: string[]): string;
    dirname(filePath: string): string;
  };
  readonly config?: LogSinkConfigHost;
  readonly cwd: () => string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execPath: string;
  readonly pid: number;
  readonly fileURLToPath: (url: string) => string;
  readonly access: (filePath: string) => Promise<void>;
  readonly mkdir: (dirPath: string, options: { recursive: true }) => Promise<unknown>;
  readonly statFile: (filePath: string) => Promise<{ size: number }>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly requestShutdown: (leaseId: string) => Promise<() => Promise<void>>;
  readonly watchShutdown: (leaseId: string, shutdown: () => void) => Promise<() => void>;
  readonly openAppend: (filePath: string) => Promise<HttpServerLogFileHandle>;
  readonly spawn: (command: string, args: readonly string[], options: HttpServerSpawnOptions) => HttpServerChildProcess;
  readonly runEffect?: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

export const LOG_SINK_HTTP_CLAIM_TOKEN_ENV = 'LOG_SINK_HTTP_CLAIM_TOKEN';

export interface HttpServerStatus {
  /**
   * Whether the server is running
   */
  running: boolean;

  /**
   * Port number if running
   */
  port?: number;

  /**
   * Process ID if running
   */
  pid?: number;

  /**
   * Running server package version if its health endpoint reports one.
   */
  version?: string;

  /**
   * Error message if not running
   */
  error?: string;
}

/**
 * HTTP Server Manager Service
 *
 * Manages singleton HTTP server lifecycle with service discovery and health checks
 */
export class HttpServerManager {
  private readonly serviceName = 'log-sink-mcp-http';
  private readonly explicitRepoRoot?: string;
  private defaultPort?: number;
  private defaultDbPath!: string;
  private key!: Promise<string>;
  private client!: RegistryClient;
  private initialized = false;
  private readonly pendingStarts = new Map<string, Promise<HttpServerStatus>>();
  private readonly healthMonitors = new Map<string, { references: number; stop(): void }>();

  constructor(
    private healthCheck: HttpServerHealthCheck,
    repoRoot?: string,
    client?: RegistryClient,
    private readonly host?: HttpServerManagerHost,
  ) {
    this.explicitRepoRoot = repoRoot;
    if (client) this.client = client;
    if (host) {
      this.ensureInitialized();
    }
  }

  private requireHost(): HttpServerManagerHost {
    if (!this.host) {
      throw new Error(
        'HttpServerManager requires a LogSinkHost; run via the po-logsink CLI entrypoint or pass a host.',
      );
    }
    return this.host;
  }

  private ensureInitialized(): HttpServerManagerHost {
    const host = this.requireHost();
    if (!this.initialized) {
      const instance = resolveLogSinkInstance({
        cwd: this.explicitRepoRoot ? host.path.resolve(this.explicitRepoRoot) : host.cwd(),
        env: host.env,
        host: host.config,
        packageName: LOG_SINK_PACKAGE_NAME,
      });
      this.key = collectorKey(instance);
      this.defaultPort = instance.port;
      this.defaultDbPath = instance.dbPath;
      this.client ??= registry(host.env, host.config);
      this.initialized = true;
    }
    return host;
  }
  private async getRegistration() {
    return (await this.client.request('lease/lookup', resource(await this.key))).lease;
  }
  private async fileExists(filePath: string): Promise<boolean> {
    const host = this.requireHost();
    try {
      await host.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start HTTP server as background process
   */
  private async startHttpServer(port: number, dbPath: string, claimToken: string): Promise<number> {
    const host = this.ensureInitialized();
    const currentDir = host.path.dirname(host.fileURLToPath(import.meta.url));
    // Resolve CLI path: bundled output lives in dist/ alongside this file,
    // source runs from src/services/ (two levels below package root)
    const distCandidates = [
      host.path.resolve(currentDir, 'cli.mjs'),
      host.path.resolve(currentDir, '..', 'dist', 'cli.mjs'),
      host.path.resolve(currentDir, '..', '..', 'dist', 'cli.mjs'),
    ];
    const srcCandidates = [
      host.path.resolve(currentDir, '..', 'cli.ts'),
      host.path.resolve(currentDir, '..', '..', 'src', 'cli.ts'),
    ];

    let distCliPath: string | undefined;
    for (const candidate of distCandidates) {
      if (await this.fileExists(candidate)) {
        distCliPath = candidate;
        break;
      }
    }

    let srcCliPath: string | undefined;
    if (!distCliPath) {
      for (const candidate of srcCandidates) {
        if (await this.fileExists(candidate)) {
          srcCliPath = candidate;
          break;
        }
      }
    }

    let command: string;
    let args: string[];

    if (distCliPath) {
      command = host.execPath;
      args = [distCliPath, 'http-serve', '--port', port.toString()];
    } else if (srcCliPath) {
      command = host.execPath;
      args = ['--import', 'tsx', srcCliPath, 'http-serve', '--port', port.toString()];
    } else {
      throw new Error('Cannot find log-sink MCP CLI in any expected location');
    }

    const absoluteDbPath = host.path.resolve(dbPath);
    const dbDirectory = host.path.dirname(absoluteDbPath);
    await host.mkdir(dbDirectory, { recursive: true });
    const logPath = host.path.join(dbDirectory, 'http.log');
    // NOTE: Rotation is spawn-only; a running collector can exceed 5 MiB.
    // Add live rotation if long-lived collectors need a hard cap.
    if ((await this.fileExists(logPath)) && (await host.statFile(logPath)).size > HTTP_LOG_MAX_BYTES) {
      await host.rename(logPath, `${logPath}.1`);
    }
    const logFile = await host.openAppend(logPath);
    try {
      const child = host.spawn(command, [...args, '--db-path', absoluteDbPath], {
        detached: true,
        stdio: ['ignore', logFile.fd, logFile.fd],
        env: {
          ...host.env,
          [LOG_SINK_HTTP_CLAIM_TOKEN_ENV]: claimToken,
        },
      });

      child.unref();

      const pid = child.pid;
      if (!pid) {
        throw new Error('Failed to spawn HTTP server - no PID returned');
      }

      return pid;
    } finally {
      await logFile.close();
    }
  }

  private async waitForHealthyRegisteredService(
    dbPathHash: string,
    port?: number,
    expectedPid?: number,
  ): Promise<HttpServerStatus | null> {
    const deadline = Date.now() + REGISTERED_SERVICE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const registration = await this.getRegistration();
      const pidMatches = expectedPid === undefined || registration?.pid === expectedPid;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      if (registration && (port === undefined || registration.port === port) && pidMatches) {
        const healthResult = await this.healthCheck.check(
          registration.port,
          Math.min(STARTUP_HEALTH_TIMEOUT_MS, remainingMs),
        );
        if (
          healthResult.dbPathHash === dbPathHash &&
          healthResult.healthy &&
          healthResult.serviceName === this.serviceName
        ) {
          return {
            running: true,
            port: registration.port,
            pid: registration.pid,
            ...(healthResult.version ? { version: healthResult.version } : {}),
          };
        }
      }

      const delayMs = Math.min(REGISTERED_SERVICE_DELAY_MS, deadline - Date.now());
      if (delayMs > 0) await (this.host?.runEffect ?? standaloneRunEffect)(Effect.sleep(Duration.millis(delayMs)));
    }

    return null;
  }

  /**
   * Ensure HTTP server is running (discover or start)
   */
  ensureRunning(port?: number, dbPath?: string): Promise<HttpServerStatus> {
    const host = this.ensureInitialized();
    const resolvedPort = port ?? this.defaultPort;
    const resolvedDbPath = dbPath ?? this.defaultDbPath;
    const key = JSON.stringify([resolvedPort, host.path.resolve(resolvedDbPath)]);
    let pending = this.pendingStarts.get(key);
    if (!pending) {
      pending = this.startOrReuse(resolvedPort, resolvedDbPath).finally(() => this.pendingStarts.delete(key));
      this.pendingStarts.set(key, pending);
    }
    return pending;
  }

  private async startOrReuse(port: number | undefined, dbPath: string): Promise<HttpServerStatus> {
    try {
      const key = await this.key;
      const existing = await this.getRegistration();
      let portToCheck = existing?.port;
      let pid = existing?.pid;
      if (!existing) {
        let claim;
        try {
          claim = await acquire(this.client, key, port);
        } catch (error) {
          if ((error as { code?: string }).code !== 'PO_REGISTRY_CONFLICT') throw error;
        }
        if (claim) {
          try {
            pid = await this.startHttpServer(claim.port, dbPath, JSON.stringify(claim));
            portToCheck = claim.port;
          } catch (error) {
            await releaseClaim(this.client, key, claim);
            throw error;
          }
        }
      }
      // After handoff the child owns cleanup. Never revoke or signal a possibly live writer on timeout.
      return (
        (await this.waitForHealthyRegisteredService(
          await fingerprint(this.requireHost().path.resolve(dbPath)),
          portToCheck,
          pid,
        )) ?? { running: false, error: 'Collector did not become healthy for this database' }
      );
    } catch (error) {
      return { running: false, error: registryError(error) };
    }
  }
  async stop(): Promise<boolean> {
    this.ensureInitialized();
    const lease = await this.getRegistration();
    if (!lease) return false;
    const host = this.requireHost();
    const cleanup = await host.requestShutdown(lease.processLeaseId);
    try {
      const deadline = Date.now() + REGISTERED_SERVICE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await (host.runEffect ?? standaloneRunEffect)(Effect.sleep(Duration.millis(REGISTERED_SERVICE_DELAY_MS)));
        if ((await this.getRegistration())?.processLeaseId !== lease.processLeaseId) return true;
      }
      throw new Error('Collector shutdown was not confirmed');
    } finally {
      await cleanup();
    }
  }
  startHealthMonitor(dbPath: string, intervalMs = 10_000, diagnostics?: { warn(message: string): void }): () => void {
    const host = this.ensureInitialized();
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('Health interval must be positive');
    const key = JSON.stringify([host.path.resolve(dbPath), intervalMs]);
    let monitor = this.healthMonitors.get(key);
    if (!monitor) {
      let stopped = false;
      let consecutiveFailures = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = (delayMs: number): void => {
        if (!stopped) timer = setTimeout(() => void check(), delayMs).unref();
      };
      const check = async (): Promise<void> => {
        if (stopped) return;
        try {
          const status = await this.getStatus();
          if (stopped) return;
          if (!status.running) {
            consecutiveFailures++;
            await this.ensureRunning(undefined, dbPath);
          } else {
            consecutiveFailures = 0;
          }
        } catch {
          if (!stopped) diagnostics?.warn('Log server health check failed; retrying with backoff.');
          consecutiveFailures++;
        }
        schedule(consecutiveFailures ? Math.min(2_000 * 2 ** (consecutiveFailures - 1), 60_000) : intervalMs);
      };
      monitor = {
        references: 0,
        stop: () => {
          stopped = true;
          if (timer) clearTimeout(timer);
        },
      };
      this.healthMonitors.set(key, monitor);
      schedule(intervalMs);
    }
    const shared = monitor;
    shared.references++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--shared.references !== 0) return;
      shared.stop();
      if (this.healthMonitors.get(key) === shared) this.healthMonitors.delete(key);
    };
  }

  /**
   * Get current HTTP server status
   */
  async getStatus(): Promise<HttpServerStatus> {
    try {
      this.ensureInitialized();
      const registration = await this.getRegistration();

      if (!registration) {
        return {
          running: false,
          error: 'No HTTP server registered',
        };
      }

      const healthResult = await this.healthCheck.check(registration.port);

      if (healthResult.healthy && healthResult.serviceName === this.serviceName) {
        return {
          running: true,
          port: registration.port,
          pid: registration.pid,
          ...(healthResult.version ? { version: healthResult.version } : {}),
        };
      }

      return {
        running: false,
        port: registration.port,
        pid: registration.pid,
        error: healthResult.error,
      };
    } catch (error) {
      return {
        running: false,
        error: registryError(error),
      };
    }
  }
}
