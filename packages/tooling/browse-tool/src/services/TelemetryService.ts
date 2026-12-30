import {
  createStandaloneTelemetry,
  type NodeTelemetryHandle,
  type NodeTelemetryHost,
  resolveNodeTelemetryEndpoints,
} from '@agimon-ai/po-logsink/telemetry/node';
import type { Attributes, Context, Span, SpanKind } from '@opentelemetry/api';
import type { Path } from 'effect';

import { type BrowseLogLevel, isBrowseLogLevelEnabled, parseBrowseLogLevel } from '../utils/logger.js';
import { getCurrentTelemetryContext, telemetryContextToAttributes } from '../utils/telemetryContext.js';
import { resolveWorkspaceRoot } from '../utils/workspaceRoot.js';

type TelemetryLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface TelemetryServiceOptions {
  readonly diagnostics?: { warn(message: string): void };
  env?: Readonly<Record<string, string | undefined>>;
  /** Where log files go. Defaults to the workspace found from the current directory. */
  workspaceRoot?: string;
  packageName?: string;
  serviceName?: string;
  serviceVersion?: string;
  /** Embedded consumers borrow telemetry and never close it. */
  borrowed?: ITelemetryService;
  /** Only the standalone composition root should create an owner. */
  own?: boolean;
  /** Telemetry host provided by the composition root when `own` is true. */
  host?: NodeTelemetryHost;
  minimumLogLevel?: BrowseLogLevel;
}

export interface TelemetrySpanOptions {
  attributes?: Attributes;
  kind?: SpanKind;
}

export interface TelemetryLogOptions {
  attributes?: Attributes;
  context?: Context;
  exception?: unknown;
}

export interface ITelemetryService {
  isEnabled(): boolean;
  getActiveTraceContext(): { traceId?: string; spanId?: string };
  runInSpan<T>(
    name: string,
    options: TelemetrySpanOptions,
    callback: (span: Span | undefined) => Promise<T> | T,
  ): Promise<T>;
  log(level: TelemetryLogLevel, message: string, options?: TelemetryLogOptions): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface BrowserTelemetryConfig {
  enabled: boolean;
  logsEndpoint?: string;
  tracesEndpoint?: string;
  serviceName: string;
}

const DEFAULT_SERVICE_NAME = 'browse-tool-http';
const DEFAULT_BROWSER_SERVICE_NAME = 'browse-tool-extension';
const DEFAULT_PACKAGE_NAME = '@agimon-ai/po-browse-tool';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function toStringValue(value: unknown): string | number | boolean {
  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return JSON.stringify(value);
}

function sanitizeAttributes(attributes: Attributes | undefined): Attributes | undefined {
  if (!attributes) {
    return undefined;
  }

  const sanitized: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) {
      continue;
    }

    sanitized[key] = toStringValue(value);
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function withSignalPath(baseUrl: string, signal: 'traces' | 'logs'): string {
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  if (normalizedBaseUrl.endsWith(`/v1/${signal}/`) || normalizedBaseUrl.endsWith(`/v1/${signal}`)) {
    return baseUrl;
  }

  return new URL(`v1/${signal}`, normalizedBaseUrl).toString();
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

function rewriteBrowserReachableEndpoint(baseUrl: string, requestOrigin: string): string {
  try {
    const endpointUrl = new URL(baseUrl);
    const requestUrl = new URL(requestOrigin);
    if (!isLoopbackHost(endpointUrl.hostname) || isLoopbackHost(requestUrl.hostname)) {
      return endpointUrl.toString();
    }

    endpointUrl.hostname = requestUrl.hostname;
    return endpointUrl.toString();
  } catch {
    return baseUrl;
  }
}

export async function resolveSignalEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  signal: 'traces' | 'logs',
  options: { healthCheck?: boolean } | undefined,
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>,
): Promise<string | undefined> {
  const endpoints = await resolveNodeTelemetryEndpoints({
    env,
    packageName: DEFAULT_PACKAGE_NAME,
    workspaceRoot: resolveWorkspaceRoot({ env }, paths),
    healthCheck: options?.healthCheck,
  });
  return signal === 'traces' ? endpoints.tracesEndpoint : endpoints.logsEndpoint;
}

export async function resolveBrowserSignalEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  signal: 'traces' | 'logs',
  requestOrigin: string,
  options: { healthCheck?: boolean } | undefined,
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>,
): Promise<string | undefined> {
  const explicitBrowserEndpoint =
    signal === 'traces' ? env.BROWSE_TOOL_OTEL_BROWSER_TRACES_ENDPOINT : env.BROWSE_TOOL_OTEL_BROWSER_LOGS_ENDPOINT;
  if (explicitBrowserEndpoint) {
    return rewriteBrowserReachableEndpoint(explicitBrowserEndpoint, requestOrigin);
  }

  const explicitBrowserSharedEndpoint = env.BROWSE_TOOL_OTEL_BROWSER_ENDPOINT;
  if (explicitBrowserSharedEndpoint) {
    return rewriteBrowserReachableEndpoint(withSignalPath(explicitBrowserSharedEndpoint, signal), requestOrigin);
  }

  const hostSideEndpoint = await resolveSignalEndpoint(env, signal, options, paths);
  return hostSideEndpoint ? rewriteBrowserReachableEndpoint(hostSideEndpoint, requestOrigin) : undefined;
}

