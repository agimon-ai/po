import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HostTelemetry } from '@agimon-ai/po-contract';
import { NodeObservabilityLive } from '@agimon-ai/po-host-node';
import * as nodeTelemetry from '@agimon-ai/po-logsink/telemetry/node';
import { Effect, Logger, ManagedRuntime, References } from 'effect';
import { expect, it, vi } from 'vitest';

import {
  createDeferredHostTelemetry,
  legacyHostTelemetry,
  resolveHostTelemetry,
} from '../../src/builders/server/hostTelemetry';

const explicit = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', PO_SANDBOX_NO_LOGSINK: '1' };

it('keeps the legacy default when Effect is not selected', async () => {
  expect(await resolveHostTelemetry({ cwd: process.cwd(), env: explicit, notice: () => undefined })).toBeUndefined();
});

it('lends the legacy server exporter to plugins that log through the host', async () => {
  const telemetry = {
    recordEvent: vi.fn(async () => undefined),
    recordWarning: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
    runInSpan: vi.fn(),
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  };
  const host = legacyHostTelemetry(telemetry as unknown as Parameters<typeof legacyHostTelemetry>[0], vi.fn());
  await Effect.runPromise(
    Effect.forEach(['Error', 'Warn', 'Info'] as const, (level) => Effect.logWithLevel(level)('po_test.' + level)).pipe(
      Effect.annotateLogs({ 'service.name': 'po-autocompact', 'failure.kind': 'unknown', api_key: 'synthetic-secret' }),
      Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
    ),
  );
  const attributes = { 'service.name': 'po-autocompact', 'failure.kind': 'unknown' };
  expect(telemetry.recordError.mock.calls).toEqual([['po_test.Error', undefined, attributes]]);
  expect(telemetry.recordWarning.mock.calls).toEqual([['po_test.Warn', undefined, attributes]]);
  expect(telemetry.recordEvent.mock.calls).toEqual([['po_test.Info', attributes]]);
  await host.flush();
  expect(telemetry.flush).toHaveBeenCalledOnce();
  expect(telemetry.shutdown).not.toHaveBeenCalled();
});

it.each([
  ['a disabled environment', { ...explicit, PO_TELEMETRY_BACKEND: 'effect', AGENT_TELEMETRY_DISABLED: 'true' }],
  ['no reachable endpoint', { PO_TELEMETRY_BACKEND: 'effect', PO_SANDBOX_NO_LOGSINK: '1' }],
])('keeps a non-exporting Effect pipeline for %s', async (_case, env) => {
  const options = await resolveHostTelemetry({ cwd: process.cwd(), env, notice: () => undefined });
  expect(options).toMatchObject({ endpointSource: 'none' });
  expect(options?.tracesUrl).toBeUndefined();
  expect(options?.logsUrl).toBeUndefined();
  expect(options?.localLogs).toBeUndefined();
});

