import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage } from '@agimon-ai/po-agent';
import { HostTelemetry } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT as context, spanTraceContext, withSpan } from '@agimon-ai/po-contract/context';
import { ObservabilityLive } from '@agimon-ai/po-contract/observability';
import { createNodePlatform, NodeObservabilityLive } from '@agimon-ai/po-host-node';
import {
  errorAttributes,
  OperationCancelledError,
  safeCallbackFailureMessage,
  sanitizeTelemetryAttributes,
} from '@agimon-ai/po-logsink/telemetry/core';
import { createModels } from '@earendil-works/pi-ai';
import { Context, Effect, Logger, ManagedRuntime, Metric, References, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { PoInvocation } from '../../src/schemas/pluginAbi';
import { PoServerScope } from '../../src/server/serverScope';
import { hostTelemetryBackend, hostTelemetryContext, runWithHostTelemetry } from '../../src/services/hostTelemetry';
import { createPoTelemetry } from '../../src/services/poTelemetry';
import { createPoServerHost } from '../../src/services/serverHost';
import { createServerTelemetry } from '../../src/services/serverTelemetry';
import { createServerTelemetry as createEdgeServerTelemetry } from '../../src/services/serverTelemetry/index.edge';
import type { PoTelemetryRecord } from '../../src/types/telemetry';

const SENTINEL = 'sk-live-SENTINEL-4242';

interface OtlpSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: { key: string; value: { stringValue?: string } }[];
  status?: { code: number; message?: string };
  events: { name: string; attributes?: OtlpSpan['attributes'] }[];
  links: { traceId: string; spanId: string }[];
}
interface OtlpLogRecord {
  traceId?: string;
  spanId?: string;
  body?: { stringValue?: string };
  attributes: { key: string; value: { stringValue?: string } }[];
}

async function collector(respond = true) {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      bodies.push(body);
      if (respond) response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    bodies,
    close: () =>
      new Promise<void>((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      }),
  };
}

function exported(bodies: readonly string[]) {
  const payloads = bodies.map((body) => JSON.parse(body) as Record<string, unknown[]>);
  const spans = payloads.flatMap((payload) =>
    ((payload.resourceSpans ?? []) as { scopeSpans: { spans: OtlpSpan[] }[] }[]).flatMap((resource) =>
      resource.scopeSpans.flatMap((scope) => scope.spans),
    ),
  );
  const logs = payloads.flatMap((payload) =>
    ((payload.resourceLogs ?? []) as { scopeLogs: { logRecords: OtlpLogRecord[] }[] }[]).flatMap((resource) =>
      resource.scopeLogs.flatMap((scope) => scope.logRecords),
    ),
  );
  return { spans, logs };
}

