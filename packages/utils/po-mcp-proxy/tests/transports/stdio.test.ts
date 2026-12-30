import type { Server } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import type { ProxyHostService, ProxyStdio } from '../../src/host';
import { StdioTransportHandler } from '../../src/transports/stdio';
import { StdioHttpTransportHandler } from '../../src/transports/stdio-http';

function createTestLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createFakeHost(close = vi.fn().mockResolvedValue(undefined)): {
  host: ProxyHostService;
  serve: ReturnType<typeof vi.fn<ProxyStdio['serve']>>;
} {
  const serve = vi.fn<ProxyStdio['serve']>(() => ({ close }));
  const host = {
    ...createNodeProxyHost(),
    stdio: { serve },
  };
  return { host, serve };
}

describe('StdioTransportHandler host DI', () => {
  it('throws explicitly when started without an injected ProxyHost', async () => {
    const server = {} as Server;
    const handler = new StdioTransportHandler(server, createTestLogger());

    await expect(handler.start()).rejects.toThrow(/ProxyHost is required/);
  });

  it('delegates stdio serving and shutdown to the injected host', async () => {
    const server = {} as Server;
    const close = vi.fn().mockResolvedValue(undefined);
    const { host, serve } = createFakeHost(close);
    const logger = createTestLogger();
    const handler = new StdioTransportHandler(server, logger, host);

    await handler.start();

    expect(serve).toHaveBeenCalledTimes(1);
    const [factory, options] = serve.mock.calls[0]!;
    expect(factory()).toBe(server);
    expect(options).toEqual({ legacy: 'reject' });
    await expect(handler.start()).rejects.toThrow('MCP stdio server is already running');

    await handler.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('StdioHttpTransportHandler host DI', () => {
  it('throws explicitly when started without an injected ProxyHost', async () => {
    const handler = new StdioHttpTransportHandler(
      { endpoint: new URL('http://localhost:3143/mcp') },
      createTestLogger(),
    );

    await expect(handler.start()).rejects.toThrow(/ProxyHost is required/);
  });

  it('delegates stdio serving and shutdown to the injected host', async () => {
    const closeHandle = vi.fn().mockResolvedValue(undefined);
    const closeClient = vi.fn().mockResolvedValue(undefined);
    const { host, serve } = createFakeHost(closeHandle);
    const handler = new StdioHttpTransportHandler(
      { endpoint: new URL('http://localhost:3143/mcp'), host },
      createTestLogger(),
    );
    (
      handler as unknown as {
        createAndConnectClient: () => Promise<{ close: ReturnType<typeof vi.fn> }>;
      }
    ).createAndConnectClient = vi.fn().mockResolvedValue({ close: closeClient });

    await handler.start();

    expect(serve).toHaveBeenCalledTimes(1);
    expect(serve.mock.calls[0]?.[1]).toEqual({ legacy: 'reject' });

    await handler.stop();
    expect(closeHandle).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
  });
});
