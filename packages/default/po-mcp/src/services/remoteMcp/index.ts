// Edge-safe URL MCP client: header auth only, no filesystem, no OAuth. Every request goes
// through the shared outbound policy, so a configured URL cannot reach private or own-zone hosts.

import type { PoHeadlessContent, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { type McpVault, VaultError } from '@agimon-ai/po-vault';
import { guardedFetch, outboundHostRefusal } from '@agimon-ai/po-web-security/outboundHost';
import type { CallToolResult, Client } from '@modelcontextprotocol/client';
import { Cause, Effect, Exit } from 'effect';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { MCP_APP_CLIENT_CAPABILITIES } from '../../constants/mcp';
import { RemoteMcpOperationError } from '../../dataTypes/remoteMcpErrors';
import { isDestructiveMcpTool, mcpToolApproval, type McpApprovalState } from '../mcpApproval';
import { checkedAppContent } from '../mcpApps';
import { normalizeMcpAppMetadata, mcpToolExecutionMetadata, type CatalogTool } from '../mcpCatalog';
import { createMcpPermit } from '../mcpConnections/permit';
import { modelInputSchema } from '../mcpFileParams';
import { resolveMcpRunner } from '../mcpRunner';
import { USER_MCP_SCOPE } from '../mcpScope';
import { createSecretResolver, secretFingerprint } from '../mcpSecrets';
import type { McpDirectTool, McpSessionToolsService } from '../mcpSessionTools';
import { toHeadlessToolResult } from '../mcpTools';
import { createMcpEngine, type McpEngine } from '../workspaceEngine';
import type { ApprovedStdioServer, PoMcpRemoteServer, PoMcpRemoteServersService, RemoteMcpFailure } from './type';

export const PO_MCP_REMOTE_SERVERS_SERVICE = 'po/mcp-remote-servers';
/** Bound by the host at the host level, so every session it opens inherits it. */
export const PO_MCP_REMOTE_SERVERS_CONTRACT = defineServiceContract<PoMcpRemoteServersService>()(
  'po/mcp-remote-servers',
  {
    scope: 'host',
    description: 'Remote URL MCP servers and the saved approval a host without a filesystem config lends its sessions.',
  },
);
/** Largest single MCP response accepted from a remote server. */
export const REMOTE_MCP_MAX_BYTES = 4 * 1024 * 1024;
/** Deadline for one MCP request, including its body. */
export const REMOTE_MCP_TIMEOUT_MS = 30_000;
/** Tools kept per server, so one server cannot flood the model's context. */
export const REMOTE_MCP_MAX_TOOLS = 128;
const REMOTE_MCP_PROTOCOLS = ['https:'] as const;
const CLIENT_INFO = { name: 'po-cloud', version: '1.0.0' };
/** The one failure for any unresolved reference, as the Node proxy reports it: never a name or a value. */
export const REMOTE_MCP_SECRET_ERROR = 'MCP secret reference could not be resolved.';
const VAULT_REF = /\$\{vault:([A-Za-z0-9._-]{1,64})\}/gu;
const VAULT_REF_MARKER = '${vault:';

/** The result of connecting a session's remote servers: their tools, and the servers that failed. */
export interface RemoteMcpConnection {
  readonly sessionTools: McpSessionToolsService;
  /** Names of currently connected servers, including servers that expose zero tools. */
  readonly connectedServers: readonly string[];
  readonly failures: readonly RemoteMcpFailure[];
  close(): Promise<void>;
}

function toResult(result: CallToolResult): PoHeadlessToolResult {
  const content: PoHeadlessContent[] = [];
  const blocks: unknown[] = [];
  for (const block of result.content ?? []) {
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
    else if (block.type === 'image') content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    else blocks.push(block);
  }
  return {
    content,
    ...(result.structuredContent && typeof result.structuredContent === 'object'
      ? { structuredContent: result.structuredContent as Record<string, unknown> }
      : {}),
    ...(blocks.length ? { details: { blocks } } : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}

const REMOTE_ERROR_SAFETY_CHARS = 300;
const SAFE_ERROR_TOKEN = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/u;

/** Safe error metadata (name/class and short code) for logs and causes; never messages or stacks. */
export function safeErrorLabel(error: unknown): string {
  if (error instanceof Error) {
    const rawName = error.name === 'Error' ? error.constructor.name : error.name;
    const name = SAFE_ERROR_TOKEN.test(rawName) ? rawName : 'Error';
    const rawCode = 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (typeof rawCode === 'string' && SAFE_ERROR_TOKEN.test(rawCode)) return `${name} (${rawCode})`;
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) return `${name} (${rawCode})`;
    return name;
  }
  if (typeof error === 'string') return 'StringError';
  if (error && typeof error === 'object') {
    const rawCode = 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (typeof rawCode === 'string' && SAFE_ERROR_TOKEN.test(rawCode)) return `ObjectError (${rawCode})`;
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) return `ObjectError (${rawCode})`;
    return 'ObjectError';
  }
  return 'UnknownError';
}

export function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, REMOTE_ERROR_SAFETY_CHARS);
}

