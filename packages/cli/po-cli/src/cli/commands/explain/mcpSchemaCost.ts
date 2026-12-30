import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../../bin/hostBootstrap';

const CACHE_DIRECTORY = 'mcp-schema-cache';
const CACHE_VERSION = 1;
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 10_000;

interface StdioServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpServerCost {
  name: string;
  tokens: number;
  toolCount: number;
  /** Read from the on-disk snapshot rather than a fresh handshake. */
  cached: boolean;
  /** Why this server could not be priced. Set only when tokens is 0. */
  unavailable?: string;
}

export interface McpSchemaCost {
  servers: McpServerCost[];
  totalTokens: number;
}

export interface McpSchemaCostOptions {
  /** The resolved MCP config Pi will load. */
  configPath: string;
  homePoDirectory: string;
  cwd: string;
  environment: Record<string, string | undefined>;
  countTokens: (text: string) => number;
  timeoutMs?: number;
}

function asStdioServer(value: unknown): StdioServer | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.command !== 'string' || !record.command) return undefined;
  const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === 'string') : [];
  const env =
    typeof record.env === 'object' && record.env !== null
      ? Object.fromEntries(
          Object.entries(record.env as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : undefined;
  return { command: record.command, args, ...(env ? { env } : {}) };
}

function cachePath(server: StdioServer, homePoDirectory: string): string {
  const env = Object.entries(server.env ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const identity = [CACHE_VERSION, server.command, server.args, env];
  if (!cliHost.hostCrypto.sha256Sync) throw new Error('SHA-256 hashing unavailable.');
  const digest = Buffer.from(
    cliHost.hostCrypto.sha256Sync(new TextEncoder().encode(JSON.stringify(identity))),
  ).toString('hex');
  return cliHost.path.join(homePoDirectory, CACHE_DIRECTORY, `${digest}.json`);
}

async function readCache(file: string): Promise<{ tokens: number; toolCount: number } | undefined> {
  try {
    const content = getOrThrow(await cliHost.files(cliHost.path.dirname(file)).readTextFile(file, BACKGROUND_CONTEXT));
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { tokens, toolCount } = parsed as Record<string, unknown>;
    if (typeof tokens !== 'number' || typeof toolCount !== 'number') return undefined;
    return { tokens, toolCount };
  } catch {
    return undefined;
  }
}

async function writeCache(file: string, value: { tokens: number; toolCount: number }): Promise<void> {
  try {
    const fs = cliHost.files(cliHost.path.dirname(file));
    if (!fs.writeFileWithOptions) throw new Error('File creation with mode unavailable.');
    getOrThrow(
      await fs.writeFileWithOptions(
        file,
        JSON.stringify(value),
        { mode: 0o600, createParentDirs: true },
        BACKGROUND_CONTEXT,
      ),
    );
  } catch {
    // A cache that cannot be written only costs the next run a handshake.
  }
}

/**
 * Runs the MCP initialize/tools handshake and returns the advertised tools.
 *
 * The server is a configured executable, so this trusts it the same way a
 * session does, but it is killed as soon as the tool list arrives rather than
 * being left running.
 */
class McpSchemaHandshakeFailure extends Data.TaggedError('McpSchemaHandshakeFailure')<{
  readonly cause: unknown;
}> {}

async function listTools(server: StdioServer, options: McpSchemaCostOptions): Promise<unknown[]> {
  const outcome = await cliHost.run(
    Effect.callback<unknown[], McpSchemaHandshakeFailure>((resume) => {
      const child = cliHost.processControl.spawnMcpStdio(server.command, server.args, {
        cwd: options.cwd,
        env: { ...options.environment, ...server.env },
      });

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
      };
      const finish = (complete: () => void): void => {
        if (settled) return;
        cleanup();
        complete();
      };
      const fail = (cause: unknown): void =>
        finish(() => resume(Effect.fail(new McpSchemaHandshakeFailure({ cause }))));

      timer = setTimeout(() => fail(new Error('timed out')), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      const send = (message: unknown): void => {
        if (child.stdin && !child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`);
      };

      const decoder = new TextDecoder();
      let buffer = '';
      if (!child.stdout) {
        fail(new Error('server stdout unavailable'));
        return Effect.sync(cleanup);
      }
      child.stdout.on('data', (chunk: Uint8Array) => {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let message: { id?: number; result?: { tools?: unknown[] } };
          try {
            message = JSON.parse(line) as typeof message;
          } catch {
            continue;
          }
          if (message.id === 1) {
            send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
          }
          if (message.id === 2) finish(() => resume(Effect.succeed(message.result?.tools ?? [])));
        }
      });

      child.on('error', (error) => fail(error));
      child.on('exit', () => fail(new Error('server exited before reporting tools')));

      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'po-explain', version: '1' },
        },
      });
      return Effect.sync(cleanup);
    }).pipe(Effect.result),
  );
  if (Result.isFailure(outcome)) {
    const { cause } = outcome.failure;
    if (cause instanceof Error) throw cause;
    throw new Error('MCP schema handshake failed', { cause });
  }
  return outcome.success;
}

async function priceServer(name: string, configured: unknown, options: McpSchemaCostOptions): Promise<McpServerCost> {
  const server = asStdioServer(configured);
  if (!server) return { name, tokens: 0, toolCount: 0, cached: false, unavailable: 'not a stdio server' };

  const file = cachePath(server, options.homePoDirectory);
  const hit = await readCache(file);
  if (hit) return { name, tokens: hit.tokens, toolCount: hit.toolCount, cached: true };

  try {
    const tools = await listTools(server, options);
    const value = { tokens: options.countTokens(JSON.stringify(tools)), toolCount: tools.length };
    await writeCache(file, value);
    return { name, ...value, cached: false };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { name, tokens: 0, toolCount: 0, cached: false, unavailable: detail };
  }
}

/**
 * Prices the tool schemas every configured MCP server puts in the system
 * prompt.
 *
 * Servers only report their tools once connected, so this spawns each one and
 * snapshots the result under the home Po directory. Handshakes run in
 * parallel and the snapshot is keyed on the server descriptor, so a changed
 * command or pinned version re-prices and everything else stays instant.
 */
export async function priceMcpToolSchemas(options: McpSchemaCostOptions): Promise<McpSchemaCost> {
  const content = getOrThrow(
    await cliHost.files(cliHost.path.dirname(options.configPath)).readTextFile(options.configPath, BACKGROUND_CONTEXT),
  );
  const parsed = JSON.parse(content) as {
    mcpServers?: Record<string, unknown>;
  };
  const entries = Object.entries(parsed.mcpServers ?? {});
  const servers = await Promise.all(entries.map(([name, configured]) => priceServer(name, configured, options)));
  return { servers, totalTokens: servers.reduce((total, server) => total + server.tokens, 0) };
}
