import { type AuthProvider, type Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { PrivateTransport } from '../dataTypes/PrivateTransport';
import { type ProxyAsyncContext, type ProxyHostService, requireProxyHost } from '../host';
import { executeWebFetch } from './effectHttpFetch';
import type { LoggerLike } from './logger';
import type { OutputSchemaValidationOptions } from './OutputSchemaCompatibilityClient';

export type DownstreamClient = Pick<
  Client,
  | 'getInstructions'
  | 'getServerCapabilities'
  | 'close'
  | 'listTools'
  | 'listResources'
  | 'listPrompts'
  | 'readResource'
  | 'callTool'
  | 'getPrompt'
>;

interface Caller {
  check(): Promise<void>;
  auth?: AuthProvider;
  warnings?: OutputSchemaValidationOptions;
}
interface Entry {
  ready: Promise<Client>;
  users: number;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

const DEFAULT_IDLE_MS = 5 * 60_000;

/** Only the SDK connection is shared. Credentials, output warnings and dispatch guards belong to the calling lease. */
export class McpHttpPool {
  private readonly entries = new Map<string, Entry>();
  private readonly calls: ProxyAsyncContext<{ caller?: Caller }>;
  private readonly shutdown = new AbortController();

  constructor(
    private readonly idleMs = DEFAULT_IDLE_MS,
    host?: ProxyHostService,
    private readonly logger?: Pick<LoggerLike, 'warn'>,
  ) {
    if (!Number.isSafeInteger(idleMs) || idleMs <= 0 || idleMs > 2147483647) throw new Error('Invalid MCP idle TTL.');
    this.calls = requireProxyHost(host).createAsyncContext<{ caller?: Caller }>();
  }

  private current(): Caller {
    const caller = this.calls.getStore()?.caller;
    if (!caller || this.shutdown.signal.aborted) throw new Error('MCP request is no longer active.');
    return caller;
  }

  private async open(url: string, create: (warnings?: OutputSchemaValidationOptions) => Client) {
    const client = create(
      this.current().warnings
        ? {
            mode: 'warn',
            onWarning: (warning) => this.calls.getStore()?.caller?.warnings?.onWarning(warning),
          }
        : undefined,
    );
    let opening = true;
    let privateOnly = false;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(this.current().auth ? { authProvider: { token: async () => this.current().auth?.token() } } : {}),
      fetch: async (input, init) => {
        const caller = this.current();
        await caller.check();
        this.current();
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (target.origin !== new URL(url).origin) throw new Error('Unexpected MCP destination.');
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const response = await executeWebFetch(input, {
          ...init,
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal,
        });
        if (
          response.headers.has('mcp-session-id') ||
          (opening && (response.status === 401 || response.status === 403))
        ) {
          privateOnly = true;
          await response.body?.cancel();
          throw new PrivateTransport({ message: 'Stateful MCP transport.' });
        }
        return response;
      },
    });
    try {
      await client.connect(transport);
      opening = false;
      if (privateOnly || transport.sessionId) throw new PrivateTransport({ message: 'Stateful MCP transport.' });
      return client;
    } catch (error) {
      await client.close();
      if (privateOnly) throw new PrivateTransport({ message: 'Stateful MCP transport.' });
      throw error;
    }
  }

  private retire(key: string, entry: Entry) {
    if (this.entries.get(key) === entry) this.entries.delete(key);
    clearTimeout(entry.timer);
    return (entry.closing ??= entry.ready.then(
      (client) => client.close(),
      () => undefined,
    ));
  }

  async dispose() {
    this.shutdown.abort();
    await Promise.all([...this.entries].map(([key, entry]) => this.retire(key, entry)));
  }

  async lease(
    key: string,
    url: string,
    caller: Caller,
    create: (warnings?: OutputSchemaValidationOptions) => Client,
  ): Promise<DownstreamClient | undefined> {
    let closed = false;
    const check = async () => {
      if (closed || this.shutdown.signal.aborted) throw new Error('MCP lease is closed.');
      await caller.check();
      if (closed || this.shutdown.signal.aborted) throw new Error('MCP lease is closed.');
    };
    const use = async <T>(operation: (client: Client) => Promise<T>) => {
      await check();
      const context: { caller?: Caller } = { caller: { ...caller, check } };
      return this.calls.run(context, async () => {
        let entry = this.entries.get(key);
        if (!entry) {
          entry = { ready: this.open(url, create), users: 0 };
          this.entries.set(key, entry);
          const pending = entry;
          void pending.ready.catch(() => {
            if (this.entries.get(key) === pending) this.entries.delete(key);
          });
        }
        clearTimeout(entry.timer);
        entry.users++;
        try {
          const client = await entry.ready;
          await check();
          const result = await operation(client);
          await check();
          return result;
        } catch (error) {
          if (error instanceof PrivateTransport) await this.retire(key, entry);
          throw error;
        } finally {
          context.caller = undefined;
          if (--entry.users === 0 && this.entries.get(key) === entry) {
            const idle = entry;
            idle.timer = setTimeout(() => {
              if (!idle.users) void this.retire(key, idle).catch(() => this.logger?.warn('MCP idle close failed.'));
            }, this.idleMs);
            idle.timer.unref?.();
          }
        }
      });
    };
    // A session holds only its metadata and lease. Operations reacquire after idle eviction.
    let metadata: {
      capabilities: ReturnType<Client['getServerCapabilities']>;
      instructions: ReturnType<Client['getInstructions']>;
    };
    try {
      metadata = await use(async (client) => ({
        capabilities: structuredClone(client.getServerCapabilities()),
        instructions: client.getInstructions(),
      }));
    } catch (error) {
      if (error instanceof PrivateTransport) return undefined;
      throw error;
    }
    return {
      getInstructions: () => metadata.instructions,
      getServerCapabilities: () => metadata.capabilities,
      close: async () => {
        closed = true;
      },
      listTools: (...args) => use((client) => client.listTools(...args)),
      listResources: (...args) => use((client) => client.listResources(...args)),
      listPrompts: (...args) => use((client) => client.listPrompts(...args)),
      readResource: (...args) => use((client) => client.readResource(...args)),
      callTool: (...args) => use((client) => client.callTool(...args)),
      getPrompt: (...args) => use((client) => client.getPrompt(...args)),
    };
  }
}