export async function resolveBrowserTelemetryConfig(
  env: Readonly<Record<string, string | undefined>>,
  requestOrigin: string,
  options: { healthCheck?: boolean } | undefined,
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>,
): Promise<BrowserTelemetryConfig> {
  const serviceName = env.BROWSE_TOOL_OTEL_BROWSER_SERVICE_NAME ?? DEFAULT_BROWSER_SERVICE_NAME;
  const [tracesEndpoint, logsEndpoint] = await Promise.all([
    resolveBrowserSignalEndpoint(env, 'traces', requestOrigin, options, paths),
    resolveBrowserSignalEndpoint(env, 'logs', requestOrigin, options, paths),
  ]);

  return {
    enabled: Boolean(tracesEndpoint || logsEndpoint),
    tracesEndpoint,
    logsEndpoint,
    serviceName,
  };
}

export class TelemetryService implements ITelemetryService {
  private readonly diagnostics: { warn(message: string): void };
  private readonly ready: Promise<NodeTelemetryHandle | undefined>;
  private readonly borrowed?: ITelemetryService;
  private readonly enabled: boolean;
  private readonly minimumLogLevel: BrowseLogLevel;
  private handle?: NodeTelemetryHandle;
  private closing?: Promise<void>;

  constructor(options: TelemetryServiceOptions = {}, paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>) {
    const hostWriteStderr = options.host?.writeStderr;
    this.diagnostics =
      options.diagnostics ??
      (hostWriteStderr ? { warn: (message: string) => hostWriteStderr(`${message}\n`) } : console);
    const env = options.env ?? options.host?.env ?? {};
    this.minimumLogLevel = options.minimumLogLevel ?? parseBrowseLogLevel(env.PO_LOG_LEVEL) ?? 'info';
    this.borrowed = options.borrowed;
    this.enabled = options.own === true && !this.borrowed && !isTruthy(env.OTEL_SDK_DISABLED);
    if (this.enabled && !options.host) {
      throw new Error('TelemetryService with own=true requires a telemetry host from composition.');
    }
    this.ready =
      this.enabled && options.host
        ? createStandaloneTelemetry({
            env,
            packageName: options.packageName ?? DEFAULT_PACKAGE_NAME,
            serviceName: options.serviceName ?? env.BROWSE_TOOL_OTEL_SERVICE_NAME ?? DEFAULT_SERVICE_NAME,
            serviceVersion: options.serviceVersion ?? env.npm_package_version,
            workspaceRoot: options.workspaceRoot ?? resolveWorkspaceRoot({ env }, paths),
            host: options.host,
          })
            .then((handle) => (this.handle = handle))
            .catch((error: unknown) => {
              const errorKind = error instanceof Error ? error.name : typeof error;
              this.diagnostics.warn(
                `Browser telemetry initialization failed (${errorKind}); continuing without telemetry.`,
              );
              return undefined;
            })
        : Promise.resolve(undefined);
  }

  isEnabled(): boolean {
    return this.borrowed?.isEnabled() ?? (this.enabled && !this.closing);
  }

  getActiveTraceContext(): { traceId?: string; spanId?: string } {
    return this.borrowed?.getActiveTraceContext() ?? this.handle?.getTraceContext() ?? {};
  }

  async runInSpan<T>(
    name: string,
    options: TelemetrySpanOptions,
    callback: (span: Span | undefined) => T | Promise<T>,
  ): Promise<T> {
    const enriched = { ...options, attributes: this.attributes(options.attributes) };
    if (this.borrowed) return await this.borrowed.runInSpan(name, enriched, callback);
    const handle = await this.ready;
    return handle && !this.closing ? await handle.runInSpan(name, enriched, callback) : await callback(undefined);
  }

  private attributes(explicit?: Attributes): Attributes | undefined {
    return sanitizeAttributes({ ...telemetryContextToAttributes(getCurrentTelemetryContext()), ...explicit });
  }

  log(level: TelemetryLogLevel, message: string, options: TelemetryLogOptions = {}): void {
    if (this.closing || !isBrowseLogLevelEnabled(level, this.minimumLogLevel)) return;
    const enriched = { ...options, attributes: this.attributes(options.attributes) };
    if (this.borrowed) this.borrowed.log(level, message, enriched);
    else
      void this.ready
        .then((handle) => handle?.logger[level](message, enriched))
        .catch((error: unknown) => {
          const errorKind = error instanceof Error ? error.name : typeof error;
          this.diagnostics.warn(`Browser telemetry could not write a log entry (${errorKind}).`);
        });
  }

  async forceFlush(): Promise<void> {
    await (this.borrowed?.forceFlush() ?? (await this.ready)?.flush());
  }

  shutdown(): Promise<void> {
    return (this.closing ??= this.ready.then((handle) => handle?.shutdown()));
  }
}