it('exports facade and Effect records through one sanitized host pipeline that outlives its borrowers', async () => {
  const sink = await collector();
  const runtime = ManagedRuntime.make(
    NodeObservabilityLive({
      serviceName: 'po-server',
      tracesUrl: `${sink.url}/v1/traces`,
      logsUrl: `${sink.url}/v1/logs`,
      endpointSource: 'env',
      sanitize: {
        attributes: sanitizeTelemetryAttributes,
        error: errorAttributes,
        callbackFailureMessage: safeCallbackFailureMessage,
      },
    }),
  );
  try {
    const host = await runtime.runPromise(Effect.service(HostTelemetry));
    for (const consoleLogs of [false, true]) {
      const context = hostTelemetryContext({ ...host, consoleLogs });
      const loggers = Context.get(context, Logger.CurrentLoggers);
      expect(loggers.has(host.logger)).toBe(true);
      expect(loggers.has(Logger.defaultLogger)).toBe(consoleLogs);
    }
    const records: PoTelemetryRecord[] = [];
    const telemetryFactory = vi.fn();
    const pi = createPoTelemetry({
      serviceName: 'pi',
      env: { AGENT_SESSION_ID: 'one' },
      backend: hostTelemetryBackend(host, 'pi'),
      telemetryFactory,
      onRecord: (record) => records.push(record),
    });
    const server = createServerTelemetry({ env: { AGENT_SESSION_ID: 'two' }, warn: () => undefined, host });

    const failure = Object.assign(new Error(`failed with ${SENTINEL}`), { code: 'E_SYNTHETIC' });
    expect(safeCallbackFailureMessage(new Error('Po telemetry callback failed: Error'))).toBeUndefined();
    await expect(
      pi.runInSpan('po_test.span', { secret: SENTINEL }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    const cancelled = new OperationCancelledError({});
    await expect(
      pi.runInSpan('po_test.cancelled', {}, async () => {
        throw cancelled;
      }),
    ).rejects.toBe(cancelled);
    await pi.recordWarning('po_test.warning', new Error(SENTINEL), { token: SENTINEL, outcome: 'warned' });
    expect(records.map((record) => record.event)).toEqual(['po_test.warning']);
    // A borrower's shutdown never closes the host pipeline the other borrowers still use.
    await pi.shutdown();
    await server.recordEvent('po_test.after_borrower_shutdown');
    await Effect.runPromise(
      Effect.logWarning('cleanup failed', new Error(SENTINEL)).pipe(
        Effect.annotateLogs({ api_key: SENTINEL, 'plugin.name': 'demo' }),
        Effect.withSpan('po_test.effect'),
        Effect.withTracer(host.tracer),
        Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
      ),
    );
    const linked = Tracer.externalSpan({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) });
    await runtime.runPromise(
      Effect.gen(function* () {
        const span = yield* Effect.currentSpan;
        span.addLinks([{ span: linked, attributes: { token: SENTINEL, outcome: 'added' } }]);
      }).pipe(
        Effect.withSpan('po_test.links', {
          links: [{ span: linked, attributes: { token: SENTINEL, outcome: 'created' } }],
        }),
        Effect.withTracer(host.tracer),
      ),
    );
    await host.flush();
    // Queued but never flushed: disposing the host runtime must still drain it.
    await server.recordEvent('po_test.final_drain');
    await server.shutdown();
    await runtime.dispose();

    const outbound = sink.bodies.join('\n');
    expect(telemetryFactory).not.toHaveBeenCalled();
    expect(outbound).not.toContain(SENTINEL);
    expect(outbound).not.toMatch(/\n\s+at /u);
    expect(outbound).toContain('po_test.after_borrower_shutdown');
    expect(outbound).toContain('po_test.final_drain');

    const { spans, logs } = exported(sink.bodies);
    const failed = spans.find((span) => span.name === 'po_test.span');
    const message = 'Po telemetry callback failed: Error (E_SYNTHETIC)';
    const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    expect(failed?.status).toMatchObject({ code: 2, message });
    expect(failed?.attributes).toContainEqual(attribute('agent.name', 'pi'));
    expect(failed?.events.find((event) => event.name === 'exception')?.attributes).toEqual(
      expect.arrayContaining([
        attribute('exception.message', message),
        attribute('exception.stacktrace', `Error: ${message}`),
      ]),
    );
    expect(logs.find((log) => log.body?.stringValue === 'po_test.warning')?.attributes).toContainEqual(
      attribute('agent.name', 'pi'),
    );
    expect(logs.find((log) => log.body?.stringValue === 'po_test.final_drain')?.attributes).toContainEqual(
      attribute('agent.name', 'po-server'),
    );
    expect(spans.find((span) => span.name === 'po_test.links')?.links).toHaveLength(2);
    const effectSpan = spans.find((span) => span.name === 'po_test.effect');
    const effectLog = logs.find((log) => log.body?.stringValue?.startsWith('cleanup failed'));
    expect(effectLog).toMatchObject({ traceId: effectSpan?.traceId, spanId: effectSpan?.spanId });
    const serviceName = (log: OtlpLogRecord) =>
      log.attributes.find((attribute) => attribute.key === 'service.name')?.value.stringValue;
    expect(logs.filter((log) => log.body?.stringValue === 'po_test.warning').map(serviceName)).toEqual(['pi']);
    expect(logs.filter((log) => log.body?.stringValue === 'po_test.final_drain').map(serviceName)).toEqual([
      'po-server',
    ]);
  } finally {
    await sink.close();
  }
});

it('exports cumulative metrics only when the portable pipeline has an explicit metrics URL', async () => {
  const sink = await collector();
  try {
    for (const enabled of [false, true]) {
      const runtime = ManagedRuntime.make(
        ObservabilityLive({
          serviceName: 'po-test',
          endpointSource: 'env',
          resourceAttributes: { 'test.host': 'edge' },
          ...(enabled ? { metricsUrl: `${sink.url}/v1/metrics` } : {}),
          sanitize: { attributes: sanitizeTelemetryAttributes, error: errorAttributes },
        }),
      );
      try {
        const host = await runtime.runPromise(HostTelemetry);
        await runtime.runPromise(Metric.update(Metric.counter('po_test.portable_counter'), 1));
        await host.flush();
      } finally {
        await runtime.dispose();
      }
      if (!enabled) expect(sink.bodies).toEqual([]);
    }
    const payload = sink.bodies.join('\n');
    expect(payload).toContain('po_test.portable_counter');
    expect(payload).toContain('"aggregationTemporality":2');
    expect(payload).toContain('test.host');
    expect(payload).not.toContain('process.pid');
  } finally {
    await sink.close();
  }
});

it('bounds the wait for a collector that accepts the record but never responds', async () => {
  const sink = await collector(false);
  const runtime = ManagedRuntime.make(
    ObservabilityLive({
      serviceName: 'po-test',
      endpointSource: 'env',
      logsUrl: `${sink.url}/v1/logs`,
      tracesUrl: `${sink.url}/v1/traces`,
      flushTimeout: '500 millis',
      sanitize: { attributes: sanitizeTelemetryAttributes, error: errorAttributes },
    }),
  );
  try {
    const host = await runtime.runPromise(HostTelemetry);
    const server = createServerTelemetry({ env: {}, warn: () => undefined, host });
    await server.runInSpan('po_test.hung_span', {}, () => server.recordEvent('po_test.hung_collector'));
    const started = performance.now();
    await runtime.dispose();
    expect(performance.now() - started).toBeLessThan(900);
    const { spans, logs } = exported(sink.bodies);
    expect(spans.filter((span) => span.name === 'po_test.hung_span')).toHaveLength(1);
    expect(logs.filter((log) => log.body?.stringValue === 'po_test.hung_collector')).toHaveLength(1);
  } finally {
    await runtime.dispose();
    await sink.close();
  }
});

it('reports an unavailable collector on the raw notice channel and still shuts down promptly', async () => {
  const sink = await collector();
  await sink.close();
  const notices: string[] = [];
  const runtime = ManagedRuntime.make(
    NodeObservabilityLive({
      serviceName: 'po-server',
      logsUrl: `${sink.url}/v1/logs`,
      endpointSource: 'env',
      notice: (message) => notices.push(message),
      sanitize: { attributes: sanitizeTelemetryAttributes, error: errorAttributes },
    }),
  );
  const host = await runtime.runPromise(Effect.service(HostTelemetry));
  const server = createServerTelemetry({ env: {}, warn: () => undefined, host });
  await server.recordEvent('po_test.unreachable');
  const started = Date.now();
  await host.flush();
  await runtime.dispose();
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(notices.some((notice) => notice.startsWith('Host telemetry: Disabling exporter'))).toBe(true);
}, 15_000);

it('lends the served host tracer and logger to generations in the subtree below it', async () => {
  const sink = await collector();
  const runtime = ManagedRuntime.make(
    NodeObservabilityLive({
      serviceName: 'po-server',
      tracesUrl: `${sink.url}/v1/traces`,
      logsUrl: `${sink.url}/v1/logs`,
      endpointSource: 'env',
      sanitize: { attributes: sanitizeTelemetryAttributes, error: errorAttributes },
    }),
  );
  try {
    const host = await runtime.runPromise(Effect.service(HostTelemetry));
    const workspace = await PoServerScope.open('workspace');
    const workspaceHost = createPoServerHost({
      scope: 'workspace',
      context: { scope: 'workspace', workspaceId: 'w1', cwd: '/repo', onNotice: vi.fn() },
    });
    await workspace.serve({ host: workspaceHost, platform: { ...createNodePlatform(), telemetry: host } });
    // The session level is served without telemetry of its own, so it borrows the workspace level's.
    const session = await PoServerScope.open('session', workspace);
    const sessionHost = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', sessionId: 's1', cwd: '/repo', onNotice: vi.fn() },
    });
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    const capture = vi.fn<(invocation: Context.Service.Shape<typeof PoInvocation>) => void>();
    const root = defineRoot(
      Effect.service(PoInvocation).pipe(Effect.tap((invocation) => Effect.sync(() => capture(invocation)))),
    );
    await session.install([
      defineEffectServerPlugin({ name: 'traced', session: { roots: [root], contributions: {} } }),
    ]);
    const [[invocation]] = capture.mock.calls;
    const traceId = 'a'.repeat(32);
    const parentSpanId = 'b'.repeat(16);
    const called = vi.fn();
    const result = await invocation.runExit(
      Effect.logInfo('po_test.generation').pipe(
        Effect.annotateLogs({ api_key: SENTINEL }),
        Effect.andThen(Effect.sync(called)),
        Effect.andThen(Effect.fail('typed')),
        Effect.withSpan('po_test.generation', { attributes: { token: SENTINEL } }, { captureStackTrace: false }),
      ),
      { parent: { traceparent: `00-${traceId}-${parentSpanId}-01` } },
    );
    expect(result).toMatchObject({ _tag: 'Failure', cause: { reasons: [{ _tag: 'Fail', error: 'typed' }] } });
    expect(called).toHaveBeenCalledOnce();
    await workspace.dispose();
    sessionHost.dispose();
    workspaceHost.dispose();
    await host.flush();
    await runtime.dispose();

    const { spans, logs } = exported(sink.bodies);
    const mounted = spans.filter((candidate) => candidate.name === 'po_test.generation');
    expect(mounted).toHaveLength(1);
    const [span] = mounted;
    // The pre-PoInvocation mounted root emitted the same normalized OTLP records for this workload.
    expect(span).toMatchObject({
      traceId,
      parentSpanId,
      status: { code: 2, message: 'StringError' },
      links: [],
      events: [expect.objectContaining({ name: 'exception' })],
    });
    expect(sink.bodies.join('\n')).not.toContain(SENTINEL);
    const matchingLogs = logs.filter((log) => log.body?.stringValue === 'po_test.generation');
    expect(matchingLogs).toHaveLength(1);
    expect(matchingLogs[0]).toMatchObject({ traceId, spanId: span?.spanId, severityNumber: 9 });
    const payloads: unknown[] = sink.bodies.map((body) => JSON.parse(body));
    const resource = expect.objectContaining({
      resource: expect.objectContaining({
        attributes: expect.arrayContaining([{ key: 'service.name', value: { stringValue: 'po-server' } }]),
      }),
    });
    for (const signal of ['resourceSpans', 'resourceLogs']) {
      expect(payloads).toContainEqual(expect.objectContaining({ [signal]: expect.arrayContaining([resource]) }));
    }
  } finally {
    await sink.close();
  }
});

