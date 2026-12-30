import type { Server } from '@modelcontextprotocol/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ServeStdioFn, StdioTransportHandler, type StdioTransportHost } from '../../src/transports/stdio';

const close = vi.fn().mockResolvedValue(undefined);
const serveStdio = vi.fn<ServeStdioFn>(() => ({ close }));
const stdioHost: StdioTransportHost = { serveStdio };

const server = {} as Server;

describe('stdio server lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requires an explicit StdioTransportHost', () => {
    expect(() => new StdioTransportHandler(server)).toThrow('StdioTransportHost is required');
  });

  it('selects modern-only stdio serving', async () => {
    const handler = new StdioTransportHandler(server, stdioHost);
    await handler.start();
    expect(serveStdio).toHaveBeenCalledWith(expect.any(Function), { legacy: 'reject' });
    await handler.stop();
  });

  it('rejects a duplicate start while already running', async () => {
    const handler = new StdioTransportHandler(server, stdioHost);
    await handler.start();
    await expect(handler.start()).rejects.toThrow('already running');
    await handler.stop();
  });

  it('closes the active stdio handle', async () => {
    const handler = new StdioTransportHandler(server, stdioHost);
    await handler.start();
    await handler.stop();
    expect(close).toHaveBeenCalledOnce();
  });

  it('refuses to restart a preconstructed SDK server after it closes', async () => {
    const handler = new StdioTransportHandler(server, stdioHost);
    await handler.start();
    await handler.stop();
    await expect(handler.start()).rejects.toThrow('server factory');
  });

  it('permits restart when provided a server factory', async () => {
    const factory = vi.fn(() => ({}) as Server);
    const handler = new StdioTransportHandler(factory, stdioHost);
    await handler.start();
    await handler.stop();
    await handler.start();
    expect(serveStdio).toHaveBeenCalledTimes(2);
    expect(serveStdio).toHaveBeenNthCalledWith(2, expect.any(Function), { legacy: 'reject' });
    const [create] = serveStdio.mock.calls[1];
    expect(create()).toBe(factory.mock.results[0].value);
    await handler.stop();
  });
});
