import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';

import { bindGenerationContext } from '../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import {
  generationContext,
  leasedApi,
  leasedTool,
  makeGenerationGate,
  toolOperationKey,
} from '../../src/server/generationGate';
import { createPoServerHost } from '../../src/services/serverHost';

it('binds only the live native lease to its caller even when execution fails', async () => {
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's', cwd: '/repo', onNotice: vi.fn() },
  });
  const caller = new AbortController();
  let leased: AbortSignal | undefined;
  try {
    const tool = leasedTool(
      {
        name: 'native',
        label: 'Native',
        description: 'test',
        parameters: Type.Object({}),
        async execute(_id, _params, signal) {
          if (!signal) throw new Error('Missing lease');
          leased = signal;
          expect(signal).not.toBe(caller.signal);
          expect(toolOperationKey(signal)).toBe(caller.signal);
          const derived = AbortSignal.any([signal]);
          expect(toolOperationKey(derived)).toBe(derived);
          throw new Error('execution failed');
        },
      },
      makeGenerationGate(),
      host,
      new AbortController().signal,
    );
    await expect(tool.execute('id', {}, caller.signal, undefined, {} as never)).rejects.toThrow('execution failed');
    expect(toolOperationKey(leased!)).toBe(leased);
  } finally {
    host.dispose();
  }
});
it('consumes only the outer activation after a composed signal and an async release', async () => {
  const gate = makeGenerationGate();
  const invoke = () => gate.invoke((_, kind) => kind);
  const activation = gate.activate('owner', async () => {
    const signal = AbortSignal.any([gate.signal, new AbortController().signal]);
    await Promise.resolve();
    return gate.invoke(
      async (_, kind) => {
        expect(generationContext.current()).toBeUndefined();
        expect(await invoke()).toBe('request');
        return kind;
      },
      { signal },
    );
  });
  expect(await invoke()).toBe('request');
  expect(await activation).toBe('electedHost');
  expect(gate.active).toBe(0);
});

it.each(['complete', 'cancel', 'error', 'revoke'])('holds the request and provider until stream %s', async (end) => {
  const gate = makeGenerationGate();
  const provider = makeGenerationGate();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const handler = leasedApi(
    {
      basePath: 'stream',
      start: () => ({
        async fetch() {
          await Promise.resolve();
          expect(provider.admitBorrow()).toBe(true);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                controller = stream;
              },
            }),
          );
        },
        close: vi.fn(),
      }),
    },
    gate,
  ).start({ scope: 'session', sessionId: 's', cwd: '/repo', onNotice: vi.fn() });
  const response = await handler.fetch(new Request('http://x/'));
  const draining = provider.drain(1_000);
  expect(gate.active).toBe(1);
  expect(provider.borrowLeaseCount).toBe(1);
  if (end === 'complete') {
    controller.enqueue(new TextEncoder().encode('hello'));
    controller.close();
    expect(await response.text()).toBe('hello');
  } else if (end === 'cancel') {
    await response.body!.cancel();
  } else if (end === 'revoke') {
    gate.revoke(new Error('revoked'));
    await expect(response.text()).rejects.toThrow('revoked');
  } else {
    controller.error(new Error('broken'));
    await expect(response.text()).rejects.toThrow('broken');
  }
  expect(await draining).toEqual({ drained: true, abandoned: 0 });
  expect(gate.active).toBe(0);
  expect(provider.borrowLeaseCount).toBe(0);
});

it('releases pre-cancelled and synchronously failed calls without changing synchronous returns', () => {
  const gate = makeGenerationGate();
  const fn = vi.fn(() => 'value');
  expect(() => gate.request('tool', fn, AbortSignal.abort(new Error('cancelled')))).toThrow('cancelled');
  expect(fn).not.toHaveBeenCalled();
  expect(() =>
    gate.request('hook', () => {
      throw new Error('failed');
    }),
  ).toThrow('failed');
  expect(gate.request('hook', fn)).toBe('value');
  expect(gate.active).toBe(0);
});

it('releases the portable tool lease when cancellation predates execution', async () => {
  const gate = makeGenerationGate();
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's', cwd: '/repo', onNotice: vi.fn() },
  });
  const execute = vi.fn(async () => ({ content: [] }));
  try {
    const tool = leasedTool(
      { kind: 'tool', name: 'tool', description: 'test', parameters: Type.Object({}), execute },
      gate,
      host,
      new AbortController().signal,
    );
    const reason = new Error('cancelled');
    await expect(tool.execute('id', {}, AbortSignal.abort(reason), undefined, {} as never)).rejects.toBe(reason);
    expect(execute).not.toHaveBeenCalled();
    expect(gate.active).toBe(0);
  } finally {
    host.dispose();
  }
});

it('does not cross-consume electedHost activation across distinct nodes or incarnations sharing generationId', async () => {
  const nodeA = makeGenerationGate({ scopeId: 'session:s', nodeKey: 'node-a', generationId: 42 });
  const nodeB = makeGenerationGate({ scopeId: 'session:s', nodeKey: 'node-b', generationId: 42 });
  const nodeAReplaced = makeGenerationGate({ scopeId: 'session:s', nodeKey: 'node-a', generationId: 42 });
  const invokeKind = (gate: ReturnType<typeof makeGenerationGate>) => gate.invoke((_, kind) => kind);

  expect(nodeA.identityKey).not.toBe(nodeB.identityKey);
  expect(nodeA.identityKey).not.toBe(nodeAReplaced.identityKey);

  await nodeA.activate('owner', async () => {
    expect(await invokeKind(nodeB)).toBe('request');
    expect(await invokeKind(nodeAReplaced)).toBe('request');
    expect(await invokeKind(nodeA)).toBe('electedHost');
    expect(await invokeKind(nodeA)).toBe('request');
  });
  expect(nodeA.active + nodeB.active + nodeAReplaced.active).toBe(0);
});

it('allows clearing and reading an unbound generationContext but rejects entering one', async () => {
  vi.resetModules();
  const unbound = await import('../../src/server/generationGate');
  expect(unbound.generationContext.current()).toBeUndefined();
  expect(unbound.generationContext.run(undefined, () => 'ok')).toBe('ok');
  expect(() => unbound.generationContext.run({ kind: 'background' }, () => 'nope')).toThrow(
    'This operation requires generationContext to be bound to the host AsyncContext service.',
  );
});
