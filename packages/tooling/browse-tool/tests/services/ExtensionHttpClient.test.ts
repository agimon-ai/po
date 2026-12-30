import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExtensionHttpClient } from '../../src/extension/services/ExtensionHttpClient';

describe('ExtensionHttpClient', () => {
  let client: ExtensionHttpClient;

  beforeEach(() => {
    client = new ExtensionHttpClient('http://localhost:3200');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should mark the client disconnected when polling fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('poll failed'));

    await expect(client.pollForTask()).rejects.toThrow('poll failed');
    expect(client.getConnectionStatus()).toEqual({
      connected: false,
      serverUrl: 'http://localhost:3200',
      lastPollAt: undefined,
      lastError: 'poll failed',
    });
  });

  it('should throw the response error when submitResult receives a non-ok status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'task rejected' }, { status: 500, statusText: 'Internal Server Error' }),
    );

    await expect(
      client.submitResult({
        taskId: 'task-1',
        success: false,
        error: 'boom',
      }),
    ).rejects.toThrow('task rejected');
  });

  it('should return an error payload when registerSession throws', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('register failed'));

    const result = await client.registerSession({ browserId: 'browser-1' });

    expect(result).toEqual({
      success: false,
      error: 'register failed',
    });
    expect(client.getConnectionStatus().connected).toBe(false);
  });

  it('should return a structured error when sendHeartbeat fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('heartbeat failed'));

    const result = await client.sendHeartbeat({ sessionId: 'session-1' });

    expect(result).toEqual({
      success: false,
      error: 'heartbeat failed',
    });
  });

  it('should return a structured error when sendTabMapped receives a non-ok response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'page missing' }, { status: 404, statusText: 'Not Found' }),
    );

    const result = await client.sendTabMapped({ pageId: 'page-1', tabId: 7 });

    expect(result).toEqual({
      success: false,
      error: 'page missing',
    });
  });
});
