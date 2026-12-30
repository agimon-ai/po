/**
 * Effect's built-in OTLP exporters write into a real log-sink database: the warning a span logs is stored with
 * that span's trace and span ids, and a failed span keeps its exception event's class and message.
 */
import type { AddressInfo } from 'node:net';

import { serve } from '@hono/node-server';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { OtlpExporter, OtlpLogger, OtlpSerialization, OtlpTracer } from 'effect/observability';
import { expect, it } from 'vitest';

import { createNodeLogSinkHost } from '../src/bin/nodeHost.js';
import { createContainer, LogQueryServiceTag, LogSinkHostTag, LogStorageServiceTag } from '../src/container/index.js';
import { createHttpServer } from '../src/server/http.js';

it('stores a span and the warning it logged with one correlated trace', async () => {
  const container = createContainer(Layer.succeed(LogSinkHostTag, createNodeLogSinkHost()));
  await container.get(LogStorageServiceTag).initializeDatabase(':memory:', true);
  const server = serve({ fetch: createHttpServer(container).fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((ready) => server.once('listening', () => ready()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resource = { serviceName: 'po-server' };
  const exporters = Layer.mergeAll(
    OtlpTracer.layer({ url: `${base}/v1/traces`, resource }),
    OtlpLogger.layer({ url: `${base}/v1/logs`, resource, excludeLogSpans: true }),
  ).pipe(Layer.provide(Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer)));

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.logWarning('binding finalizer failed', 3).pipe(Effect.withSpan('po_server.binding'));
        yield* Effect.exit(Effect.fail(new TypeError('upstream refused')).pipe(Effect.withSpan('po_server.failing')));
        yield* (yield* OtlpExporter.Flusher).flush;
      }).pipe(Effect.provide(exporters)),
    );

    const rows = await container.get(LogQueryServiceTag).filterByService('po-server');
    const span = rows.find((row) => row.message === '[SPAN] po_server.binding');
    const warning = rows.find((row) => row.message === 'binding finalizer failed 3');
    const failed = rows.find((row) => row.message === '[SPAN] po_server.failing');
    expect(span).toBeDefined();
    expect(warning).toMatchObject({ level: 'warn', traceId: span?.traceId, spanId: span?.spanId });
    expect(failed).toMatchObject({ level: 'error', errorType: 'TypeError', errorMessage: 'upstream refused' });
  } finally {
    await new Promise<void>((closed) => server.close(() => closed()));
  }
});
