import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server as McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { HttpTransportHandler } from '../../src/transports/http';

/** Short enough to keep the suite fast, long enough that a single request lands inside it. */
const IDLE_SHUTDOWN_MS = 120;

// Own port range so a parallel transport suite cannot collide with this one.
let portCounter = 19300;
function getNextPort(): number {
  return portCounter++;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('HTTP Transport - idle shutdown', () => {
  let handler: HttpTransportHandler;
  let port: number;
  let onShutdownRequested: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    port = getNextPort();
    onShutdownRequested = vi.fn<() => Promise<void>>(async (): Promise<void> => undefined);
  });

  afterEach(async () => {
    await handler?.stop();
  });

  function createHandler(idleShutdownMs?: number): HttpTransportHandler {
    return new HttpTransportHandler(
      () => new McpServer({ name: 'idle-test', version: '1.0.0' }, { capabilities: {} }),
      { mode: 'http', port, host: '127.0.0.1' },
      {
        serverId: 'idle-test',
        shutdownToken: 'tok',
        onShutdownRequested,
        runtimeLifecycle: 'manual',
        ...(idleShutdownMs === undefined ? {} : { idleShutdownMs }),
      },
      undefined,
      createNodeProxyHost(),
    );
  }

  it('rejects startup when the port is already in use', async () => {
    handler = createHandler();
    await handler.start();
    await expect(createHandler().start()).rejects.toMatchObject({ cause: { code: 'EADDRINUSE' } });
  });

  it('shuts down after the idle TTL with no sessions and no requests', async () => {
    handler = createHandler(IDLE_SHUTDOWN_MS);
    await handler.start();

    await vi.waitFor(() => expect(onShutdownRequested).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 20 });
  });

  it('shuts down when modern HTTP clients are idle without MCP sessions', async () => {
    handler = createHandler(IDLE_SHUTDOWN_MS);
    await handler.start();

    const client = new Client(
      { name: 'idle-test-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      await vi.waitFor(() => expect(onShutdownRequested).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 20 });
    } finally {
      await client.close();
    }
  });

  it('cancels a pending idle check when stopped', async () => {
    handler = createHandler(IDLE_SHUTDOWN_MS);
    await handler.start();
    await handler.stop();
    await delay(IDLE_SHUTDOWN_MS * 2);
    expect(onShutdownRequested).not.toHaveBeenCalled();
  });

  it('never shuts down when no idle TTL is configured', async () => {
    handler = createHandler();
    await handler.start();

    await delay(IDLE_SHUTDOWN_MS * 5);

    expect(onShutdownRequested).not.toHaveBeenCalled();
  });
});