it('drains redacted opt-in JSONL without any network destination', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'po-host-telemetry-'));
  const env = {
    PO_TELEMETRY_BACKEND: 'effect',
    PO_SANDBOX_NO_LOGSINK: '1',
    LOG_SINK_PI_FILE_FALLBACK: '1',
    PO_LOG_LEVEL: 'trace',
  };
  try {
    const options = await resolveHostTelemetry({ cwd, env, notice: () => undefined });
    expect(options).toMatchObject({ endpointSource: 'none' });
    expect(options?.localLogs).toBeDefined();
    const runtime = ManagedRuntime.make(NodeObservabilityLive(options!));
    try {
      const host = await runtime.runPromise(Effect.service(HostTelemetry));
      await runtime.runPromise(
        Effect.logWarning('po_test.local', new Error('synthetic-secret')).pipe(
          Effect.annotateLogs({ api_key: 'synthetic-secret' }),
          Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
        ),
      );
      await host.flush();
      await runtime.runPromise(
        Effect.forEach(['Fatal', 'Error', 'Debug', 'Trace', 'Info'] as const, (level) =>
          Effect.logWithLevel(level)(`po_test.${level.toLowerCase()}`),
        ).pipe(
          Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
          Effect.provideService(References.MinimumLogLevel, 'Trace'),
        ),
      );
    } finally {
      await runtime.dispose();
    }
    const text = await readFile(join(cwd, 'logs', 'telemetry', 'po-server.jsonl'), 'utf8');
    const rows = text
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
    expect(rows).toMatchObject([
      { level: 'warn', message: 'po_test.local Error' },
      { level: 'fatal', message: 'po_test.fatal' },
      { level: 'error', message: 'po_test.error' },
      { level: 'debug', message: 'po_test.debug' },
      { level: 'trace', message: 'po_test.trace' },
      { level: 'info', message: 'po_test.info' },
    ]);
    expect(text).not.toContain('synthetic-secret');
    expect(
      (await resolveHostTelemetry({ cwd, env: { ...env, OTEL_SDK_DISABLED: '1' }, notice: () => undefined }))
        ?.localLogs,
    ).toBeUndefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('keeps startup and flush available when the opt-in JSONL sink cannot open', async () => {
  const failure = vi.spyOn(nodeTelemetry, 'createNodeTelemetry').mockRejectedValueOnce(new Error('private path'));
  const notice = vi.fn();
  try {
    const options = await resolveHostTelemetry({
      cwd: process.cwd(),
      env: { PO_TELEMETRY_BACKEND: 'effect', PO_SANDBOX_NO_LOGSINK: '1', LOG_SINK_PI_FILE_FALLBACK: '1' },
      notice,
    });
    const runtime = ManagedRuntime.make(NodeObservabilityLive(options!));
    try {
      const host = await runtime.runPromise(Effect.service(HostTelemetry));
      await runtime.runPromise(
        Effect.logError('po_test.failed_sink').pipe(
          Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
        ),
      );
      await expect(host.flush()).resolves.toBeUndefined();
    } finally {
      await runtime.dispose();
    }
    expect(notice.mock.calls).toEqual([['Host telemetry could not open the local JSONL sink.']]);
  } finally {
    failure.mockRestore();
  }
});

it('selects one sanitized Effect pipeline from explicit signal endpoints', async () => {
  const options = await resolveHostTelemetry({
    cwd: process.cwd(),
    env: {
      ...explicit,
      PO_TELEMETRY_BACKEND: 'effect',
      LOG_SINK_PI_FILE_FALLBACK: '1',
      AGENT_SESSION_ID: 'session-must-not-ride-the-exporter',
    },
    notice: () => undefined,
  });
  expect(options).toMatchObject({
    serviceName: 'po-server',
    tracesUrl: 'http://127.0.0.1:4318/v1/traces',
    logsUrl: 'http://127.0.0.1:4318/v1/logs',
    headers: { 'x-agent': 'po-server' },
  });
  expect(options?.localLogs).toBeUndefined();
  expect(options?.sanitize.attributes({ api_key: 'secret', 'session.id': 'raw' })).toEqual({
    'session.id': expect.stringMatching(/^id_[0-9a-f]{8}$/u),
  });
});

it('drops debug/trace in legacyHostTelemetry at info default and routes Debug to recordDebug when debug is enabled', async () => {
  const makeTelemetry = () => ({
    recordEvent: vi.fn(async () => undefined),
    recordDebug: vi.fn(async () => undefined),
    recordWarning: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
    isLevelEnabled: () => true,
    runInSpan: async <T>(_name: string, _attributes: unknown, fn: () => Promise<T>) => fn(),
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  });

  const infoTelemetry = makeTelemetry();
  const infoHost = legacyHostTelemetry(infoTelemetry as never, () => undefined, { minimumLogLevel: 'info' });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.logDebug('po_test.dropped_debug');
      yield* Effect.logTrace('po_test.dropped_trace');
      yield* Effect.logInfo('po_test.kept_info');
    }).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([infoHost.logger])),
      Effect.provideService(References.MinimumLogLevel, 'All'),
    ),
  );
  expect(infoTelemetry.recordDebug).not.toHaveBeenCalled();
  expect(infoTelemetry.recordEvent).toHaveBeenCalledWith('po_test.kept_info', {});

  const debugTelemetry = makeTelemetry();
  const debugHost = legacyHostTelemetry(debugTelemetry as never, () => undefined, { minimumLogLevel: 'debug' });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.logDebug('po_test.kept_debug');
      yield* Effect.logTrace('po_test.dropped_trace_at_debug');
    }).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([debugHost.logger])),
      Effect.provideService(References.MinimumLogLevel, 'All'),
    ),
  );
  expect(debugTelemetry.recordDebug).toHaveBeenCalledTimes(1);
  expect(debugTelemetry.recordDebug).toHaveBeenCalledWith('po_test.kept_debug', {});
  expect(debugTelemetry.recordEvent).not.toHaveBeenCalled();
});

it.each(['legacy', 'effect'])('keeps %s startup local until a verified collector is bound', async (backend) => {
  const resolve = vi.spyOn(nodeTelemetry, 'resolveNodeTelemetryEndpoints');
  const notice = vi.fn();
  try {
    await using deferred = createDeferredHostTelemetry({
      cwd: process.cwd(),
      env: { PO_TELEMETRY_BACKEND: backend },
      notice,
    });
    const host = deferred.host;
    await deferred.server.runInSpan('startup', {}, async () => {
      await deferred.server.recordEvent('startup.stage');
      await host.flush();
      expect(resolve).not.toHaveBeenCalled();
      expect(host.endpointSource).toBe('none');
      await deferred.bind('http://127.0.0.1:4132');
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ discoverEndpoint: false }));
    expect(host.endpointSource).toBe('logsink');
    expect(host.endpoint).toBe('http://127.0.0.1:4132');
    expect(notice).not.toHaveBeenCalled();
  } finally {
    resolve.mockRestore();
  }
});

it('routes a previously borrowed logger to the file fallback only after binding', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'po-deferred-'));
  try {
    await using deferred = createDeferredHostTelemetry({
      cwd,
      env: { LOG_SINK_PI_FILE_FALLBACK: '1' },
      notice: vi.fn(),
    });
    const logger = deferred.host.logger;
    const log = (message: string) =>
      Effect.runPromise(Effect.logInfo(message).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger]))));
    await log('before.listen');
    await deferred.bind();
    await log('after.listen');
    await deferred.host.flush();
    const text = await readFile(join(cwd, 'logs', 'telemetry', 'po-server.jsonl'), 'utf8');
    expect(text).toContain('after.listen');
    expect(text).not.toContain('before.listen');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
