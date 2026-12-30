import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryTokenStore } from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';
import type { McpSecretTarget, McpServerConfig } from '../../src/types';

interface CapturedTransport {
  url: URL;
  options?: { requestInit?: { headers?: Record<string, string> }; fetch?: typeof fetch };
}

const HOOKS = vi.hoisted(() => ({ connect: vi.fn(async (): Promise<void> => undefined) }));
const httpTransports: CapturedTransport[] = [];
const stdioTransports: Array<{ command?: string; args?: string[]; env?: Record<string, string> }> = [];

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class MockStdioTransport {
    _process = Object.assign(new EventEmitter(), { pid: 4242, stderr: null });
    get pid(): number {
      return this._process.pid;
    }
    stderr = null;
    constructor(options?: { command?: string; args?: string[]; env?: Record<string, string> }) {
      stdioTransports.push({ ...options });
    }
  },
}));

vi.mock('../../src/services/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/registry')>()),
  registerProcess: vi.fn(async () => ({ release: vi.fn(async () => undefined) })),
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  StreamableHTTPClientTransport: class MockHTTPTransport {
    constructor(url: URL, options?: CapturedTransport['options']) {
      httpTransports.push({ url, options });
    }
  },
  SSEClientTransport: class MockSSETransport {
    constructor(url: URL, options?: CapturedTransport['options']) {
      httpTransports.push({ url, options });
    }
  },
  Client: class MockClient {
    connect = HOOKS.connect;
    close = vi.fn().mockResolvedValue(undefined);
    listTools = vi.fn().mockResolvedValue({ tools: [] });
    listResources = vi.fn().mockResolvedValue({ resources: [] });
    listPrompts = vi.fn().mockResolvedValue({ prompts: [] });
    getInstructions = vi.fn().mockReturnValue(undefined);
  },
}));

const CANARY = 'vault-canary-7f3a';

function manager(resolveSecret?: (target: McpSecretTarget) => Promise<string | undefined>, env?: NodeJS.ProcessEnv) {
  return new McpClientManagerService(
    console,
    process.cwd(),
    undefined,
    { tokenStore: new MemoryTokenStore(), ...(resolveSecret ? { resolveSecret } : {}) },
    undefined,
    env,
    undefined,
    undefined,
    undefined,
    createNodeProxyHost(),
  );
}