const Done = defineTask<Record<string, never>, { phase: 'run' }, null>({
  name: 'test.hostTelemetry.done',
  version: 1,
  initial: () => ({ phase: 'run' }),
  phases: {
    run: async (_task, runtime, ctx) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx),
  },
  abort: async (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
});

it('exports durable phase spans, events, links and restored parents at the OTLP payload boundary', async () => {
  const sink = await collector();
  const runtime = ManagedRuntime.make(
    NodeObservabilityLive({
      serviceName: 'po-server',
      tracesUrl: `${sink.url}/v1/traces`,
      endpointSource: 'env',
      sanitize: { attributes: sanitizeTelemetryAttributes, error: errorAttributes },
    }),
  );
  try {
    const host = await runtime.runPromise(Effect.service(HostTelemetry));
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'tasks', tasks: [Done] }));
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: createModels(), registry, tracer: host.tracer },
      context,
    );
    const root = await harness.root(context);
    await runtime.runPromise(
      Effect.useSpan('po_test.caller', (caller) =>
        Effect.promise(async () => {
          const linked = spanTraceContext(caller)!;
          const task = await root.commit(
            (tx) =>
              tx.createTask(
                Done,
                {},
                {
                  ownership: { kind: 'conversation' },
                  links: [linked, { traceparent: 'invalid' }],
                },
              ),
            withSpan(caller, context),
          );
          harness.resume();
          await harness.waitForTask(task, context);
        }),
      ).pipe(Effect.withTracer(host.tracer)),
    );
    await harness.close(context);
    await host.flush();
    await runtime.dispose();

    const { spans } = exported(sink.bodies);
    const named = (name: string) => spans.find((span) => span.name === name);
    const phase = named('pi.durable.phase');
    const caller = named('po_test.caller');
    expect(phase?.attributes.map((attribute) => attribute.key)).toContain('task.name');
    expect(phase).toMatchObject({ traceId: caller?.traceId, parentSpanId: caller?.spanId });
    expect(phase?.links).toEqual([expect.objectContaining({ traceId: caller?.traceId, spanId: caller?.spanId })]);
    const snapshot = Effect.runSync(Metric.snapshot);
    expect(
      snapshot.find(
        (metric) => metric.id === 'pi.durable.tasks.active' && metric.attributes?.task === Done.definition.name,
      )?.state,
    ).toMatchObject({ count: 0 });
  } finally {
    await sink.close();
  }
});

