/// <reference types="node" />
import { EventEmitter } from 'node:events';

import type { CallToolResult } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpServerRecoveryExhaustedError } from '../../src/dataTypes/McpServerRecoveryExhaustedError';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';
import type { McpServerConfig } from '../../src/types';

// Track all created mock client instances
let mockClientInstances: Array<Record<string, ReturnType<typeof vi.fn>>> = [];
interface MockChildProcess extends EventEmitter {
  kill: Mock<() => boolean>;
  killed: boolean;
  pid: number;
}

let mockChildProcesses: MockChildProcess[] = [];
let mockClientConnectErrors: Error[] = [];
let mockClientConnectWait: Promise<void> | undefined;
let mockClientOptions: Record<string, unknown>[] = [];
const PROCESS_REGISTRY_MOCKS = vi.hoisted(() => {
  const mockProcessLeaseRelease = vi.fn().mockResolvedValue(undefined);
  const mockCreateProcessLease = vi.fn(async (options: Record<string, unknown>) => {
    let released = false;
    return {
      release: async (): Promise<void> => {
        if (released) {
          return;
        }
        released = true;
        await mockProcessLeaseRelease(options);
      },
    };
  });

  return {
    mockProcessLeaseRelease,
    mockCreateProcessLease,
  };
});

function createMockClientInstance(): Record<string, ReturnType<typeof vi.fn>> {
  let currentTransport: { close?: () => Promise<void>; onclose?: () => void } | undefined;
  let onclose: (() => void) | undefined;
  const instance = {
    connect: vi.fn(async (transport: { close?: () => Promise<void>; onclose?: () => void }) => {
      const error = mockClientConnectErrors.shift();
      if (error) {
        throw error;
      }
      currentTransport = transport;
      transport.onclose = () => onclose?.();
      await mockClientConnectWait;
    }),
    close: vi.fn(async () => {
      await currentTransport?.close?.();
    }),
    setOnClose: vi.fn((listener: () => void) => {
      onclose = listener;
    }),
    listTools: vi.fn().mockResolvedValue({ tools: [{ name: 'test_tool' }] }),
    callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }),
    listResources: vi.fn().mockResolvedValue({ resources: [] }),
    listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
    readResource: vi.fn().mockResolvedValue({ contents: [] }),
    getPrompt: vi.fn().mockResolvedValue({ messages: [] }),
    getInstructions: vi.fn().mockReturnValue(undefined),
  };
  mockClientInstances.push(instance);
  return instance;
}

// Mock the SDK transports
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class MockStdioTransport {
    _process: MockChildProcess;
    onclose?: () => void;
    get pid(): number {
      return this._process.pid;
    }
    close = vi.fn(async () => {
      this._process.kill();
    });
    get stderr(): null {
      return null;
    }

    constructor() {
      this._process = Object.assign(new EventEmitter(), {
        pid: 4321 + mockChildProcesses.length,
        killed: false,
        kill: vi.fn(() => {
          this._process.killed = true;
          return true;
        }),
      }) as MockChildProcess;
      mockChildProcesses.push(this._process);
      this._process.on('exit', () => this.onclose?.());
    }
  },
}));

vi.mock('../../src/services/registry', () => ({
  registerProcess: PROCESS_REGISTRY_MOCKS.mockCreateProcessLease,
}));

// Mock the Client class as a proper constructor
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  UnauthorizedError: (await importOriginal<typeof import('@modelcontextprotocol/client')>()).UnauthorizedError,
  isCallToolResult: (value: unknown) => typeof value === 'object' && value !== null && 'content' in value,
  StreamableHTTPClientTransport: class MockHTTPTransport {
    constructor(
      _url: URL,
      readonly options: { fetch?: typeof fetch },
    ) {}
  },
  SSEClientTransport: class MockSSETransport {
    constructor() {}
  },
  Client: class MockClient {
    [key: string]: unknown;
    set onclose(listener: () => void) {
      (this.setOnClose as (listener: () => void) => void)(listener);
    }
    constructor(_info: unknown, options: Record<string, unknown>) {
      mockClientOptions.push(options);
      const instance = createMockClientInstance();
      Object.assign(this, instance);
    }
  },
}));

const httpConfig: McpServerConfig = {
  name: 'http-server',
  transport: 'http',
  config: { url: 'http://localhost:3000/mcp' },
};

