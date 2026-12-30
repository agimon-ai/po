import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService, type McpServerStateChange } from '../../src/services/McpClientManagerService';
import type { McpServerConfig } from '../../src/types';

/**
 * Connection lifecycle stream.
 *
 * This is the signal po-mcp follows to fold live servers into an already-registered
 * tool set, so the ordering and failure emissions below are contract, not detail.
 */

let connectBehaviour: 'resolve' | 'reject' | 'hang' = 'resolve';

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class MockStdioTransport {},
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  UnauthorizedError: (await importOriginal<typeof import('@modelcontextprotocol/client')>()).UnauthorizedError,
  SSEClientTransport: class MockSSETransport {},
  StreamableHTTPClientTransport: class MockHTTPTransport {},
  Client: class MockClient {
    connect = vi.fn(async () => {
      if (connectBehaviour === 'reject') {
        throw new Error('handshake refused');
      }
      if (connectBehaviour === 'hang') {
        await new Promise(() => {});
      }
    });
    close = vi.fn().mockResolvedValue(undefined);
    listTools = vi.fn().mockResolvedValue({ tools: [] });
    listResources = vi.fn().mockResolvedValue({ resources: [] });
    listPrompts = vi.fn().mockResolvedValue({ prompts: [] });
    getInstructions = vi.fn().mockReturnValue(undefined);
    getServerCapabilities = vi.fn().mockReturnValue({});
  },
}));

const httpConfig: McpServerConfig = {
  name: 'api',
  transport: 'http',
  config: { url: 'https://example.test/mcp' },
};

describe('McpClientManagerService server state stream', () => {
  let service: McpClientManagerService;
  let events: McpServerStateChange[];

  beforeEach(() => {
    vi.clearAllMocks();
    connectBehaviour = 'resolve';
    service = new McpClientManagerService(
      console,
      process.cwd(),
      undefined,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      createNodeProxyHost(),
    );
    events = [];
    service.onServerStateChange((change) => events.push(change));
  });

  it('emits connecting then connected on a successful connection', async () => {
    await service.connectToServer('api', httpConfig);

    expect(events.map((event) => event.state)).toEqual(['connecting', 'connected']);
    expect(events.every((event) => event.serverName === 'api')).toBe(true);
  });

  it('emits failed with the error message when the connection is refused', async () => {
    connectBehaviour = 'reject';

    await expect(service.connectToServer('api', httpConfig)).rejects.toThrow('handshake refused');

    expect(events.map((event) => event.state)).toEqual(['connecting', 'failed']);
    expect(events[1].error).toContain('handshake refused');
  });

  it('emits failed when the connection times out', async () => {
    connectBehaviour = 'hang';

    await expect(service.connectToServer('api', { ...httpConfig, timeout: 20 })).rejects.toThrow(
      'Connection timeout after 20ms',
    );

    expect(events.map((event) => event.state)).toEqual(['connecting', 'failed']);
  });

  it('emits closed when the connection is torn down', async () => {
    await service.connectToServer('api', httpConfig);
    events.length = 0;

    await service.disconnectAll();

    expect(events.map((event) => event.state)).toContain('closed');
  });

  it('stops delivering events after the subscription is disposed', async () => {
    const seen: McpServerStateChange[] = [];
    const dispose = service.onServerStateChange((change) => seen.push(change));
    dispose();

    await service.connectToServer('api', httpConfig);

    expect(seen).toHaveLength(0);
    // The subscription registered in beforeEach is unaffected.
    expect(events.length).toBeGreaterThan(0);
  });

  it('replays the current state to a listener that subscribes later', async () => {
    await service.connectToServer('api', httpConfig);

    // Background startup begins connecting before createProxyContainer returns, so a
    // host subscribing afterwards must still learn that this server exists.
    const late: McpServerStateChange[] = [];
    service.onServerStateChange((change) => late.push(change));

    expect(late).toEqual([{ serverName: 'api', state: 'connected', oauthEligible: true, oauthAuthorized: false }]);
    expect(service.getServerState('api')).toBe('connected');
  });

  it('replays only the latest state, not the whole history', async () => {
    connectBehaviour = 'reject';
    await expect(service.connectToServer('api', httpConfig)).rejects.toThrow('handshake refused');

    const late: McpServerStateChange[] = [];
    service.onServerStateChange((change) => late.push(change));

    expect(late.map((event) => event.state)).toEqual(['failed']);
  });

  it('reports an unknown server as having no state', () => {
    expect(service.getServerState('never-seen')).toBeUndefined();
  });

  it('contains listener exceptions so one bad subscriber cannot break a connection', async () => {
    service.onServerStateChange(() => {
      throw new Error('listener blew up');
    });

    await expect(service.connectToServer('api', httpConfig)).resolves.toBeUndefined();
    expect(events.map((event) => event.state)).toEqual(['connecting', 'connected']);
  });
});
