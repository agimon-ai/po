import { PO_API_CALLER_LOCALITY_HEADER } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { type Context, Effect, Exit, Tracer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { createRemoteApi } from '../../../src/services/remoteApi';
import { acquireRemoteTimer } from '../../../src/services/remoteJobs';

function invocation(tracer: Tracer.Tracer): Context.Service.Shape<typeof PoInvocation> {
  return {
    runExit: (program, options) => Effect.runPromiseExit(Effect.withTracer(program, tracer), options),
  };
}

function mount() {
  const fetch = vi.fn(async (_request: Request) => Response.json({ ok: true }));
  return { fetch, handler: createRemoteApi({ fetch }).start({ scope: 'host', onNotice: vi.fn() }) };
}

describe('remoteApi', () => {
  it('denies a sealed remote caller before reaching Remote Control', async () => {
    const { fetch, handler } = mount();

    const response = await handler.fetch(
      new Request('http://localhost/devices', { headers: { [PO_API_CALLER_LOCALITY_HEADER]: 'remote' } }),
    );

    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards a local caller to Remote Control', async () => {
    const { fetch, handler } = mount();

    const response = await handler.fetch(
      new Request('http://localhost/devices?all=1', { headers: { [PO_API_CALLER_LOCALITY_HEADER]: 'local' } }),
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0].url).toBe('http://po.local/api/remote/devices?all=1');
  });

  it('denies a foreign origin', async () => {
    const { fetch, handler } = mount();

    const response = await handler.fetch(
      new Request('http://localhost/devices', { headers: { origin: 'https://evil.example' } }),
    );

    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('borrows telemetry for a mounted state read and interrupts it on close', async () => {
    const spans: Tracer.Span[] = [];
    let failTracing = false;
    const tracer = Tracer.make({
      span(options) {
        if (failTracing) throw new Error('tracer unavailable');
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const refusal = Response.json({ error: 'refused' }, { status: 403 });
    const fetch = vi.fn(async (_request: Request) => refusal);
    const mounted = mountPackageApi(createRemoteApi({ fetch }, invocation(tracer)));
    const url = `${mounted.mountPath}/tunnel/state?private=value`;
    try {
      await expect(mounted.fetch(url)).resolves.toBe(refusal);
      expect(spans.map((span) => [span.name, [...span.attributes]])).toEqual([['po_remote.read_state', []]]);
      const failure = new Error('gateway unavailable');
      fetch.mockRejectedValueOnce(failure).mockRejectedValueOnce('foreign rejection');
      await expect(mounted.fetch(url)).rejects.toBe(failure);
      await expect(mounted.fetch(url)).rejects.toMatchObject({
        message: 'Remote Control state could not be read.',
        cause: 'foreign rejection',
      });
      failTracing = true;
      await expect(mounted.fetch(url)).resolves.toBe(refusal);
      fetch.mockImplementationOnce(() => new Promise(() => {}));
      const pending = mounted.fetch(url);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
      const signal = fetch.mock.calls[4]![0].signal;
      mounted.close();
      expect((await pending).status).toBe(503);
      expect(signal.aborted).toBe(true);
      expect((await mounted.fetch(url)).status).toBe(503);
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      mounted.close();
    }
  });
});

it('cancels replaced deadlines and drains the host sweep and pending jobs across remounts', async () => {
  const events: string[] = [];
  const program = Effect.gen(function* () {
    for (const generation of ['first', 'second']) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const timer = yield* acquireRemoteTimer;
          const cancel = timer(() => events.push('stale'), 5);
          cancel();
          timer(() => events.push(generation), 5);
          const stop = timer(() => events.push('cancelled'), 15);
          timer(() => events.push('sweep'), 10, true);
          timer(() => events.push('late'), 40);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust(10);
          stop();
          yield* TestClock.adjust(10);
        }),
      );
      yield* TestClock.adjust(100);
    }
  });
  const exit = await invocation(Tracer.nativeTracer).runExit(Effect.provide(program, TestClock.layer()));
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(events).toEqual(['first', 'sweep', 'sweep', 'second', 'sweep', 'sweep']);
});
