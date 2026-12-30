/**
 * HTTP Runtime Helper
 *
 * Starts an mcp-proxy HTTP runtime in the background, waits until it is healthy,
 * and returns the runtime details for callers that need to reuse it.
 */

import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { type ProxyHostService, requireProxyHost } from '../host';
// Imported from the concrete modules rather than the barrel: the barrel re-exports
// this file, and routing back through it would make the public entry point cyclic.
import { RuntimeStateService } from '../services';
import { httpKey, resource } from '../services/registry';
import { HTTP_RUNTIME_COMPATIBILITY_EPOCH, MODERN_PROTOCOL_VERSION } from '../transports/http';
import type { ProxyMode, RuntimeLifecycle } from '../types';
import { generateServerId, resolveWorkspaceRoot, toConfigPaths } from '../utils';

const DEFAULT_HOST = 'localhost';
export const DEFAULT_HTTP_RUNTIME_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 250;
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const HEALTH_PROBE_RETRIES = 2;
const HEALTH_PROBE_RETRY_DELAY_MS = 150;

export interface PrestartHttpOptions {
  id?: string;
  host: string;
  port?: number;
  /** One path, or several when the runtime should load layered configs. */
  config?: string | string[];
  cache: boolean;
  definitionsCache?: string;
  clearDefinitionsCache: boolean;
  proxyMode: ProxyMode;
  runtimeLifecycle?: RuntimeLifecycle;
  timeoutMs?: string;
  /** Injected filesystem/path host service. */
  proxyHost?: ProxyHostService;
  /**
   * Stop the spawned runtime after this many minutes with no MCP session and no request.
   * Omitted or non-positive leaves it running until stopped explicitly, and lets
   * `MCP_PROXY_IDLE_SHUTDOWN_MINUTES` from the environment apply instead.
   */
  idleShutdownMinutes?: number;
}

export interface PrestartHttpResult {
  host: string;
  port: number;
  serverId: string;
  workspaceRoot: string;
  reusedExistingRuntime: boolean;
  runtimeLifecycle?: RuntimeLifecycle;
}

interface ChildProcessHandle {
  pid?: number | undefined;
  once(
    event: 'exit',
    listener: (
      code: number | null,
      signal: Exclude<import('effect/process').ChildProcess.Signal, 'SIGEMT'> | null,
    ) => void,
  ): void;
  unref(): void;
}

// Re-exported so this module's long-standing entry point keeps working now that
// the walk itself lives in `utils`, where the auth layer can reach it too.
export { resolveWorkspaceRoot };

/**
 * Set on runtimes this module spawns. `detached: true` makes the child a process-group
 * leader, which is the only case where group termination is safe to register.
 */
const RUNTIME_DETACHED_ENV = 'MCP_PROXY_RUNTIME_DETACHED';

/** True when this process was spawned as a detached background runtime. */
export function isDetachedRuntime(host?: ProxyHostService): boolean {
  return requireProxyHost(host).process.env[RUNTIME_DETACHED_ENV] === '1';
}

interface ExistingRuntimeEntry {
  host: string;
  port: number;
  serverId: string;
  runtimeLifecycle?: RuntimeLifecycle;
}

/**
 * Return the first registered runtime that currently passes a /health probe, or null.
 * This is the canonical discovery oracle for bridges: a healthy shared runtime is
 * always reused, never re-spawned.
 */
export async function findHealthyExistingRuntime(
  workspaceRoot: string,
  host?: ProxyHostService,
): Promise<ExistingRuntimeEntry | null> {
  const proxyHost = requireProxyHost(host);
  const { lease } = await proxyHost.registry.request('lease/lookup', resource(httpKey(proxyHost, workspaceRoot)));
  if (!lease) return null;
  const health = await probeRuntimeHealth(DEFAULT_HOST, lease.port);
  if (!isCompatibleModernRuntime(health) || !health.payload?.serverId) return null;
  return {
    host: DEFAULT_HOST,
    port: lease.port,
    serverId: health.payload.serverId,
    runtimeLifecycle: health.payload.runtimeLifecycle === 'stdio-http-managed' ? 'stdio-http-managed' : 'manual',
  };
}

export interface HealthProbeOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

export interface RuntimeHealthPayload {
  status?: string;
  transport?: string;
  serverId?: string;
  runtimeLifecycle?: unknown;
  protocolVersion?: string;
  runtimeEpoch?: string;
}

