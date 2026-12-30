// Loopback MCP server that exposes Pi's tools to Antigravity. A tools/call does
// not run anything here: it becomes a pending call that Pi executes, and the
// HTTP response stays open until Pi's tool result resolves it.
import type { Tool } from '@earendil-works/pi-ai';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

import { error as logError, warn } from './debug.js';

/** MCP server name. Antigravity shows its tools as `mcp_pi_<tool>`. */
export const MCP_SERVER_NAME = 'pi';
const MCP_PATH_PREFIX = '/mcp/';
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const textEncoder = new TextEncoder();

export interface McpHttpServerHandle {
  readonly port: number;
  close(): Promise<void> | void;
}

export interface McpHttpCapabilities {
  createHttpServer(options: {
    readonly host: string;
    readonly port: number;
    readonly handle: (request: Request) => Promise<Response>;
  }): Promise<McpHttpServerHandle>;
}

export interface McpCryptoCapabilities {
  timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean;
}

export interface McpServerCapabilities {
  readonly http: McpHttpCapabilities;
  readonly crypto: McpCryptoCapabilities;
}

export interface BridgeMcpHost {
  start(): Promise<BridgeMcpServer>;
}

function randomHex(byteLength: number): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(byteLength));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function assertCapabilities(capabilities: McpServerCapabilities | undefined): McpServerCapabilities {
  if (
    !capabilities ||
    typeof capabilities.http?.createHttpServer !== 'function' ||
    typeof capabilities.crypto?.timingSafeEqual !== 'function'
  ) {
    throw new Error('BridgeMcpServer requires injected HTTP and crypto capabilities');
  }
  return capabilities;
}

interface SharedHttp {
  server: McpHttpServerHandle | undefined;
  host: string;
  routes: Map<string, BridgeMcpServer>;
  pending: number;
  ready: Promise<SharedHttp>;
}

/**
 * Scoped loopback HTTP server pool for BridgeMcpServer instances.
 * Shares one ephemeral loopback listener per host instance without module-global state.
 */
export function createBridgeMcpHost(rawCapabilities: McpServerCapabilities): BridgeMcpHost {
  const capabilities = assertCapabilities(rawCapabilities);
  let sharedHttp: SharedHttp | undefined;

  const releaseShared = (shared: SharedHttp): void => {
    if (shared.routes.size !== 0 || shared.pending !== 0) return;
    if (sharedHttp === shared) sharedHttp = undefined;
    const handle = shared.server;
    shared.server = undefined;
    if (handle) {
      void Promise.resolve(handle.close()).catch((error) => {
        warn('mcp: http close failed', error);
      });
    }
  };

  const acquireSharedHttp = (): SharedHttp => {
    if (sharedHttp) {
      sharedHttp.pending += 1;
      return sharedHttp;
    }
    const routes = new Map<string, BridgeMcpServer>();
    const shared: SharedHttp = {
      server: undefined,
      host: '',
      routes,
      pending: 1,
      ready: undefined as unknown as Promise<SharedHttp>,
    };
    const handleRequest = async (req: Request): Promise<Response> => {
      if (req.headers.get('host') !== shared.host) {
        return new Response(null, { status: 404 });
      }
      let routePath: string;
      try {
        const parsed = new URL(req.url);
        routePath = `${parsed.pathname}${parsed.search}`;
      } catch {
        return new Response(null, { status: 404 });
      }
      const target = routes.get(routePath);
      if (!target) {
        return new Response(null, { status: 404 });
      }
      try {
        return await target.handle(req);
      } catch (error) {
        if (isAbortError(error)) return new Response(null, { status: 503 });
        logError('mcp: request failed', error);
        return new Response(null, { status: 500 });
      }
    };
    shared.ready = capabilities.http
      .createHttpServer({ host: '127.0.0.1', port: 0, handle: handleRequest })
      .then((server) => {
        shared.server = server;
        shared.host = `127.0.0.1:${server.port}`;
        return shared;
      })
      .catch((error) => {
        if (sharedHttp === shared) sharedHttp = undefined;
        throw error;
      });
    sharedHttp = shared;
    return shared;
  };

  return {
    async start(): Promise<BridgeMcpServer> {
      const shared = acquireSharedHttp();
      try {
        await shared.ready;
        const path = `${MCP_PATH_PREFIX}${randomHex(16)}`;
        const instance = BridgeMcpServer.create(
          shared,
          capabilities.crypto,
          releaseShared,
          path,
          `http://${shared.host}${path}`,
        );
        shared.routes.set(path, instance);
        return instance;
      } finally {
        shared.pending -= 1;
        releaseShared(shared);
      }
    },
  };
}

export interface PendingCall {
  /** Bridge-minted id, used as the Pi tool call id. */
  id: string;
  /** Pi tool name. */
  name: string;
  arguments: Record<string, unknown>;
  resolve(result: CallToolResult): void;
}

