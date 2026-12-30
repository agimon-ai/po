import { createServer, type Socket } from 'node:net';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { HELPER_MAX_LINE_CHARS } from '../../../src/constants/ios';
import { createSocketConnector } from '../../../src/services/simulatorHost';

const connectTcp = createSocketConnector(
  { runExit: Effect.runPromiseExit },
  createNodePlatform().hostNetwork?.connectSocket,
);

it('frames TCP lines, writes authentication first and observes close before kill resolves', async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.once('data', (data) => {
      expect(data.toString()).toBe('token\n');
      socket.write('{"ok":');
      socket.write('true}\nsecond\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No TCP address.');
    const channel = await connectTcp({ host: '127.0.0.1', port: address.port });
    const lines: string[] = [];
    const received = new Promise<void>((resolve) =>
      channel.onLine((line) => {
        lines.push(line);
        if (lines.length === 2) resolve();
      }),
    );
    channel.write('token');
    await received;
    expect(lines).toEqual(['{"ok":true}', 'second']);
    let exited = false;
    channel.onExit(() => {
      exited = true;
    });
    const closed = new Promise<void>((resolve) => channel.onExit(() => resolve()));
    sockets[0]!.write('x'.repeat(HELPER_MAX_LINE_CHARS + 1));
    await closed;
    await channel.kill();
    expect(exited).toBe(true);
    expect(() => channel.write('late')).toThrow(/closed/u);
    await expect(connectTcp({ host: '127.0.0.1', port: address.port, signal: AbortSignal.abort() })).rejects.toThrow();
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('aggregates startup connect and scope cleanup failures', async () => {
  const connectError = new Error('connect failed');
  const cleanupError = new Error('cleanup failed');
  const connector = createSocketConnector({ runExit: Effect.runPromiseExit }, () =>
    Effect.acquireRelease(Effect.fail(connectError), () => Effect.die(cleanupError)).pipe(
      Effect.andThen(
        Effect.sync(() => ({
          incoming: (async function* () {})(),
          write: async () => undefined,
        })),
      ),
    ),
  );
  // Register a failing finalizer on the outer scope before connectSocket fails.
  const connectorWithFailingFinalizer = createSocketConnector({ runExit: Effect.runPromiseExit }, () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.die(cleanupError));
      return yield* Effect.fail(connectError);
    }),
  );
  await expect(connector({ host: '127.0.0.1', port: 1 })).rejects.toBe(connectError);
  let thrown: unknown;
  try {
    await connectorWithFailingFinalizer({ host: '127.0.0.1', port: 1 });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AggregateError);
  const aggregate = thrown as AggregateError;
  expect(aggregate.errors).toHaveLength(2);
  expect(aggregate.errors[0]).toBe(connectError);
});

it('reports socket read, write, and scope close failures via logger and still notifies exit', async () => {
  const reported: Array<{ message: string; error: unknown }> = [];
  const readError = new Error('read failed');
  const writeError = new Error('write failed');
  const closeError = new Error('close failed');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const connector = createSocketConnector(
      { runExit: Effect.runPromiseExit },
      () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.die(closeError));
          return {
            incoming: {
              [Symbol.asyncIterator]: () => ({
                next: async () => {
                  throw readError;
                },
              }),
            },
            write: async () => {
              throw writeError;
            },
          };
        }),
      (message, error) => reported.push({ message, error }),
    );
    const channel = await connector({ host: '127.0.0.1', port: 1 });
    let exited = false;
    const closed = new Promise<void>((resolve) =>
      channel.onExit(() => {
        exited = true;
        resolve();
      }),
    );
    channel.write('ping');
    await closed;
    await channel.kill();
    await new Promise((resolve) => setImmediate(resolve));
    expect(exited).toBe(true);
    expect(unhandled).toEqual([]);
    const messages = reported.map((entry) => entry.message);
    expect(messages).toContain('Runner socket write failed');
    expect(messages).toContain('Runner socket read failed');
    expect(messages).toContain('Runner socket scope close failed');
    expect(reported.find((entry) => entry.message === 'Runner socket write failed')?.error).toBe(writeError);
    expect(reported.find((entry) => entry.message === 'Runner socket read failed')?.error).toBe(readError);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
