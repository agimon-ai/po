import { describe, expect, it, vi } from 'vitest';

import { StdioHttpTransportHandler } from '../../src/transports/stdio-http';

interface TestHandler {
  httpClient: { close: ReturnType<typeof vi.fn> } | null;
  createAndConnectClient: () => Promise<{ setRequestHandler: ReturnType<typeof vi.fn> }>;
  reconnectWithBackoff: () => Promise<void>;
  withReconnect: <T>(fn: () => Promise<T>) => Promise<T>;
  endpoint: URL;
}

function createTestLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createTestHandler(overrides?: { resolveEndpoint?: () => Promise<URL> }): {
  handler: TestHandler;
  createAndConnectClient: ReturnType<typeof vi.fn>;
  logger: ReturnType<typeof createTestLogger>;
} {
  const logger = createTestLogger();
  const createAndConnectClient = vi.fn().mockResolvedValue({
    setRequestHandler: vi.fn(),
  });

  const handler = new StdioHttpTransportHandler(
    {
      endpoint: new URL('http://localhost:3143/mcp'),
      resolveEndpoint: overrides?.resolveEndpoint,
    },
    logger,
  ) as unknown as TestHandler;

  handler.httpClient = {
    close: vi.fn().mockResolvedValue(undefined),
  };
  handler.createAndConnectClient = createAndConnectClient;

  return { handler, createAndConnectClient, logger };
}

describe('StdioHttpTransportHandler reconnect', () => {
  it('should rediscover the backend endpoint before reconnecting', async () => {
    const resolveEndpoint = vi.fn().mockResolvedValue(new URL('http://localhost:3183/mcp'));
    const { handler, createAndConnectClient, logger } = createTestHandler({ resolveEndpoint });

    await handler.reconnectWithBackoff();

    expect(resolveEndpoint).toHaveBeenCalledTimes(1);
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
    expect(handler.endpoint.toString()).toBe('http://localhost:3183/mcp');
    expect(logger.info).toHaveBeenCalledWith('Reconnected to HTTP backend at http://localhost:3183/mcp (attempt 1)');
  });

  it('should reconnect when HTTP backend returns unknown session error', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("Bad Request: unknown session ID 'abc123'."))
      .mockResolvedValueOnce({ tools: [] });

    const result = await handler.withReconnect(fn);

    expect(result).toEqual({ tools: [] });
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('should reconnect on session not found error', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const fn = vi.fn().mockRejectedValueOnce(new Error('session not found')).mockResolvedValueOnce({ tools: [] });

    const result = await handler.withReconnect(fn);

    expect(result).toEqual({ tools: [] });
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
  });

  it('should reconnect on transport closed error', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const fn = vi.fn().mockRejectedValueOnce(new Error('Transport closed')).mockResolvedValueOnce({ tools: [] });

    const result = await handler.withReconnect(fn);

    expect(result).toEqual({ tools: [] });
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
  });

  it('should reconnect when session error is nested in cause chain', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const wrappedError = new Error('Request failed', {
      cause: new Error("Bad Request: unknown session ID 'xyz789'."),
    });
    const fn = vi.fn().mockRejectedValueOnce(wrappedError).mockResolvedValueOnce({ prompts: [] });

    const result = await handler.withReconnect(fn);

    expect(result).toEqual({ prompts: [] });
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
  });

  it('should NOT reconnect on unrelated errors', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const fn = vi.fn().mockRejectedValue(new Error('Internal server error'));

    await expect(handler.withReconnect(fn)).rejects.toThrow('Internal server error');
    expect(createAndConnectClient).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('should not crash when a numeric error code is present', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const error = Object.assign(new Error('Internal server error'), { code: 429 });
    const fn = vi.fn().mockRejectedValue(error);

    await expect(handler.withReconnect(fn)).rejects.toThrow('Internal server error');
    expect(createAndConnectClient).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('should still reconnect on connection errors', async () => {
    const { handler, createAndConnectClient } = createTestHandler();
    const fn = vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValueOnce({ resources: [] });

    const result = await handler.withReconnect(fn);

    expect(result).toEqual({ resources: [] });
    expect(createAndConnectClient).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