/** A live old process is not compatible with a modern-only stdio bridge. */
export function isCompatibleModernRuntime(health: HealthProbeResult): boolean {
  return (
    health.ok &&
    health.payload?.status === 'ok' &&
    health.payload.transport === 'http' &&
    health.payload.protocolVersion === MODERN_PROTOCOL_VERSION &&
    health.payload.runtimeEpoch === HTTP_RUNTIME_COMPATIBILITY_EPOCH
  );
}

export interface HealthProbeResult {
  ok: boolean;
  payload?: RuntimeHealthPayload;
  error?: string;
  attempts: number;
}

/**
 * Probe a runtime's /health endpoint with a per-attempt timeout and bounded retries.
 * A runtime is only reported unhealthy after every attempt fails, so a transient
 * blip under load never condemns a live runtime that other bridges are using.
 */
export async function probeRuntimeHealth(
  host: string,
  port: number,
  options: HealthProbeOptions = {},
): Promise<HealthProbeResult> {
  const timeoutMs = options.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  const retries = options.retries ?? HEALTH_PROBE_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? HEALTH_PROBE_RETRY_DELAY_MS;
  const totalAttempts = retries + 1;

  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      const probe = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(HttpClientRequest.get(`http://${host}:${port}/health`));
          if (response.status >= 200 && response.status < 300) {
            const payload = yield* response.json.pipe(
              Effect.map((value) => (value ?? undefined) as RuntimeHealthPayload | undefined),
              Effect.catch(() => Effect.succeed(undefined)),
            );
            return { ok: true as const, payload, attempts: attempt };
          }
          return { ok: false as const, error: `health endpoint returned status ${response.status}` };
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (probe.ok) {
        return probe;
      }
      lastError = probe.error;
    } catch (error) {
      const cause =
        error &&
        typeof error === 'object' &&
        'reason' in error &&
        error.reason &&
        typeof error.reason === 'object' &&
        'cause' in error.reason &&
        error.reason.cause !== undefined
          ? error.reason.cause
          : error;
      lastError = cause instanceof Error ? cause.message : String(cause);
    }

    if (attempt < totalAttempts) {
      await Effect.runPromise(Effect.sleep(retryDelayMs));
    }
  }

  return { ok: false, error: lastError, attempts: totalAttempts };
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function buildCliCandidates(proxyHost: ProxyHostService): Promise<{ command: string; args: string[] }> {
  const currentFile = Effect.runSync(proxyHost.path.fromFileUrl(new URL(import.meta.url)));
  const currentDir = proxyHost.path.dirname(currentFile);
  const distCandidates = [
    proxyHost.path.resolve(currentDir, 'cli.mjs'),
    proxyHost.path.resolve(currentDir, '..', 'dist', 'cli.mjs'),
    proxyHost.path.resolve(currentDir, '..', '..', 'dist', 'cli.mjs'),
  ];
  const srcCandidates = [
    proxyHost.path.resolve(currentDir, '..', 'cli.ts'),
    proxyHost.path.resolve(currentDir, '..', '..', 'src', 'cli.ts'),
  ];

  for (const candidate of distCandidates) {
    try {
      await proxyHost.fs.access(candidate);
      return { command: proxyHost.process.execPath, args: [candidate] };
    } catch (error) {
      if (isMissingFileError(error)) continue;
      throw error;
    }
  }

  for (const candidate of srcCandidates) {
    try {
      await proxyHost.fs.access(candidate);
      return { command: proxyHost.process.execPath, args: ['--import', 'tsx', candidate] };
    } catch (error) {
      if (isMissingFileError(error)) continue;
      throw error;
    }
  }

  throw new Error('Unable to locate mcp-proxy CLI entrypoint');
}

