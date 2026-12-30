import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PoChannelsContract } from '../../../../src/schemas/protocolChannelsContract';
import { PoHubContract } from '../../../../src/schemas/protocolHubContract';
import { createModelGatewayContainer } from '../../../../src/services/modelGatewayContainer';
import { runModelGateway } from '../../../../src/services/modelGatewayHost';
import { hostRuntime, memoryPeer, newHub, sessionHost, tick } from './modelGatewaySupport';

// Phase 0 metric baseline for the model gateway. Counts are event-driven (no wall-clock assertions) and record
// today's behavior so Phase 2A can prove its bounds: the host pulls the whole upstream answer into memory while the
// container has acknowledged nothing.
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const context = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] } as never;

async function stalledGateway(chunks: number) {
  const hub = newHub();
  const container = createModelGatewayContainer({ hub, catalogTimeoutMs: 2_000 });
  hub.register({ id: 's1', name: 'One', cwd: '/w', createdAt: 'now', host: sessionHost('s1') });
  const peer = memoryPeer(hub);
  cleanups.push(
    () => peer.close(),
    () => hub.close(),
    () => container.dispose(),
  );
  const { client } = await peer.dial();
  cleanups.push(() => client.dispose());
  const hubRef = client.hold(PoHubContract, {});
  await hubRef.ready;
  const channels = await client.get(PoChannelsContract, { sessionId: 's1' });
  const host = hostRuntime({ chunks });
  let pulled = 0;
  const streamSimple = host.runtime.streamSimple;
  host.runtime.streamSimple = ((...input: Parameters<typeof streamSimple>) => {
    const source = streamSimple(...input);
    const iterator = source[Symbol.asyncIterator]();
    return Object.assign(Object.create(source), {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const next = await iterator.next();
          if (!next.done) pulled += 1;
          return next;
        },
      }),
    }) as AssistantMessageEventStream;
  }) as typeof streamSimple;
  let pushes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const invoke = hubRef.invoke.bind(hubRef) as (call: never) => Promise<unknown>;
  const controller = new AbortController();
  const runner = runModelGateway({
    hub: {
      invoke: (async (call: never) => {
        if ((call as { method: string }).method === 'push') {
          pushes += 1;
          await gate;
        }
        return invoke(call);
      }) as never,
      onStatus: (listener) => hubRef.onStatus(listener),
      get status() {
        return hubRef.status;
      },
    },
    channels,
    modelRuntime: host.runtime,
    caps: { pushTimeoutMs: 5_000, batchEvents: 3 },
    signal: controller.signal,
  });
  cleanups.push(() => controller.abort());
  await runner.attached;
  await container.ready();
  const model = container.modelRuntime.getModel('test', 'm1')!;
  return { container, host, runner, model, release, pulled: () => pulled, pushes: () => pushes };
}

describe('model gateway metric baseline', () => {
  it('pulls the whole upstream answer while no push is acknowledged (unbounded host buffer)', async () => {
    const chunks = 200;
    const t = await stalledGateway(chunks);
    const stream = t.container.modelRuntime.streamSimple(t.model, context);
    // start + text_start + deltas + text_end + done
    const total = chunks + 4;
    await vi.waitFor(() => expect(t.pulled()).toBe(total));
    expect(t.pushes()).toBe(1);
    expect(t.runner.running()).toHaveLength(1);
    expect(t.container.pending()).toHaveLength(1);
    t.release();
    const deltas: string[] = [];
    for await (const event of stream) if (event.type === 'text_delta') deltas.push(event.delta);
    expect(deltas).toHaveLength(chunks);
    await vi.waitFor(() => expect(t.runner.running()).toEqual([]));
    await tick();
  });
});
