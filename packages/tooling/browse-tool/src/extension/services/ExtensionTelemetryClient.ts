/**
 * ExtensionTelemetryClient
 *
 * Minimal OTLP HTTP emitter for browser-side telemetry.
 * Sends logs and spans directly from the extension runtime using fetch.
 */

import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { getLinkToken, joinUrl, linkHeaders } from '../utils/serverLink.js';

export interface BrowserTelemetryConfig {
  enabled: boolean;
  logsEndpoint?: string;
  tracesEndpoint?: string;
  serviceName: string;
}

export interface BrowserTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
}

export interface BrowserSpanOptions {
  attributes?: Record<string, unknown>;
}

export interface BrowserLogOptions {
  attributes?: Record<string, unknown>;
  context?: BrowserTraceContext;
}

export interface BrowserSpan {
  context: BrowserTraceContext;
  end(status?: { code?: number; message?: string }): Promise<void>;
}

type TelemetryLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const SCOPE_NAME = 'browse-tool-extension';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '0.0.0.0'] as const;

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

function nowUnixNano(): string {
  return `${BigInt(Date.now()) * 1000000n}`;
}

function sanitizeAttributes(attributes: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (!attributes) {
    return [];
  }

  return Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({
      key,
      value: toOtlpAnyValue(value),
    }));
}

function toOtlpAnyValue(value: unknown): Record<string, unknown> {
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }

  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  }

  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => toOtlpAnyValue(item)),
      },
    };
  }

  if (typeof value === 'object' && value !== null) {
    return { stringValue: JSON.stringify(value) };
  }

  return { stringValue: String(value) };
}

function severityNumber(level: TelemetryLevel): number {
  switch (level) {
    case 'trace':
      return 1;
    case 'debug':
      return 5;
    case 'info':
      return 9;
    case 'warn':
      return 13;
    case 'error':
      return 17;
    case 'fatal':
      return 21;
  }
}

function safeRequestOrigin(serverUrl: string): string | undefined {
  try {
    return new URL(serverUrl).origin;
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.some((host) => host === hostname);
}

export class ExtensionTelemetryClient {
  private config: BrowserTelemetryConfig = {
    enabled: false,
    serviceName: SCOPE_NAME,
  };
  private configuredServerOrigin?: string;

  async configure(serverUrl: string): Promise<void> {
    const requestOrigin = safeRequestOrigin(serverUrl);
    if (!requestOrigin || this.configuredServerOrigin === requestOrigin) {
      return;
    }

    try {
      const token = await getLinkToken();
      const config = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.get(joinUrl(serverUrl, '/extension/telemetry-config')).pipe(
              HttpClientRequest.setHeaders(linkHeaders(token, { Accept: 'application/json' })),
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            throw new Error(`HTTP ${response.status}`);
          }
          return (yield* response.json) as unknown as BrowserTelemetryConfig;
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
      );

      this.config = config;
      this.configuredServerOrigin = requestOrigin;
    } catch {
      await Effect.runPromise(Effect.logWarning('Browser telemetry configuration failed.'));
      this.config = {
        enabled: false,
        serviceName: this.config.serviceName,
      };
      this.configuredServerOrigin = requestOrigin;
    }
  }

  getConfig(): BrowserTelemetryConfig {
    return this.config;
  }

  startSpan(name: string, parentContext?: BrowserTraceContext, options: BrowserSpanOptions = {}): BrowserSpan {
    const context: BrowserTraceContext = {
      traceId: parentContext?.traceId ?? randomHex(16),
      spanId: randomHex(8),
      ...(parentContext?.spanId ? { parentSpanId: parentContext.spanId } : {}),
    };
    const startTimeUnixNano = nowUnixNano();

    return {
      context,
      end: async (status) => {
        if (!this.config.enabled || !this.config.tracesEndpoint) {
          return;
        }

        await this.postJson(this.config.tracesEndpoint, {
          resourceSpans: [
            {
              resource: {
                attributes: [
                  {
                    key: 'service.name',
                    value: { stringValue: this.config.serviceName },
                  },
                  {
                    key: 'telemetry.sdk.language',
                    value: { stringValue: 'webjs' },
                  },
                ],
              },
              scopeSpans: [
                {
                  scope: { name: SCOPE_NAME },
                  spans: [
                    {
                      traceId: context.traceId,
                      spanId: context.spanId,
                      parentSpanId: context.parentSpanId,
                      name,
                      kind: 1,
                      startTimeUnixNano,
                      endTimeUnixNano: nowUnixNano(),
                      attributes: sanitizeAttributes(options.attributes),
                      ...(status
                        ? {
                            status: {
                              code: status.code ?? 1,
                              ...(status.message ? { message: status.message } : {}),
                            },
                          }
                        : {}),
                    },
                  ],
                },
              ],
            },
          ],
        });
      },
    };
  }

  async log(level: TelemetryLevel, message: string, options: BrowserLogOptions = {}): Promise<void> {
    if (!this.config.enabled || !this.config.logsEndpoint) {
      return;
    }

    await this.postJson(this.config.logsEndpoint, {
      resourceLogs: [
        {
          resource: {
            attributes: [
              {
                key: 'service.name',
                value: { stringValue: this.config.serviceName },
              },
              {
                key: 'telemetry.sdk.language',
                value: { stringValue: 'webjs' },
              },
            ],
          },
          scopeLogs: [
            {
              scope: { name: SCOPE_NAME },
              logRecords: [
                {
                  timeUnixNano: nowUnixNano(),
                  observedTimeUnixNano: nowUnixNano(),
                  severityText: level.toUpperCase(),
                  severityNumber: severityNumber(level),
                  body: { stringValue: message },
                  attributes: sanitizeAttributes(options.attributes),
                  ...(options.context
                    ? {
                        traceId: options.context.traceId,
                        spanId: options.context.spanId,
                      }
                    : {}),
                },
              ],
            },
          ],
        },
      ],
    });
  }

  /** Best-effort export: false means the batch was dropped, not a failure of the browser task. */
  private async postJson(url: string, body: Record<string, unknown>): Promise<boolean> {
    try {
      const parsed = new URL(url);
      if (this.configuredServerOrigin) {
        const serverOrigin = new URL(this.configuredServerOrigin);
        if (isLoopbackHost(parsed.hostname) && !isLoopbackHost(serverOrigin.hostname)) {
          parsed.hostname = serverOrigin.hostname;
        }
      }

      return await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.post(parsed.toString()).pipe(
              HttpClientRequest.setHeader('Content-Type', 'application/json'),
              HttpClientRequest.bodyText(JSON.stringify(body), 'application/json'),
            ),
          );
          return response.status >= 200 && response.status < 300;
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
      );
    } catch {
      // Drop this batch without exposing its payload or recursively exporting the failure.
      await Effect.runPromise(Effect.logWarning('Browser telemetry export failed.'));
      return false;
    }
  }
}

export const extensionTelemetryClient = new ExtensionTelemetryClient();