function parseTimeoutMs(value: string | undefined): number {
  if (!value) {
    return DEFAULT_HTTP_RUNTIME_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid timeout value: ${value}`);
  }

  return parsed;
}

async function waitForFile(proxyHost: ProxyHostService, filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      await proxyHost.fs.access(filePath);
      return;
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }

    await Effect.runPromise(Effect.sleep(POLL_INTERVAL_MS));
  }

  throw new Error(`Timed out waiting for runtime state file: ${filePath}`);
}

async function waitForHealthyRuntime(
  serverId: string,
  timeoutMs: number,
  proxyHost: ProxyHostService,
): Promise<{ host: string; port: number }> {
  const runtimeStateService = new RuntimeStateService(undefined, undefined, proxyHost);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const record = await runtimeStateService.read(serverId);
    if (record) {
      const health = await probeRuntimeHealth(record.host, record.port, { retries: 0 });
      if (isCompatibleModernRuntime(health)) {
        return { host: record.host, port: record.port };
      }
    }

    await Effect.runPromise(Effect.sleep(POLL_INTERVAL_MS));
  }

  throw new Error(`Timed out waiting for HTTP runtime '${serverId}' to become healthy`);
}

async function spawnBackgroundRuntime(
  args: string[],
  env: Record<string, string | undefined>,
  cwd: string,
  proxyHost: ProxyHostService,
): Promise<ChildProcessHandle> {
  const { command, args: baseArgs } = await buildCliCandidates(proxyHost);
  const child = proxyHost.process.spawn(command, [...baseArgs, ...args], {
    detached: true,
    cwd,
    stdio: 'ignore',
    env,
  });

  child.unref();
  return child as ChildProcessHandle;
}

export async function prestartHttpRuntime(options: PrestartHttpOptions): Promise<PrestartHttpResult> {
  const serverId = options.id || generateServerId();
  const timeoutMs = parseTimeoutMs(options.timeoutMs);
  const proxyHost = requireProxyHost(options.proxyHost);
  const workspaceRoot = await resolveWorkspaceRoot(undefined, proxyHost);
  const runtimeStateService = new RuntimeStateService(undefined, undefined, proxyHost);

  await runtimeStateService.pruneStale();

  const existing = await findHealthyExistingRuntime(workspaceRoot, proxyHost);
  if (existing) {
    return {
      host: existing.host,
      port: existing.port,
      serverId: existing.serverId,
      workspaceRoot,
      reusedExistingRuntime: true,
      runtimeLifecycle: existing.runtimeLifecycle ?? 'manual',
    };
  }

  const targetPort = options.port;
  const childEnv: Record<string, string | undefined> = {
    ...proxyHost.process.env,
    [RUNTIME_DETACHED_ENV]: '1',
    ...(options.runtimeLifecycle ? { MCP_PROXY_RUNTIME_LIFECYCLE: options.runtimeLifecycle } : {}),
  };

  const childArgs = [
    'mcp-serve',
    '--type',
    'http',
    '--id',
    serverId,
    '--host',
    options.host || DEFAULT_HOST,
    ...(targetPort !== undefined ? ['--port', String(targetPort)] : []),
    // Each layer becomes its own --config occurrence so the spawned runtime rebuilds
    // the same ordered source list rather than collapsing them into one path.
    ...toConfigPaths(options.config).flatMap((configPath) => ['--config', configPath]),
    ...(options.cache === false ? ['--no-cache'] : []),
    ...(options.definitionsCache ? ['--definitions-cache', options.definitionsCache] : []),
    ...(options.clearDefinitionsCache ? ['--clear-definitions-cache'] : []),
    // Omitted when unset so the runtime falls back to MCP_PROXY_IDLE_SHUTDOWN_MINUTES,
    // which it already inherits through childEnv.
    ...(options.idleShutdownMinutes !== undefined
      ? ['--idle-shutdown-minutes', String(options.idleShutdownMinutes)]
      : []),
    '--proxy-mode',
    options.proxyMode,
  ];

  const child = await spawnBackgroundRuntime(childArgs, childEnv, workspaceRoot, proxyHost);
  const childExited = Deferred.makeUnsafe<never, unknown>();
  let waitDone = false;
  child.once('exit', (code, signal) => {
    if (waitDone) return;
    const error = new Error(
      `Background runtime exited before becoming healthy (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
    );
    Deferred.doneUnsafe(childExited, Exit.fail(error));
  });
  const childExit = Effect.runPromise(Deferred.await(childExited));

  const runtimeFile = proxyHost.path.join(
    RuntimeStateService.getDefaultRuntimeDir(proxyHost),
    `${serverId}.runtime.json`,
  );

  try {
    await Promise.race([waitForFile(proxyHost, runtimeFile, timeoutMs), childExit]);
    const { host, port } = await Promise.race([waitForHealthyRuntime(serverId, timeoutMs, proxyHost), childExit]);
    return {
      host,
      port,
      serverId,
      workspaceRoot,
      reusedExistingRuntime: false,
      runtimeLifecycle: options.runtimeLifecycle ?? 'manual',
    };
  } catch (error) {
    throw new Error(
      `Failed to prestart HTTP runtime '${serverId}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    waitDone = true;
  }
}

export function writePrestartHttpResult(result: PrestartHttpResult, host?: ProxyHostService): void {
  const stdout = requireProxyHost(host).process.stdout;
  stdout.write(`mcp-proxy HTTP runtime ready at http://${result.host}:${result.port} (${result.serverId})\n`);
  stdout.write(`runtimeId=${result.serverId}\n`);
  stdout.write(`runtimeUrl=http://${result.host}:${result.port}\n`);
  stdout.write(`workspaceRoot=${result.workspaceRoot}\n`);
}