/** Pi tool name to the MCP name Antigravity sees, limited to MCP's name charset. */
export function wireName(piName: string): string {
  const stripped = piName.startsWith('mcp__') ? piName.slice('mcp__'.length) : piName;
  return stripped.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

interface ActiveRequest {
  abort(): void;
}

export class BridgeMcpServer {
  readonly token = randomHex(32);
  /** ACP session whose calls are accepted; Antigravity sends it as conversation_id. */
  conversationId: string | undefined;
  onCall: (call: PendingCall) => void = (call) =>
    call.resolve({ isError: true, content: [{ type: 'text', text: 'No Pi turn is waiting for tools.' }] });

  private tools: Tool[] = [];
  private toPi = new Map<string, string>();
  private readonly idPrefix = `agy_${randomHex(4)}_`;
  private nextId = 0;
  private readonly activeRequests = new Set<ActiveRequest>();
  private closed = false;

  private constructor(
    private readonly shared: SharedHttp,
    private readonly crypto: McpCryptoCapabilities,
    private readonly releaseShared: (shared: SharedHttp) => void,
    private readonly path: string,
    readonly url: string,
  ) {}

  /** @internal */
  static create(
    shared: SharedHttp,
    crypto: McpCryptoCapabilities,
    releaseShared: (shared: SharedHttp) => void,
    path: string,
    url: string,
  ): BridgeMcpServer {
    return new BridgeMcpServer(shared, crypto, releaseShared, path, url);
  }

  static async start(capabilities: McpServerCapabilities): Promise<BridgeMcpServer> {
    return createBridgeMcpHost(capabilities).start();
  }

  /** Antigravity reads tools/list when a session opens, so set tools before session/new. */
  setTools(tools: Tool[]): void {
    this.tools = [];
    this.toPi.clear();
    for (const tool of tools) {
      const name = wireName(tool.name);
      if (this.toPi.has(name)) {
        warn(`mcp: skipping ${tool.name}, its MCP name ${name} is taken`);
        continue;
      }
      this.toPi.set(name, tool.name);
      this.tools.push(tool);
    }
  }

  /**
   * Whether a permission request's tool call is one of these Pi tools. agy 1.5.26 sends
   * `call_mcp_tool` with `rawInput.ServerName`/`ToolName`; earlier versions name it `mcp_pi_<tool>`.
   */
  ownsAgentTool(toolCall: { name?: unknown; rawInput?: unknown }): boolean {
    const { name, rawInput } = toolCall;
    if (name === 'call_mcp_tool') {
      const input = (rawInput ?? {}) as { ServerName?: unknown; ToolName?: unknown };
      return (
        input.ServerName === MCP_SERVER_NAME && typeof input.ToolName === 'string' && this.toPi.has(input.ToolName)
      );
    }
    const prefix = `mcp_${MCP_SERVER_NAME}_`;
    return typeof name === 'string' && name.startsWith(prefix) && this.toPi.has(name.slice(prefix.length));
  }

  descriptor() {
    return {
      type: 'http' as const,
      name: MCP_SERVER_NAME,
      url: this.url,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shared.routes.delete(this.path);
    for (const active of this.activeRequests) active.abort();
    this.activeRequests.clear();
    this.releaseShared(this.shared);
  }

  private authorized(req: Request): boolean {
    const expected = textEncoder.encode(`Bearer ${this.token}`);
    const actual = textEncoder.encode(req.headers.get('authorization') ?? '');
    return actual.byteLength === expected.byteLength && this.crypto.timingSafeEqual(actual, expected);
  }

  /** @internal */
  async handle(req: Request): Promise<Response> {
    if (this.closed) return new Response(null, { status: 404 });
    if (!this.authorized(req)) return new Response(null, { status: 401 });
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
      return new Response(null, { status: 413 });
    }
    // Stateless transport: one MCP server per HTTP request.
    const server = this.createMcpServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    let rejectAborted!: (reason?: unknown) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = reject;
    });
    aborted.catch(() => {});
    const active: ActiveRequest = {
      abort: () => {
        void transport.close();
        void server.close();
        rejectAborted(new DOMException('MCP server closed', 'AbortError'));
      },
    };
    this.activeRequests.add(active);
    const onSignalAbort = () => active.abort();
    if (req.signal.aborted) {
      active.abort();
    } else {
      req.signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    try {
      await server.connect(transport);
      return await Promise.race([transport.handleRequest(req), aborted]);
    } finally {
      req.signal.removeEventListener('abort', onSignalAbort);
      this.activeRequests.delete(active);
      void transport.close();
      void server.close();
    }
  }

  private createMcpServer(): Server {
    const server = new Server({ name: MCP_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools.map((tool) => ({
        name: wireName(tool.name),
        description: tool.description,
        // MCP requires an object root, including schemas expressed only as unions.
        inputSchema: { type: 'object' as const, ...tool.parameters },
      })),
    }));
    // Pi validates and executes the call; this boundary checks only name and owner.
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const piName = this.toPi.get(request.params.name);
      if (!piName) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
      const conversation = request.params._meta?.['antigravity.google/conversation_id'];
      if (conversation !== undefined && conversation !== this.conversationId) {
        throw new McpError(ErrorCode.InvalidRequest, 'Tool call belongs to another Antigravity session');
      }
      const args = request.params.arguments;
      return new Promise<CallToolResult>((resolve) => {
        this.onCall({
          // Unique per server, so ids copied from another session never match.
          id: `${this.idPrefix}${++this.nextId}`,
          name: piName,
          arguments: typeof args === 'object' && args !== null ? args : {},
          resolve,
        });
      });
    });
    return server;
  }
}
