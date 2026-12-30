import { Effect, Exit, Logger, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createMetricsForwarder as buildForwarder } from '../../../src/services/metricsForwarder';
import type { LogMetricsEntry, LogMetricsService } from '../../../src/services/metricsStore/type';
import { createMetricsForwarder } from '../../helpers/telemetryScope';

const CANARY = 'CANARY-SECRET-VALUE';

function boundService(record: LogMetricsService['record'] = async () => {}) {
  const service = {
    record: vi.fn<LogMetricsService['record']>(record),
    query: vi.fn<LogMetricsService['query']>(),
  };
  return service satisfies LogMetricsService;
}

function delivered(service: ReturnType<typeof boundService>): LogMetricsEntry[][] {
  return service.record.mock.calls.map(([entries]) => [...entries]);
}

describe('createMetricsForwarder', () => {
  it('does nothing on a host that bound no metrics service', async () => {
    const resolve = vi.fn(() => undefined);
    const onDiagnostic = vi.fn();
    const forwarder = createMetricsForwarder({ resolve, onDiagnostic });

    forwarder.record('po.turn.finished', { 'gen_ai.usage.total_tokens': 5 });
    await forwarder.flush();

    expect(resolve).toHaveBeenCalled();
    expect(onDiagnostic).not.toHaveBeenCalled();
  });

  it('sends the records of one tick as one batch of fixed attributes, stamped when they were observed', async () => {
    const service = boundService();
    let now = 1_000;
    const forwarder = createMetricsForwarder({ resolve: () => service, now: () => now });

    forwarder.record('po.turn.finished', {
      'po.session.id': 'id_0000000a',
      'gen_ai.usage.total_tokens': 5,
      'tool.name': 'bash',
      prompt: `PROMPT ${CANARY}`,
      nested: { secret: CANARY },
      list: [CANARY],
      missing: undefined,
    });
    now = 2_000;
    forwarder.record('po.agent.started', { 'po.session.id': 'id_0000000a' });
    await vi.waitFor(() => expect(service.record).toHaveBeenCalledTimes(1));

    expect(delivered(service)).toEqual([
      [
        {
          at: 1_000,
          event: 'po.turn.finished',
          attributes: { 'po.session.id': 'id_0000000a', 'gen_ai.usage.total_tokens': 5, 'tool.name': 'bash' },
        },
        { at: 2_000, event: 'po.agent.started', attributes: { 'po.session.id': 'id_0000000a' } },
      ],
    ]);
    expect(JSON.stringify(delivered(service))).not.toContain(CANARY);
  });

  it('starts a new batch for records that arrive after a flush', async () => {
    const service = boundService();
    const forwarder = createMetricsForwarder({ resolve: () => service });

    forwarder.record('po.agent.started', {});
    await vi.waitFor(() => expect(service.record).toHaveBeenCalledTimes(1));
    forwarder.record('po.agent.finished', {});
    await vi.waitFor(() => expect(service.record).toHaveBeenCalledTimes(2));

    expect(delivered(service).map((batch) => batch.map((item) => item.event))).toEqual([
      ['po.agent.started'],
      ['po.agent.finished'],
    ]);
  });

  it('splits a burst into batches the service accepts', async () => {
    const service = boundService();
    const forwarder = createMetricsForwarder({ resolve: () => service });

    for (let index = 0; index < 1_200; index += 1) forwarder.record('po.agent.started', {});
    await forwarder.flush();

    expect(delivered(service).map((batch) => batch.length)).toEqual([500, 500, 200]);
  });

  it('reports a service failure as a diagnostic and keeps forwarding', async () => {
    let calls = 0;
    const service = boundService(async () => {
      calls += 1;
      if (calls === 1) throw new Error(`owner unreachable ${CANARY}`);
    });
    const onDiagnostic = vi.fn();
    const forwarder = createMetricsForwarder({ resolve: () => service, onDiagnostic });

    forwarder.record('po.agent.started', {});
    await forwarder.flush();
    forwarder.record('po.agent.finished', {});
    await forwarder.flush();

    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    expect(onDiagnostic).toHaveBeenCalledWith('Metrics could not be recorded.');
    expect(onDiagnostic.mock.calls.flat().join(' ')).not.toContain(CANARY);
    expect(service.record).toHaveBeenCalledTimes(2);
  });

  it('reports a broken diagnostic without leaking its error or stopping delivery', async () => {
    const service = boundService();
    service.record.mockRejectedValueOnce(new Error(CANARY));
    const logs: unknown[] = [];
    const logger = Logger.make(({ message }) => logs.push(message));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const forwarder = yield* buildForwarder({
            resolve: () => service,
            onDiagnostic() {
              throw new Error(CANARY);
            },
          });
          forwarder.record('po.agent.started', {});
          yield* Effect.promise(() => forwarder.flush());
          forwarder.record('po.agent.finished', {});
          yield* Effect.promise(() => forwarder.flush());
        }),
      ).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logs.flat()).toEqual(['Metrics diagnostic callback failed.']);
    expect(service.record).toHaveBeenCalledTimes(2);
  });
  it('sends records only once a service is bound, and drops those the host could not keep', async () => {
    const service = boundService();
    let bound: LogMetricsService | undefined;
    const forwarder = createMetricsForwarder({ resolve: () => bound });

    forwarder.record('po.agent.started', {});
    await forwarder.flush();
    bound = service;
    forwarder.record('po.agent.finished', {});
    await forwarder.flush();

    expect(delivered(service).map((batch) => batch.map((item) => item.event))).toEqual([['po.agent.finished']]);
  });

  it('drops a batch whose service was unbound before it was sent', async () => {
    const service = boundService();
    let bound: LogMetricsService | undefined = service;
    const forwarder = createMetricsForwarder({ resolve: () => bound });

    forwarder.record('po.agent.started', {});
    bound = undefined;
    await forwarder.flush();

    expect(service.record).not.toHaveBeenCalled();
  });
});

it('drains slow batches in order before closing the scope', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = boundService(async () => gate);
  const scope = Scope.makeUnsafe();
  const forwarder = Effect.runSync(Scope.provide(buildForwarder({ resolve: () => service }), scope));
  forwarder.record('po.agent.started', { prompt: CANARY });
  await vi.waitFor(() => expect(service.record).toHaveBeenCalledTimes(1));
  forwarder.record('po.agent.finished', {});
  const flushed = vi.fn();
  const flushing = forwarder.flush().then(flushed);
  const closed = vi.fn();
  const closing = Effect.runPromise(Scope.close(scope, Exit.void)).then(closed);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(service.record).toHaveBeenCalledTimes(1);
  expect(flushed).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  release();
  await closing;
  await flushing;
  expect(
    delivered(service)
      .flat()
      .map((entry) => entry.event),
  ).toEqual(['po.agent.started', 'po.agent.finished']);
  expect(JSON.stringify(delivered(service))).not.toContain(CANARY);
});