/** A 401 or 403 means the stored header no longer works; retrying with the same one cannot help. */
export async function isUnauthorized(error: unknown): Promise<boolean> {
  const { UnauthorizedError, SdkHttpError } = await import('@modelcontextprotocol/client');
  return (
    error instanceof UnauthorizedError ||
    (error instanceof SdkHttpError && (error.status === 401 || error.status === 403))
  );
}

async function listTools(
  engine: McpEngine,
  client: Client,
  server: string,
  signal: AbortSignal,
): Promise<CatalogTool[]> {
  const tools: CatalogTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: REMOTE_MCP_TIMEOUT_MS });
    for (const tool of page.tools) {
      if (tools.length >= REMOTE_MCP_MAX_TOOLS) return tools;
      tools.push(engine.toCatalogTool(server, tool));
    }
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/**
 * The server's headers with every `${vault:NAME}` replaced from the vault's `mcp.secret` entries.
 *
 * Host-configured servers are the edge's only configuration layer, so they read the user scope with the Node
 * session's key scheme and origin binding. A malformed reference, a miss, a missing vault or any vault failure
 * (`unavailable` included) throws the one generic error, as the Node proxy does, so that server alone fails.
 */
export async function resolveRemoteMcpHeaders(
  server: PoMcpRemoteServer,
  vault: () => McpVault | undefined,
  signal?: AbortSignal,
  fingerprints?: Map<string, string>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...server.headers };
  const resolveSecret = createSecretResolver({
    vault,
    scopeOf: () => USER_MCP_SCOPE,
    onResolved: (_server, key, fingerprint) => {
      if (fingerprints?.has(key) && fingerprints.get(key) !== fingerprint) throw new Error(REMOTE_MCP_SECRET_ERROR);
      fingerprints?.set(key, fingerprint);
    },
  });
  const origin = new URL(server.url).origin;
  for (const [key, value] of Object.entries(headers)) {
    if (!value.includes(VAULT_REF_MARKER)) continue;
    if (value.replace(VAULT_REF, '').includes(VAULT_REF_MARKER)) throw new Error(REMOTE_MCP_SECRET_ERROR);
    const secrets = new Map<string, string>();
    for (const [, name] of value.matchAll(VAULT_REF)) {
      if (secrets.has(name!)) continue;
      let secret: string | undefined;
      try {
        secret = await resolveSecret({
          serverName: server.name,
          field: 'header',
          key,
          name: name!,
          transport: 'http',
          origin,
        });
      } catch (error) {
        signal?.throwIfAborted();
        // Never attach raw vault errors or credentials; keep only the fixed VaultError code or safe error metadata.
        const cause =
          error instanceof VaultError
            ? new VaultError({ code: error.code })
            : new Error(`Vault secret lookup failed (${safeErrorLabel(error)}).`);
        throw new Error(REMOTE_MCP_SECRET_ERROR, { cause });
      }
      signal?.throwIfAborted();
      if (secret === undefined) throw new Error(REMOTE_MCP_SECRET_ERROR);
      secrets.set(name!, secret);
    }
    headers[key] = value.replace(VAULT_REF, (_match, name: string) => secrets.get(name)!);
  }
  return headers;
}