it('binds MinimumLogLevel and unified consoleLogs in hostTelemetryContext, hostTelemetryBackend, and runWithHostTelemetry', async () => {
  const unbound = hostTelemetryContext(undefined);
  expect(Context.get(unbound, References.MinimumLogLevel)).toBe('Info');

  const captured: Array<{ level: string; message: unknown }> = [];
  const host = {
    tracer: Tracer.make({ span: () => ({}) as Tracer.Span }),
    logger: Logger.make((options) => {
      captured.push({ level: options.logLevel, message: options.message });
    }),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };

  // consoleLogs defaults to false when omitted (unified consoleLogs === true check).
  const defaultCtx = hostTelemetryContext(host);
  const defaultLoggers = Context.get(defaultCtx, Logger.CurrentLoggers);
  expect(defaultLoggers.has(host.logger)).toBe(true);
  expect(defaultLoggers.has(Logger.defaultLogger)).toBe(false);
  expect(Context.get(defaultCtx, References.MinimumLogLevel)).toBe('Info');

  const warnCtx = hostTelemetryContext({ ...host, consoleLogs: true, minimumLogLevel: 'warn' });
  expect(Context.get(warnCtx, Logger.CurrentLoggers).has(Logger.defaultLogger)).toBe(true);
  expect(Context.get(warnCtx, References.MinimumLogLevel)).toBe('Warn');

  // runWithHostTelemetry honors minimumLogLevel.
  runWithHostTelemetry({ ...host, minimumLogLevel: 'info' }, Effect.logDebug('dropped-debug'));
  runWithHostTelemetry({ ...host, minimumLogLevel: 'info' }, Effect.logInfo('admitted-info'));
  expect(captured.map((entry) => entry.level)).toEqual(['Info']);

  // hostTelemetryBackend short-circuits below minimumLogLevel and forwards enabled levels.
  captured.length = 0;
  const infoBackend = hostTelemetryBackend({ ...host, minimumLogLevel: 'info' }, 'po-server');
  infoBackend.log('trace', 'po_test.trace_dropped', {});
  infoBackend.log('debug', 'po_test.debug_dropped', {});
  infoBackend.log('info', 'po_test.info_admitted', {});
  await Promise.resolve();
  expect(captured.map((entry) => entry.level)).toEqual(['Info']);

  captured.length = 0;
  const traceBackend = hostTelemetryBackend({ ...host, minimumLogLevel: 'trace' }, 'po-server');
  traceBackend.log('trace', 'po_test.trace_admitted', {});
  traceBackend.log('debug', 'po_test.debug_admitted', {});
  await Promise.resolve();
  expect(captured.map((entry) => entry.level)).toEqual(['Trace', 'Debug']);

  // Edge companion exposes matching ServerTelemetry surface.
  const edge = createEdgeServerTelemetry({ minimumLogLevel: 'debug' });
  expect(edge.isLevelEnabled('info')).toBe(false);
  await expect(edge.recordTrace('po_test.edge_trace')).resolves.toBeUndefined();
  await expect(edge.recordDebug('po_test.edge_debug')).resolves.toBeUndefined();
});