describe('McpClientManagerService ${vault:NAME} references', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HOOKS.connect.mockImplementation(async () => undefined);
    httpTransports.length = 0;
    stdioTransports.length = 0;
  });

  it('resolves header and bearer references on a copy, leaving the stored config untouched', async () => {
    const resolveSecret = vi.fn(async () => CANARY);
    const service = manager(resolveSecret);
    const config: McpServerConfig = {
      name: 'remote',
      transport: 'http',
      config: { url: 'https://api.example.test/mcp', headers: { 'X-Key': '${vault:remote-x-key}' } },
    };
    const before = structuredClone(config);
    await service.connectToServer('remote', config);

    expect(httpTransports[0].options?.requestInit?.headers).toEqual({ 'X-Key': CANARY });
    expect(resolveSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        serverName: 'remote',
        field: 'header',
        key: 'X-Key',
        name: 'remote-x-key',
        transport: 'http',
        origin: 'https://api.example.test',
      }),
    );
    expect(config).toEqual(before);
    expect(JSON.stringify(service['serverConfigs'].get('remote'))).not.toContain(CANARY);

    const bearer = manager(async () => CANARY);
    await bearer.connectToServer('bearer', {
      name: 'bearer',
      transport: 'http',
      config: { url: 'https://api.example.test/mcp', bearerToken: '${vault:bearer-token}' },
    });
    expect(httpTransports[1].options?.requestInit?.headers).toEqual({ Authorization: `Bearer ${CANARY}` });
  });

  it('pins the credential fetch to the origin and refuses redirects', async () => {
    await manager(async () => CANARY).connectToServer('remote', {
      name: 'remote',
      transport: 'http',
      config: { url: 'https://api.example.test/mcp', headers: { Authorization: 'Bearer ${vault:remote-token}' } },
    });
    const pinned = httpTransports[0].options?.fetch;
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await pinned?.('https://api.example.test/mcp', {});
      expect(fetchMock).toHaveBeenCalledWith(
        expect.objectContaining({ href: 'https://api.example.test/mcp' }),
        expect.objectContaining({ redirect: 'error' }),
      );
      await expect(pinned?.('https://evil.test/mcp')).rejects.toThrow('destination was rejected');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses to send a secret over plain http to a remote host', async () => {
    const resolveSecret = vi.fn(async () => CANARY);
    await expect(
      manager(resolveSecret).connectToServer('remote', {
        name: 'remote',
        transport: 'http',
        config: { url: 'http://api.example.test/mcp', headers: { 'X-Key': '${vault:k}' } },
      }),
    ).rejects.toThrow('MCP credential destination was rejected.');
    expect(resolveSecret).not.toHaveBeenCalled();
    expect(httpTransports).toHaveLength(0);
  });

  it.each([
    ['url', { transport: 'http', config: { url: 'https://h.test/${vault:k}' } }],
    ['command', { transport: 'stdio', config: { command: '${vault:k}' } }],
    ['args', { transport: 'stdio', config: { command: 'node', args: ['--key=${vault:k}'] } }],
    ['cwd', { transport: 'stdio', config: { command: 'node', cwd: '/tmp/${vault:k}' } }],
  ])('rejects a reference in %s', async (_field, partial) => {
    const resolveSecret = vi.fn(async () => CANARY);
    await expect(
      manager(resolveSecret).connectToServer('bad', { name: 'bad', ...partial } as McpServerConfig),
    ).rejects.toThrow('MCP secret reference could not be resolved.');
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it('fails generically on a miss or with no resolver, and publishes no name or value', async () => {
    for (const service of [manager(async () => undefined), manager()]) {
      const changes: string[] = [];
      service.onServerStateChange((change) => changes.push(JSON.stringify(change)));
      await expect(
        service.connectToServer('remote', {
          name: 'remote',
          transport: 'http',
          config: { url: 'https://api.example.test/mcp', headers: { 'X-Key': '${vault:secret-name}' } },
        }),
      ).rejects.toThrow('MCP secret reference could not be resolved.');
      expect(changes.join()).not.toContain('secret-name');
    }
    expect(httpTransports).toHaveLength(0);
  });

  it('redacts transport errors on a connection that carries a vault secret', async () => {
    const service = manager(async () => CANARY);
    const changes: string[] = [];
    service.onServerStateChange((change) => changes.push(JSON.stringify(change)));
    HOOKS.connect.mockRejectedValueOnce(new Error(`server echoed ${CANARY}`));
    await expect(
      service.connectToServer('remote', {
        name: 'remote',
        transport: 'http',
        config: { url: 'https://api.example.test/mcp', headers: { 'X-Key': '${vault:k}' } },
      }),
    ).rejects.toThrow('MCP connection with a vault secret failed.');
    expect(changes.join()).not.toContain(CANARY);
  });

  it('gives the stdio child the secret and keeps it out of the manager env', async () => {
    const env: NodeJS.ProcessEnv = { HOST_VAR: 'host' };
    const resolveSecret = vi.fn(async () => CANARY);
    const service = manager(resolveSecret, env);
    await service.connectToServer('local', {
      name: 'local',
      transport: 'stdio',
      config: { command: 'node', args: ['server.js'], env: { API_KEY: '${vault:local-api-key}', PLAIN: 'p' } },
    });
    expect(stdioTransports[0].env).toEqual(expect.objectContaining({ API_KEY: CANARY, PLAIN: 'p', HOST_VAR: 'host' }));
    expect(resolveSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        field: 'env',
        key: 'API_KEY',
        name: 'local-api-key',
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      }),
    );
    expect(env).toEqual({ HOST_VAR: 'host' });
    expect(JSON.stringify(service['env'])).not.toContain(CANARY);
  });
});