/**
 * Connects every server the host hands over, once. A server that the policy refuses or that fails to
 * answer is reported in `failures` and contributes no tools; the others still connect.
 */
export async function connectRemoteMcpServers(
  service: PoMcpRemoteServersService,
  signal: AbortSignal,
  approval?: McpApprovalState,
  vault: () => McpVault | undefined = () => undefined,
  beforeDispatch?: () => Promise<void>,
): Promise<RemoteMcpConnection> {
  return connectRemoteWith(undefined, service, signal, approval, vault, beforeDispatch);
}

export async function connectRemoteWith(
  runner: PoInvocation['Service'] | undefined,
  service: PoMcpRemoteServersService,
  signal: AbortSignal,
  approval?: McpApprovalState,
  vault: () => McpVault | undefined = () => undefined,
  beforeDispatch?: () => Promise<void>,
  beforeLoad?: () => Promise<void>,
  sessionId?: string,
  engine = createMcpEngine(),
): Promise<RemoteMcpConnection> {
  const policy = { protocols: REMOTE_MCP_PROTOCOLS, blockedHosts: service.blockedHosts };
  const fetcher = guardedFetch({
    ...policy,
    maxBytes: REMOTE_MCP_MAX_BYTES,
    timeoutMs: REMOTE_MCP_TIMEOUT_MS,
    ...(service.fetch ? { fetch: service.fetch } : {}),
  });
  const invocation = resolveMcpRunner(runner);
  const calls = createMcpPermit(16, invocation);
  const failures: RemoteMcpFailure[] = [];
  const connected: string[] = [];
  const clients: Client[] = [];
  let disposed = false;
  let revision = 0;
  const listeners = new Set<() => void>();
  // A server whose connection closed or whose credentials stopped working leaves the session's tools.
  const lost = new Set<string>();
  const lose = (name: string, reason: string) => {
    if (disposed || lost.has(name)) return;
    lost.add(name);
    approval?.invalidate();
    revision++;
    failures.push({ name, message: reason });
    for (const listener of listeners) listener();
  };
  type Target = { url: PoMcpRemoteServer } | { stdio: ApprovedStdioServer };
  const discover = async (target: Target, discoverySignal: AbortSignal) => {
    discoverySignal.throwIfAborted();
    const server = 'url' in target ? target.url : target.stdio;
    const refusal = 'url' in target && outboundHostRefusal(target.url.url, policy);
    if (refusal) {
      failures.push({ name: server.name, message: refusal });
      return [];
    }
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const client = new Client(CLIENT_INFO, { capabilities: MCP_APP_CLIENT_CAPABILITIES });
    try {
      if ('stdio' in target) {
        await beforeDispatch?.();
        discoverySignal.throwIfAborted();
        const { approvedStdioTransport } = await import('./stdio');
        const transport = approvedStdioTransport(target.stdio, sessionId, signal, REMOTE_MCP_MAX_BYTES, beforeDispatch);
        await client.connect(transport, { signal: discoverySignal, timeout: REMOTE_MCP_TIMEOUT_MS });
      } else {
        const server = target.url;
        const fingerprints = new Map<string, string>();
        await beforeLoad?.();
        discoverySignal.throwIfAborted();
        const headers = await resolveRemoteMcpHeaders(server, vault, discoverySignal, fingerprints);
        await beforeDispatch?.();
        discoverySignal.throwIfAborted();
        const transport = new StreamableHTTPClientTransport(new URL(server.url), {
          fetch: async (input, init) => {
            try {
              if (disposed || lost.has(server.name)) throw new Error(REMOTE_MCP_SECRET_ERROR);
              for (const [key, fingerprint] of fingerprints) {
                const record = await vault()?.secrets.get(key);
                if (!record || secretFingerprint(record) !== fingerprint) throw new Error(REMOTE_MCP_SECRET_ERROR);
              }
              await beforeDispatch?.();
              signal.throwIfAborted();
            } catch {
              lose(server.name, REMOTE_MCP_SECRET_ERROR);
              throw new Error(REMOTE_MCP_SECRET_ERROR);
            }
            return fetcher(input, init);
          },
          requestInit: { headers },
        });
        await client.connect(transport, { signal: discoverySignal, timeout: REMOTE_MCP_TIMEOUT_MS });
      }
      const tools = await listTools(engine, client, server.name, discoverySignal);
      discoverySignal.throwIfAborted();
      await beforeLoad?.();
      discoverySignal.throwIfAborted();
      clients.push(client);
      if (!connected.includes(server.name)) connected.push(server.name);
      // Set once the server is usable, so a failed listing is reported once, above, not again as a close.
      client.onclose = () => lose(server.name, 'The connection closed.');
      return tools.map((tool) => ({ tool, client }));
    } catch (error) {
      let reason = 'stdio' in target ? 'MCP stdio operation unavailable.' : message(error);
      try {
        await client.close();
      } catch {
        reason += ' MCP client cleanup failed.';
      }
      failures.push({ name: server.name, message: reason });
      return [];
    }
  };
  // An SDK or host Promise can outlive its abort signal. Join it on interruption
  // before releasing the client set, even if it answered after cancellation.
  const joined = <A>(start: (active: AbortSignal) => Promise<A>) =>
    Effect.suspend(() => {
      let pending: Promise<A> | undefined;
      return Effect.tryPromise({
        try: (active) => (pending = start(AbortSignal.any([signal, active]))),
        catch: (cause) => new RemoteMcpOperationError({ cause }),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            if (pending) await Promise.allSettled([pending]);
          }),
        ),
      );
    });
  const program = Effect.gen(function* () {
    const servers = yield* joined(async (active) => {
      await beforeLoad?.();
      active.throwIfAborted();
      const urls = await service.load(active);
      const targets: Target[] = urls.map((url) => ({ url }));
      if (sessionId && service.loadApprovedStdio) {
        active.throwIfAborted();
        const names = new Set(urls.map((server) => server.name));
        for (const stdio of await service.loadApprovedStdio(sessionId, active)) {
          if (names.has(stdio.name)) throw new Error('Duplicate MCP server name.');
          names.add(stdio.name);
          targets.push({ stdio });
        }
      }
      return targets;
    });
    // Each worker shares one cancellation signal and joins its last SDK call on interruption.
    const results: Awaited<ReturnType<typeof discover>>[] = [];
    let next = 0;
    yield* Effect.forEach(
      servers.slice(0, 8),
      () =>
        joined(async (active) => {
          while (next < servers.length) {
            active.throwIfAborted();
            const index = next++;
            results[index] = await discover(servers[index]!, active);
          }
        }),
      { concurrency: 8, discard: true },
    );
    return results;
  });
  const closeClients = async () => {
    disposed = true;
    // Teardown also runs after invocation admission has closed.
    while (clients.length) await Promise.allSettled(clients.splice(-8).map((client) => client.close()));
  };
  try {
    const exit = await invocation.runExit(program, { signal });
    signal.throwIfAborted();
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      if (error instanceof RemoteMcpOperationError) {
        throw error.cause instanceof Error ? error.cause : new Error(message(error.cause), { cause: error.cause });
      }
      throw error;
    }
    await beforeLoad?.();
    signal.throwIfAborted();
    const entries = exit.value.flat();
    const projected: McpDirectTool[] = entries.map(({ tool, client }) => {
      const parameters = modelInputSchema(tool) as TSchema;
      return {
        name: tool.piName,
        label: `${tool.serverName}: ${tool.toolName}`,
        description: tool.description ?? `${tool.toolName} on the ${tool.serverName} MCP server.`,
        ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
        ...(approval !== undefined && isDestructiveMcpTool(tool.annotations)
          ? { approval: mcpToolApproval(tool, approval) }
          : {}),
        ...(tool._meta === undefined ? {} : { _meta: mcpToolExecutionMetadata(tool) }),
        ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
        parameters,
        async execute(_toolCallId, input, callSignal) {
          if (disposed) throw new Error(`MCP tool ${tool.piName} is no longer available.`);
          const request = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
          return calls(request, async () => {
            if (disposed || lost.has(tool.serverName)) throw new Error('MCP tool no longer available.');
            const args = approval ? approval.unwrap(input ?? {}) : (input ?? {});
            if (!Value.Check(parameters, args)) throw new Error(`Invalid arguments for MCP tool ${tool.piName}.`);
            await beforeDispatch?.();
            request.throwIfAborted();
            if (disposed || lost.has(tool.serverName)) throw new Error('MCP tool no longer available.');
            let result: unknown;
            try {
              result = await client.callTool(
                { name: tool.toolName, arguments: args as Record<string, unknown> },
                { signal: request, timeout: REMOTE_MCP_TIMEOUT_MS },
              );
            } catch (error) {
              if (await isUnauthorized(error)) lose(tool.serverName, 'The server no longer accepts its credentials.');
              throw error;
            }
            request.throwIfAborted();
            await beforeDispatch?.();
            request.throwIfAborted();
            if (disposed || lost.has(tool.serverName)) throw new Error('MCP tool no longer available.');
            return normalizeMcpAppMetadata(tool._meta).resourceUri
              ? toHeadlessToolResult(tool, result as CallToolResult)
              : toResult(result as CallToolResult);
          });
        },
      } satisfies McpDirectTool;
    });
    const live = () => (disposed ? [] : entries.filter(({ tool }) => !lost.has(tool.serverName)));
    const snapshot = () => live().map(({ tool }) => tool);
    const project = () => {
      const names = new Set(live().map(({ tool }) => tool.piName));
      return projected.filter((tool) => names.has(tool.name));
    };
    const sessionTools = Object.freeze<McpSessionToolsService>({
      generation: `remote:${crypto.randomUUID()}`,
      approval,
      runtimeRevision: () => revision,
      readAppResource: async (server, name, uri, callSignal) => {
        const request = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
        return calls(request, async () => {
          const entry = live().find(({ tool }) => tool.serverName === server && tool.toolName === name);
          if (!entry || !uri || normalizeMcpAppMetadata(entry.tool._meta).resourceUri !== uri)
            throw new Error('This App resource is not available in the current session.');
          await beforeDispatch?.();
          request.throwIfAborted();
          if (!live().includes(entry)) throw new Error('App connection retired.');
          let resource: Awaited<ReturnType<typeof entry.client.readResource>>;
          try {
            resource = await entry.client.readResource({ uri }, { signal: request, timeout: REMOTE_MCP_TIMEOUT_MS });
          } catch (error) {
            if (await isUnauthorized(error)) lose(server, 'The server no longer accepts its credentials.');
            throw error;
          }
          request.throwIfAborted();
          await beforeDispatch?.();
          request.throwIfAborted();
          if (!live().includes(entry)) throw new Error('App connection retired.');
          checkedAppContent(resource, uri);
          return resource;
        });
      },
      snapshot,
      project,
      refresh: () => {
        for (const listener of listeners) listener();
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        approval?.invalidate();
        for (const listener of listeners) listener();
        listeners.clear();
      },
      resolveSelectors: (selectors: readonly string[]) => engine.resolveRemoteSelectors(snapshot(), selectors),
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      invoke: async (name: string, parameters: Record<string, unknown>, callSignal?: AbortSignal) => {
        // Before any server is lost the entire projection is live. Avoid rebuilding it for each call.
        const tool = disposed
          ? undefined
          : (lost.size ? project() : projected).find((candidate) => candidate.name === name);
        if (!tool) throw new Error(`MCP tool ${name} is not available in this session.`);
        return tool.execute('mcp', parameters, callSignal);
      },
    });
    let closing: Promise<void> | undefined;
    const close = () => {
      if (!closing) {
        signal.removeEventListener('abort', close);
        closing = Promise.resolve().then(closeClients);
        sessionTools.dispose();
      }
      return closing;
    };
    signal.addEventListener('abort', close, { once: true });
    return {
      sessionTools,
      get connectedServers() {
        return disposed ? [] : connected.filter((name) => !lost.has(name));
      },
      failures,
      close,
    };
  } catch (error) {
    await closeClients();
    throw error;
  }
}
