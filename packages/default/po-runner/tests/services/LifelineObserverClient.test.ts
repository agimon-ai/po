import net from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LifelineObserverIpc, observeSessions, watchOwner } from '../../src/services/lifeline/client';
import type { LifelineWatch } from '../../src/types/lifeline';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();

// observeSessions talks to its owner over an injected IPC channel; these tests provide a fake
// channel so the observer runs in-process without touching the Vitest worker process.
type Handler = (value?: unknown) => void;
const handlers = new Map<string, Handler>();
let sent: unknown[];
let connected: boolean;
let ipc: LifelineObserverIpc;
const workerConnected = globalThis.process.connected;

async function settle(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

async function listen(): Promise<{ server: net.Server; target: string; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return { server, target: `tcp://127.0.0.1:${port}`, sockets };
}

function watchFor(target: string, generation = 'g1'): LifelineWatch {
  return {
    sessionId: 's1',
    target,
    repository: '/repo',
    ownerPid: 1,
    generation,
    marker: '/repo/.owner',
    environment: {},
  };
}

beforeEach(() => {
  handlers.clear();
  sent = [];
  connected = true;
  ipc = {
    get connected() {
      return connected;
    },
    on(event, listener) {
      handlers.set(event, listener);
      return ipc;
    },
    once(event, listener) {
      handlers.set(event, listener);
      return ipc;
    },
    send(message) {
      sent.push(message);
      return true;
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('observeSessions', () => {
  it('requires an injected host IPC channel instead of falling back to ambient process', () => {
    expect(() => observeSessions(async () => undefined, platform)).toThrow(
      'observeSessions requires an injected LifelineObserverIpc.',
    );
  });

  it('does not disconnect the test worker when the simulated owner is gone', () => {
    connected = false;
    expect(ipc.connected).toBe(false);
    expect(globalThis.process.connected).toBe(workerConnected);
  });

  it('replies ready and refuses malformed watches that name a generation', () => {
    observeSessions(async () => undefined, platform, ipc);
    const message = handlers.get('message');
    message?.('not a watch');
    message?.(null);
    message?.({ generation: 'bad' });
    message?.({ ...watchFor('tcp://127.0.0.1:1'), ownerPid: 'x' });
    expect(sent).toEqual([
      'ready',
      { generation: 'bad', error: 'Invalid runner observer watch' },
      { generation: 'g1', error: 'Invalid runner observer watch' },
    ]);
  });

  it('refuses a non-loopback lifeline', () => {
    observeSessions(async () => undefined, platform, ipc);
    handlers.get('message')?.(watchFor('tcp://10.0.0.1:9', 'remote'));
    expect(sent).toContainEqual({ generation: 'remote', error: 'Error: Runner lifeline must be loopback' });
  });

  it('holds closed lifelines while the owner lives and cleans them up once it is gone', async () => {
    const { server, target, sockets } = await listen();
    const cleanup = vi.fn(async (_watches: readonly LifelineWatch[]) => undefined);
    observeSessions(cleanup, platform, ipc);
    const watch = watchFor(target);
    handlers.get('message')?.(watch);
    expect(await settle(() => sent.some((m) => (m as LifelineWatch).generation === 'g1'))).toBe(true);
    expect(sent).toContainEqual({ generation: 'g1' });

    sockets[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cleanup).not.toHaveBeenCalled();

    connected = false;
    handlers.get('disconnect')?.();
    expect(await settle(() => cleanup.mock.calls.length === 1)).toBe(true);
    expect(cleanup).toHaveBeenCalledWith([watch]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('skips cleanup for forgotten generations when the owner disconnects', async () => {
    const { server, target, sockets } = await listen();
    const cleanup = vi.fn(async (_watches: readonly LifelineWatch[]) => undefined);
    observeSessions(cleanup, platform, ipc);
    const watch = watchFor(target, 'forgotten-gen');
    handlers.get('message')?.(watch);
    expect(await settle(() => sent.some((m) => (m as LifelineWatch).generation === 'forgotten-gen'))).toBe(true);

    handlers.get('message')?.({ forget: 'forgotten-gen' });
    sockets[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    connected = false;
    handlers.get('disconnect')?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cleanup).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('cleans up a refused lifeline after the owner is gone and warns when cleanup fails', async () => {
    const { server, target } = await listen();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const warn = vi.spyOn(platform.hostTerminal!, 'emitWarning').mockImplementation(() => undefined);
    const cleanup = vi.fn(async () => {
      throw new Error('registry locked');
    });
    connected = false;
    observeSessions(cleanup, platform, ipc);
    handlers.get('message')?.(watchFor(target, 'gone'));
    expect(await settle(() => cleanup.mock.calls.length === 1)).toBe(true);
    expect(await settle(() => warn.mock.calls.length === 1)).toBe(true);
    expect(String(warn.mock.calls[0]?.[0])).toContain('registry locked');
    // The owner is gone, so the refusal is never sent anywhere.
    expect(sent).toEqual([]);
  });
});

describe('watchOwner', () => {
  it('warns and runs unwatched when the lifeline is not loopback', () => {
    const warn = vi.spyOn(platform.hostTerminal!, 'emitWarning').mockImplementation(() => undefined);
    const lost = vi.fn();
    const detach = watchOwner(lost, 'tcp://10.0.0.1:9', platform);
    detach();
    expect(String(warn.mock.calls[0]?.[0])).toContain('must be loopback');
    expect(lost).not.toHaveBeenCalled();
  });
});