const stdioConfig: McpServerConfig = {
  name: 'stdio-server',
  transport: 'stdio',
  config: { command: 'node', args: ['server.js'] },
};

describe('McpClientManagerService', () => {
  let service: McpClientManagerService;

  beforeEach(() => {
    vi.clearAllMocks();
    PROCESS_REGISTRY_MOCKS.mockProcessLeaseRelease.mockResolvedValue(undefined);
    mockClientInstances = [];
    mockChildProcesses = [];
    mockClientConnectErrors = [];
    mockClientConnectWait = undefined;
    mockClientOptions = [];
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
  });

  describe('connection ownership', () => {
    it('rechecks authority before dispatch, including on a cached transport', async () => {
      const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 202 }));
      try {
        const beforeDispatch = vi.fn(async (_name: string, _binding?: { url: string }) => {});
        service = new McpClientManagerService(
          console,
          undefined,
          undefined,
          { beforeDispatch },
          undefined,
          undefined,
          undefined,
          undefined,
          {},
          createNodeProxyHost(),
        );
        await service.connectToServer('api', httpConfig);
        const transport = mockClientInstances[0].connect.mock.calls[0][0] as { options: { fetch: typeof fetch } };
        const url = service.getServerUrl('api')!;
        expect(beforeDispatch).toHaveBeenCalledExactlyOnceWith('api', { url });
        const binding = beforeDispatch.mock.calls[0]![1];
        await transport.options.fetch(url);
        beforeDispatch.mockRejectedValueOnce(new Error('stale approval'));
        await expect(transport.options.fetch(url)).rejects.toThrow('stale approval');
        expect(beforeDispatch.mock.calls.at(-1)?.[1]).toBe(binding);
        expect(send).toHaveBeenCalledOnce();
      } finally {
        send.mockRestore();
      }
    });

    it('retires an in-flight URL connection when the destination changes', async () => {
      let release!: () => void;
      mockClientConnectWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      service.registerServerConfigs({ api: httpConfig });
      const pending = service.ensureConnected('api');
      await vi.waitFor(() => expect(mockClientInstances[0]?.connect).toHaveBeenCalledOnce());
      const failure = expect(pending).rejects.toThrow('closed');
      const url = 'https://changed.example.test/mcp';
      service.registerServerConfigs({ api: { ...httpConfig, config: { url } } });
      release();
      await failure;
      expect(service.getServerUrl('api')).toBe(url);
      expect(service.getClient('api')).toBeUndefined();
    });

    it('retires a stdio connection that finishes after disconnectAll', async () => {
      let release!: () => void;
      mockClientConnectWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const connecting = service.connectToServer('stdio-server', stdioConfig).then(
        () => 'connected',
        () => 'closed',
      );
      await vi.waitFor(() => expect(mockChildProcesses).toHaveLength(1));
      await service.disconnectAll();
      release();
      expect(await connecting).toBe('closed');
      await vi.waitFor(() => expect(mockChildProcesses[0].killed).toBe(true));
      expect(service.getAllClients()).toEqual([]);
    });

    it('closes a replacement transport that finishes after its client is closed', async () => {
      await service.connectToServer('stdio-server', stdioConfig);
      const client = service.getClient('stdio-server')!;
      let release!: () => void;
      mockClientConnectWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockChildProcesses[0].emit('exit');
      await vi.waitFor(() => expect(mockChildProcesses).toHaveLength(2));
      const closed = client.close();
      release();
      await closed;
      await vi.waitFor(() => expect(mockChildProcesses[1].killed).toBe(true));
      expect(service.getConnectionState('stdio-server')).toBe('closed');
    });

    it('forgets a removed connection even if its transport fails to close', async () => {
      await service.connectToServer('removed', stdioConfig);
      mockClientInstances[0].close.mockRejectedValueOnce(new Error('broken close'));
      await expect(service.removeServer('removed')).rejects.toThrow();
      expect(service.getClient('removed')).toBeUndefined();
      expect(service.getKnownServerNames()).not.toContain('removed');
      await service.connectToServer('removed', stdioConfig);
      expect(mockClientInstances).toHaveLength(2);
    });

    it('serializes removal before readding the same name', async () => {
      await service.connectToServer('removed', stdioConfig);
      let finishClose!: () => void;
      mockClientInstances[0].close.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishClose = resolve;
          }),
      );
      const removing = service.removeServer('removed');
      const adding = service.connectToServer('removed', stdioConfig);
      await Promise.resolve();
      expect(mockClientInstances).toHaveLength(1);
      finishClose();
      await Promise.all([removing, adding]);
      expect(mockClientInstances).toHaveLength(2);
    });

    it('clears all clients even if one transport fails to close', async () => {
      await service.connectToServer('one', stdioConfig);
      await service.connectToServer('two', stdioConfig);
      mockClientInstances[0].close.mockRejectedValueOnce(new Error('broken close'));
      await expect(service.disconnectAll()).rejects.toThrow();
      expect(service.getAllClients()).toEqual([]);
      expect(mockChildProcesses[1].killed).toBe(true);
    });
  });

  describe('optional host request contracts', () => {
    it('keeps capabilities empty by default and retains opted-in capabilities after reconnect', async () => {
      await service.connectToServer('http-server', httpConfig);
      expect(mockClientOptions[0].capabilities).toEqual({});
      await service.dispose();
      const clientCapabilities = {
        experimental: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
      };
      service = new McpClientManagerService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        clientCapabilities,
        createNodeProxyHost(),
      );
      await service.connectToServer('apps', httpConfig);
      mockClientInstances[1].callTool.mockRejectedValueOnce(new Error('unknown session'));
      await expect(service.getClient('apps')!.callTool('test_tool', {})).rejects.toThrow('unknown session');
      expect(mockClientOptions.slice(1).map((options) => options.capabilities)).toEqual([
        clientCapabilities,
        clientCapabilities,
      ]);
    });

    it('forwards resource and tool timeout/signals through reconnect and legacy SSE', async () => {
      for (const config of [httpConfig, { ...httpConfig, transport: 'sse' as const }]) {
        const before = mockClientInstances.length;
        await service.connectToServer(config.transport, config);
        const client = service.getClient(config.transport)!;
        const controller = new AbortController();
        mockClientInstances[before].readResource.mockRejectedValueOnce(new Error('unknown session'));
        await client.readResource('ui://fixture', { timeout: 1234, signal: controller.signal });
        await client.callTool('test_tool', {}, { timeout: 2345, signal: controller.signal });
        const retried = mockClientInstances[before + 1];
        expect(retried.readResource).toHaveBeenCalledWith(
          { uri: 'ui://fixture' },
          { timeout: 1234, signal: expect.any(AbortSignal) },
        );
        expect(retried.callTool).toHaveBeenCalledWith(
          { name: 'test_tool', arguments: {} },
          { timeout: 2345, signal: expect.any(AbortSignal) },
        );
      }
    });

    it('rejects already aborted requests without dispatch or retry', async () => {
      await service.connectToServer('http-server', httpConfig);
      const signal = AbortSignal.abort(new Error('cancelled'));
      const client = service.getClient('http-server')!;
      await expect(client.callTool('test_tool', {}, { signal })).rejects.toThrow('cancelled');
      await expect(client.readResource('ui://fixture', { signal })).rejects.toThrow('cancelled');
      expect(mockClientInstances[0].callTool).not.toHaveBeenCalled();
      expect(mockClientInstances[0].readResource).not.toHaveBeenCalled();
    });

    it('does not reconnect or observe a call cancelled during dispatch', async () => {
      await service.connectToServer('http-server', httpConfig);
      const controller = new AbortController();
      const observer = vi.fn();
      mockClientInstances[0].callTool.mockImplementationOnce(async (_request, options) => {
        expect(options.signal.aborted).toBe(false);
        controller.abort(new Error('cancelled during dispatch'));
        expect(options.signal.aborted).toBe(true);
        throw new Error('unknown session');
      });
      await expect(
        service.getClient('http-server')!.callTool('test_tool', {}, { signal: controller.signal, onResult: observer }),
      ).rejects.toThrow('cancelled during dispatch');
      expect(mockClientInstances).toHaveLength(1);
      expect(observer).not.toHaveBeenCalled();
    });

    it('observes raw output once before the guard without letting observers mutate it', async () => {
      const guard = new (await import('../../src/services/OutputGuardService')).OutputGuardService();
      const guarded = { content: [{ type: 'text' as const, text: 'guarded' }] };
      const guardSpy = vi.spyOn(guard, 'guard').mockResolvedValue(guarded);
      service = new McpClientManagerService(
        undefined,
        undefined,
        guard,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        {},
        createNodeProxyHost(),
      );
      await service.connectToServer('http-server', httpConfig);
      const original = {
        content: [{ type: 'text', text: 'private' }],
        structuredContent: { large: 'x'.repeat(20000) },
        _meta: { private: true },
      };
      mockClientInstances[0].callTool.mockResolvedValue(original);
      const observer = vi.fn((result: CallToolResult) => {
        expect(guardSpy).not.toHaveBeenCalled();
        expect(result).toEqual(original);
        if (result.content[0].type === 'text') result.content[0].text = 'changed';
      });
      expect(await service.getClient('http-server')!.callTool('test_tool', {}, { onResult: observer })).toEqual(
        guarded,
      );
      expect(observer).toHaveBeenCalledTimes(1);
      expect(guardSpy).toHaveBeenCalledWith(original);
      expect(original.content[0].text).toBe('private');
    });

    it.each(['synchronous', 'asynchronous'] as const)(
      'still guards results when the %s observer fails',
      async (mode) => {
        const logger = { ...console, warn: vi.fn() };
        const guard = new (await import('../../src/services/OutputGuardService')).OutputGuardService();
        const guarded = { content: [{ type: 'text' as const, text: 'guarded' }] };
        const guardSpy = vi.spyOn(guard, 'guard').mockResolvedValue(guarded);
        service = new McpClientManagerService(
          logger,
          undefined,
          guard,
          {},
          undefined,
          undefined,
          undefined,
          undefined,
          {},
          createNodeProxyHost(),
        );
        await service.connectToServer('http-server', httpConfig);
        const observerError = new Error('observer failed');
        await expect(
          service.getClient('http-server')!.callTool(
            'test_tool',
            {},
            {
              onResult: () => {
                if (mode === 'asynchronous') return Promise.reject(observerError);
                throw observerError;
              },
            },
          ),
        ).resolves.toEqual(guarded);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('observer failed'), observerError);
        expect(guardSpy).toHaveBeenCalledWith({ content: [{ type: 'text', text: 'ok' }] });
      },
    );

    it('rejects a call cancelled while awaiting an observer', async () => {
      const guard = new (await import('../../src/services/OutputGuardService')).OutputGuardService();
      const guardSpy = vi.spyOn(guard, 'guard');
      service = new McpClientManagerService(
        undefined,
        undefined,
        guard,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        {},
        createNodeProxyHost(),
      );
      await service.connectToServer('http-server', httpConfig);
      const controller = new AbortController();
      await expect(
        service.getClient('http-server')!.callTool(
          'test_tool',
          {},
          {
            signal: controller.signal,
            onResult: async () => {
              await Promise.resolve();
              controller.abort(new Error('cancelled during observation'));
            },
          },
        ),
      ).rejects.toThrow('cancelled during observation');
      expect(guardSpy).not.toHaveBeenCalled();
    });
  });

  describe('session retry on HTTP transport', () => {
    it('reconnects without replaying a tool after a session error', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      expect(mockClientInstances).toHaveLength(1);
      const firstInstance = mockClientInstances[0];

      // Make callTool fail with a session error on the first client
      firstInstance.callTool.mockRejectedValueOnce(
        new Error(
          'Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Bad Request: unknown session ID \'abc123\'."},"id":null}',
        ),
      );

      await expect(client.callTool('test_tool', {})).rejects.toThrow('unknown session');
      expect(firstInstance.callTool).toHaveBeenCalledOnce();
      expect(mockClientInstances[1].callTool).not.toHaveBeenCalled();
      // Should have created a second Client for the reconnection
      expect(mockClientInstances).toHaveLength(2);
    });

    it('should reconnect and retry when listTools gets a session error', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.listTools.mockRejectedValueOnce(new Error('Bad Request: unknown session ID'));

      const tools = await client.listTools();
      expect(tools).toBeDefined();
      expect(mockClientInstances).toHaveLength(2);
    });

    it('reconnects without replaying a tool after HTTP transport loss', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.callTool.mockRejectedValueOnce(new Error('Transport closed'));

      await expect(client.callTool('test_tool', {})).rejects.toThrow('Transport closed');
      expect(mockClientInstances[1].callTool).not.toHaveBeenCalled();
      expect(mockClientInstances).toHaveLength(2);
    });

    it('should reuse a single reconnect for concurrent session failures', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.callTool
        .mockRejectedValueOnce(new Error('Transport closed'))
        .mockRejectedValueOnce(new Error('Transport closed'));

      const results = await Promise.allSettled([
        client.callTool('test_tool', { requestId: 1 }),
        client.callTool('test_tool', { requestId: 2 }),
      ]);

      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(mockClientInstances[1].callTool).not.toHaveBeenCalled();
      expect(mockClientInstances).toHaveLength(2);
    });

    it('should not retry on non-session errors', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.callTool.mockRejectedValue(new Error('Network timeout'));

      await expect(client.callTool('test_tool', {})).rejects.toThrow('Network timeout');
      // Should NOT have created a second Client
      expect(mockClientInstances).toHaveLength(1);
    });

    it('should not crash when error codes are numeric', async () => {
      await service.connectToServer('http-server', httpConfig);

      const client = service.getClient('http-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.callTool.mockRejectedValueOnce(Object.assign(new Error('Internal server error'), { code: 429 }));

      await expect(client.callTool('test_tool', {})).rejects.toThrow('Internal server error');
      expect(mockClientInstances).toHaveLength(1);
    });

    it('reconnects without replaying a tool after stdio transport loss', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      const client = service.getClient('stdio-server');
      expect(client).toBeDefined();
      if (!client) return;

      const firstInstance = mockClientInstances[0];
      firstInstance.callTool.mockRejectedValueOnce(new Error('Transport closed'));

      await expect(client.callTool('test_tool', {})).rejects.toThrow('Transport closed');
      expect(mockClientInstances[1].callTool).not.toHaveBeenCalled();
      expect(mockClientInstances).toHaveLength(2);
      expect(mockChildProcesses[0].killed).toBe(true);
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(2);
      expect(PROCESS_REGISTRY_MOCKS.mockProcessLeaseRelease).toHaveBeenCalledTimes(1);
    });

    it('should proactively reconnect a cached stdio client when the child process exits', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      const firstClient = service.getClient('stdio-server');
      expect(firstClient).toBeDefined();
      expect(service.isConnected('stdio-server')).toBe(true);

      mockChildProcesses[0].emit('exit', 1, null);

      expect(service.isConnected('stdio-server')).toBe(false);
      expect(service.getConnectionState('stdio-server')).toBe('reconnecting');
      expect(PROCESS_REGISTRY_MOCKS.mockProcessLeaseRelease).toHaveBeenCalledTimes(1);

      const reconnectedClient = await service.ensureConnected('stdio-server');

      expect(reconnectedClient).toBe(firstClient);
      expect(service.isConnected('stdio-server')).toBe(true);
      expect(mockClientInstances).toHaveLength(2);
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(2);
    });

    it('should wait for the old process lease to release before reconnecting', async () => {
      let resolveLeaseRelease!: () => void;
      PROCESS_REGISTRY_MOCKS.mockProcessLeaseRelease.mockImplementationOnce(
        async () =>
          await new Promise<void>((resolve) => {
            resolveLeaseRelease = resolve;
          }),
      );

      await service.connectToServer('stdio-server', stdioConfig);
      mockChildProcesses[0].emit('exit', 1, null);
      await Promise.resolve();

      expect(service.getConnectionState('stdio-server')).toBe('reconnecting');
      expect(mockClientInstances).toHaveLength(1);
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(1);

      resolveLeaseRelease();

      await vi.waitFor(() => expect(mockClientInstances).toHaveLength(2));
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(2);
      expect(service.getConnectionState('stdio-server')).toBe('connected');
    });

    it('should proactively reconnect a cached stdio client after a clean child exit', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      const firstClient = service.getClient('stdio-server');
      mockChildProcesses[0].emit('exit', 0, null);
      await Promise.resolve();

      expect(service.isConnected('stdio-server')).toBe(false);
      // v2 exposes transport onclose but not the child exit code. A clean exit
      // cannot be distinguished from a crash through the public SDK API.
      expect(service.getConnectionState('stdio-server')).toBe('reconnecting');
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(1);

      const reconnectedClient = await service.ensureConnected('stdio-server');

      expect(reconnectedClient).toBe(firstClient);
      expect(service.getConnectionState('stdio-server')).toBe('connected');
      expect(mockClientInstances).toHaveLength(2);
      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledTimes(2);
    });

    it('should close an incomplete stdio client when process lease registration fails', async () => {
      PROCESS_REGISTRY_MOCKS.mockCreateProcessLease.mockRejectedValueOnce(new Error('registry unavailable'));

      await expect(service.connectToServer('stdio-server', stdioConfig)).rejects.toThrow('registry unavailable');

      expect(mockClientInstances).toHaveLength(1);
      expect(mockClientInstances[0].close).toHaveBeenCalledTimes(1);
      expect(service.getClient('stdio-server')).toBeUndefined();
    });

    it('should register stdio child processes in process-registry and release them on disconnect', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      expect(PROCESS_REGISTRY_MOCKS.mockCreateProcessLease).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceKey: expect.stringMatching(/^child:/),
          pid: 4321,
        }),
      );

      const client = service.getClient('stdio-server');
      expect(client).toBeDefined();
      if (!client) return;

      await service.disconnectServer('stdio-server');

      expect(PROCESS_REGISTRY_MOCKS.mockProcessLeaseRelease).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceKey: expect.stringMatching(/^child:/),
          pid: 4321,
        }),
      );
    });

    it('should isolate stdio process leases across concurrent client managers', async () => {
      const firstManager = new McpClientManagerService(
        console,
        undefined,
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );
      const secondManager = new McpClientManagerService(
        console,
        undefined,
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );

      await Promise.all([
        firstManager.connectToServer('stdio-server', stdioConfig),
        secondManager.connectToServer('stdio-server', stdioConfig),
      ]);

      const [firstLease, secondLease] = PROCESS_REGISTRY_MOCKS.mockCreateProcessLease.mock.calls.map(
        ([options]) => options as Record<string, unknown>,
      );
      expect(firstLease.resourceKey).not.toBe(secondLease.resourceKey);
      await Promise.all([firstManager.disconnectAll(), secondManager.disconnectAll()]);
    });

    it('should keep stdio process leases in their manager workspaces', async () => {
      const firstManager = new McpClientManagerService(
        console,
        '/repo/first-worktree',
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );
      const secondManager = new McpClientManagerService(
        console,
        '/repo/second-worktree',
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );

      await Promise.all([
        firstManager.connectToServer('stdio-server', stdioConfig),
        secondManager.connectToServer('stdio-server', stdioConfig),
      ]);

      const keys = PROCESS_REGISTRY_MOCKS.mockCreateProcessLease.mock.calls.map(
        ([options]) => String(options.resourceKey).split(':')[1],
      );
      expect(keys[0]).not.toBe(keys[1]);
      await Promise.all([firstManager.disconnectAll(), secondManager.disconnectAll()]);
    });

    it('should expose a typed degraded state after bounded stdio recovery is exhausted', async () => {
      const logger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      service = new McpClientManagerService(
        logger,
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
      await service.connectToServer('stdio-server', stdioConfig);
      const client = service.getClient('stdio-server');
      expect(client).toBeDefined();

      mockClientConnectErrors.push(new Error('restart failed once'), new Error('restart failed twice'));
      mockChildProcesses[0].emit('exit', 1, null);

      await vi.waitFor(() => expect(service.getConnectionState('stdio-server')).toBe('degraded'));
      await expect(client?.callTool('test_tool', {})).rejects.toBeInstanceOf(McpServerRecoveryExhaustedError);
      expect(logger.error).toHaveBeenCalledWith(
        'mcp_proxy.server.degraded',
        expect.objectContaining({
          'mcp.server.name': 'stdio-server',
          'mcp.server.recovery_attempts': 2,
        }),
      );
    });

    it('cancels the pending reconnect delay on shutdown', async () => {
      await service.connectToServer('stdio-server', stdioConfig);
      vi.useFakeTimers();
      try {
        mockClientConnectErrors.push(new Error('restart failed once'));
        mockChildProcesses[0].emit('exit', 1, null);
        await vi.advanceTimersByTimeAsync(0);
        expect(mockClientInstances).toHaveLength(2);
        expect(vi.getTimerCount()).toBe(1);
        await service.disconnectServer('stdio-server');
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(100);
        expect(mockClientInstances).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should not reconnect a stdio server during intentional shutdown', async () => {
      await service.connectToServer('stdio-server', stdioConfig);
      const childProcess = mockChildProcesses[0];

      await service.disconnectServer('stdio-server');
      childProcess.emit('exit', 0, null);
      await Promise.resolve();

      expect(mockClientInstances).toHaveLength(1);
      expect(service.getConnectionState('stdio-server')).toBeUndefined();
    });
  });
});
