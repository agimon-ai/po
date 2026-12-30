import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createAuthorBridgeApi } from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorBridgeApi';
import { createAuthorBridgeState } from '../../src/models/authorBridgeState';
import { createAuthorCanvasRegistry } from '../../src/services/authorCanvasRegistry';
import { createAuthorChannel } from '../../src/services/webAuthorChannel';
import { routes } from '../../src/types/apiRoutes';

const scope = { sessionId: 'session', cwd: '/repo' };

async function harness() {
  const state = createAuthorBridgeState({
    now: Date.now,
    issueToken: vi.fn().mockReturnValueOnce('owner').mockReturnValueOnce('catalog').mockReturnValueOnce('request'),
    invocation: { runExit: Effect.runPromiseExit },
    scheduleTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });
  let first = true;
  const registry = createAuthorCanvasRegistry(
    path.resolve(fileURLToPath(import.meta.url), '..', '..', '..'),
    () => {
      if (first) {
        first = false;
        return state;
      }
      return createAuthorBridgeState({
        now: Date.now,
        issueToken: () => crypto.randomUUID(),
        invocation: { runExit: Effect.runPromiseExit },
        scheduleTimeout(callback, delayMs) {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({ path, guardedFiles: nodeGuardedFiles }),
  );
  await registry.open('README.md', undefined, 'review');
  const app = createAuthorBridgeApi(registry);
  const targeted: unknown[] = [];
  const host: PoHubChannelHost = {
    sessions: () => [scope],
    directEvents: {
      publish: () => undefined,
      subscribe: () => () => undefined,
      close: () => undefined,
    },
    publish: vi.fn(),
    publishToConnection(connectionId, sessionId, payload) {
      expect(connectionId).toBe('connection');
      expect(sessionId).toBe(scope.sessionId);
      targeted.push(payload);
      return true;
    },
    requestSessionApi: async (_scope, request) =>
      await app.fetch(
        new Request(`http://author.test${request.path}`, {
          method: request.method,
          body: request.body as string | undefined,
          signal: request.signal,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    onNotice: vi.fn(),
  };
  const channel = createAuthorChannel({ runExit: Effect.runPromiseExit });
  const source = channel.start(host);
  const connection = { connectionId: 'connection' };
  return { state, registry, targeted, host, channel, source, connection };
}

describe('the Author targeted web hub bridge', () => {
  it('interrupts a pending registration on session removal and ignores late acceptance', async () => {
    const h = await harness();
    let finish!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const request = vi.spyOn(h.host, 'requestSessionApi').mockReturnValueOnce(late);
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    h.source.sessionRemoved!(scope.sessionId);
    await vi.waitFor(() => expect(request.mock.calls[0]![1].signal?.aborted).toBe(true));
    finish(Response.json({ kind: 'accepted', generation: 1, ownerToken: 'owner' }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request.mock.calls.map(([, input]) => input.path)).toEqual([
      routes.bridgeRegister.path,
      routes.bridgeDisconnect.path,
    ]);
    expect(h.targeted).toEqual([]);
    expect(h.host.onNotice).not.toHaveBeenCalled();
    h.source.close();
  });

  it('aborts the active poll and disconnects once on repeated close', async () => {
    const h = await harness();
    const request = vi.spyOn(h.host, 'requestSessionApi');
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(h.targeted).toHaveLength(1));
    const poll = request.mock.calls.find(([, input]) => input.path === routes.bridgeNext.path)!;
    h.source.close();
    h.source.close();
    await vi.waitFor(() => expect(poll[1].signal?.aborted).toBe(true));
    expect(request.mock.calls.filter(([, input]) => input.path === routes.bridgeDisconnect.path)).toHaveLength(1);
    expect(h.host.onNotice).not.toHaveBeenCalled();
  });

  it('targets accepted and request frames only to the owning connection', async () => {
    const h = await harness();
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() =>
      expect(h.targeted).toContainEqual(expect.objectContaining({ kind: 'accepted', ownerToken: 'owner' })),
    );
    h.channel.receive!(
      scope,
      {
        alias: 'review',
        kind: 'catalog',
        generation: 1,
        ownerToken: 'owner',
        tools: [{ name: 'replace_selection', label: 'Replace', description: 'Replace text', inputSchema: {} }],
      },
      h.connection,
    );
    await vi.waitFor(() => expect(h.targeted).toContainEqual(expect.objectContaining({ catalogToken: 'catalog' })));

    const invocation = h.state.invoke({ catalogToken: 'catalog', name: 'replace_selection', arguments: {} });
    await vi.waitFor(() =>
      expect(h.targeted).toContainEqual(expect.objectContaining({ kind: 'request', requestId: 'request' })),
    );
    h.channel.receive!(
      scope,
      {
        alias: 'review',
        kind: 'result',
        generation: 1,
        ownerToken: 'owner',
        catalogToken: 'catalog',
        requestId: 'request',
        result: { changed: true },
      },
      h.connection,
    );
    await expect(invocation).resolves.toMatchObject({ result: { changed: true } });
    expect(h.host.publish).not.toHaveBeenCalled();
    h.source.close();
  });

  it('preserves the delivery poll while confirming and renewing the same owner', async () => {
    const h = await harness();
    const request = vi.spyOn(h.host, 'requestSessionApi');
    try {
      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() => expect(h.targeted).toHaveLength(1));
      const polls = () => request.mock.calls.filter(([, input]) => input.path === routes.bridgeNext.path);
      expect(polls()).toHaveLength(1);
      const signal = polls()[0]![1].signal!;

      h.channel.receive!(
        scope,
        {
          alias: 'review',
          kind: 'catalog',
          generation: 1,
          ownerToken: 'owner',
          tools: [{ name: 'replace_selection', label: 'Replace', description: 'Replace text', inputSchema: {} }],
        },
        h.connection,
      );
      await vi.waitFor(() => expect(h.targeted).toContainEqual(expect.objectContaining({ catalogToken: 'catalog' })));
      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() =>
        expect(h.targeted.filter((frame) => (frame as { kind: string }).kind === 'accepted')).toHaveLength(3),
      );

      expect(signal.aborted).toBe(false);
      expect(polls()).toHaveLength(1);
      expect(h.targeted).not.toContainEqual(expect.objectContaining({ kind: 'rejected' }));
      expect(h.state.describe().catalogToken).toBe('catalog');
    } finally {
      h.source.close();
    }
  });

  it('makes each identical lease renewal a distinct frame so po.channels delivers it', async () => {
    const h = await harness();
    try {
      for (let renewal = 1; renewal <= 3; renewal++) {
        h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
        await vi.waitFor(() => expect(h.targeted).toHaveLength(renewal));
      }
      const { seq: _first, ...firstFrame } = h.targeted[0] as { seq: number };
      const { seq: _second, ...secondFrame } = h.targeted[1] as { seq: number };
      // The server's renewal replies are identical; only the sequence tells them apart.
      expect(secondFrame).toEqual(firstFrame);
      expect(new Set(h.targeted.map((frame) => JSON.stringify(frame))).size).toBe(3);
    } finally {
      h.source.close();
    }
  });
  it('restarts a failed delivery poll on the next lease renewal', async () => {
    const h = await harness();
    const requestSessionApi = h.host.requestSessionApi;
    let failNext = true;
    const request = vi.spyOn(h.host, 'requestSessionApi').mockImplementation(async (sessionScope, input) => {
      if (input.path === routes.bridgeNext.path && failNext) {
        failNext = false;
        throw new Error('Delivery transport interrupted');
      }
      return await requestSessionApi(sessionScope, input);
    });
    try {
      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() => expect(h.host.onNotice).toHaveBeenCalledWith('Delivery transport interrupted'));
      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() =>
        expect(request.mock.calls.filter(([, input]) => input.path === routes.bridgeNext.path)).toHaveLength(2),
      );
    } finally {
      h.source.close();
    }
  });

  it('does not publish an aborted delivery response after its binding is replaced', async () => {
    const h = await harness();
    const request = vi.spyOn(h.host, 'requestSessionApi');
    try {
      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() => expect(h.targeted).toHaveLength(1));
      const firstPoll = request.mock.calls.findIndex(([, input]) => input.path === routes.bridgeNext.path);

      h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 2 }, h.connection);
      await request.mock.results[firstPoll]!.value;
      await vi.waitFor(() =>
        expect(h.targeted).toContainEqual(expect.objectContaining({ kind: 'accepted', generation: 2 })),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(h.targeted).not.toContainEqual(expect.objectContaining({ kind: 'rejected' }));
    } finally {
      h.source.close();
    }
  });

  it('releases the accepted catalog when the document viewport blurs', async () => {
    const h = await harness();
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(h.targeted).toHaveLength(1));
    h.channel.receive!(scope, { alias: 'review', kind: 'release', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(() => h.state.describe()).toThrow('No Author viewport'));
    h.source.close();
  });
  it('returns an actionable rejection for an unknown alias without installing a binding', async () => {
    const h = await harness();
    h.channel.receive!(scope, { alias: 'unknown', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() =>
      expect(h.targeted).toContainEqual(
        expect.objectContaining({
          alias: 'unknown',
          kind: 'rejected',
          reason: expect.stringContaining('Unknown Author canvas'),
        }),
      ),
    );
    h.source.close();
  });

  it('isolates two alias bindings on the same connection', async () => {
    const h = await harness();
    await h.registry.open('llms.txt', undefined, 'notes');
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() =>
      expect(h.targeted).toContainEqual(expect.objectContaining({ alias: 'review', kind: 'accepted' })),
    );
    h.channel.receive!(scope, { alias: 'notes', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() =>
      expect(h.targeted).toContainEqual(expect.objectContaining({ alias: 'notes', kind: 'accepted' })),
    );
    h.channel.receive!(scope, { alias: 'review', kind: 'release', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(() => h.registry.bridge('review').describe()).toThrow('No Author viewport'));
    expect(() => h.registry.bridge('notes').describe()).toThrow('no catalog');
    h.source.close();
  });

  it('releases the connection binding when its socket disconnects', async () => {
    const h = await harness();
    h.channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
    await vi.waitFor(() => expect(h.targeted).toHaveLength(1));
    h.channel.disconnected!(h.connection);
    await vi.waitFor(() => expect(() => h.state.describe()).toThrow('No Author viewport'));
    h.source.close();
  });

  it('relays valid open-canvas snapshots and keeps the latest for new subscribers', async () => {
    const h = await harness();
    h.source.close();
    let deliver: ((payload: unknown) => void) | undefined;
    const subscribe = vi.fn((_frame: string, _sessionId: string, listener: (payload: unknown) => void) => {
      deliver = listener;
      return () => undefined;
    });
    const source = createAuthorChannel({ runExit: Effect.runPromiseExit }, 'host').start({
      ...h.host,
      directEvents: { ...h.host.directEvents, subscribe },
    });
    source.sessionAdded!(scope);
    expect(subscribe).toHaveBeenCalledWith('author_canvases', scope.sessionId, expect.any(Function), {
      replayLatest: true,
    });
    deliver!({ canvases: [{ alias: 'Bad Alias', path: 'a.md' }] });
    expect(source.payloadFor!(scope)).toBeUndefined();
    deliver!({ canvases: [{ alias: 'review', path: 'README.md', type: 'markdown' }] });
    const message = {
      kind: 'canvases',
      bridgeScope: 'host',
      canvases: [{ alias: 'review', path: 'README.md', type: 'markdown' }],
    };
    expect(h.host.publish).toHaveBeenCalledWith(scope.sessionId, message);
    expect(source.payloadFor!(scope)).toEqual(message);
    source.sessionRemoved!(scope.sessionId);
    expect(source.payloadFor!(scope)).toBeUndefined();
    source.close();
  });

  it('carries the latest open-canvas snapshot on targeted accepted replies so coalescing cannot drop it', async () => {
    const h = await harness();
    h.source.close();
    let deliver: ((payload: unknown) => void) | undefined;
    const subscribe = vi.fn((_frame: string, _sessionId: string, listener: (payload: unknown) => void) => {
      deliver = listener;
      return () => undefined;
    });
    const channel = createAuthorChannel({ runExit: Effect.runPromiseExit }, 'host');
    const source = channel.start({
      ...h.host,
      directEvents: { ...h.host.directEvents, subscribe },
    });
    try {
      source.sessionAdded!(scope);
      const canvases = [{ alias: 'review', path: 'README.md', type: 'markdown' }];
      deliver!({ canvases });
      channel.receive!(scope, { alias: 'review', kind: 'register', generation: 1 }, h.connection);
      await vi.waitFor(() =>
        expect(h.targeted).toContainEqual(
          expect.objectContaining({
            alias: 'review',
            kind: 'accepted',
            bridgeScope: 'host',
            canvases,
          }),
        ),
      );
    } finally {
      source.close();
    }
  });
});
