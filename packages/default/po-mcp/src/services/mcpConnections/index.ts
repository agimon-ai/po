import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { PoMcpAuthorizationRequest, PoMcpConnection, PoMcpCredential } from '@agimon-ai/po-session/mcpOutbound';
import { guardedFetch, outboundHostRefusal, OutboundRefusedError } from '@agimon-ai/po-web-security/outboundHost';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { MCP_APP_CLIENT_CAPABILITIES } from '../../constants/mcp';
import { PrivateMcpLimitError } from '../../dataTypes/mcpConnectionsErrors';
import { normalizeMcpAppMetadata } from '../mcpCatalog';
import { isSecretValue } from '../mcpSecrets';
import { toHeadlessToolResult } from '../mcpTools';
import { isUnauthorized, REMOTE_MCP_MAX_BYTES, REMOTE_MCP_TIMEOUT_MS, safeErrorLabel } from '../remoteMcp';
import { createMcpPermit } from './permit';
import type { McpConnectionsOptions, McpConnectionsService, PrivateMcpInvocation } from './type';

const MAX_TOOLS = 512;
const MAX_RESULT_BYTES = 1024 * 1024;
const AUTHORIZATION_REFUSED = 'Private MCP authorization failed.';
const VAULT_UNAVAILABLE = 'MCP credential vault is unavailable.';
const HTTPS_PROTOCOL = 'https:';
const MAX_INVOCATION_FIELD_LENGTH = 512;
const LIST_TOOLS_METHOD = 'tools/list';

const RESERVED = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'connection',
  'transfer-encoding',
  'cookie',
  'mcp-session-id',
  'mcp-protocol-version',
]);

function ownerKey(owner: string, id: string): string {
  if (typeof owner !== 'string' || !/^[a-z0-9@][a-z0-9@/._-]{0,127}$/u.test(owner))
    throw new Error('Invalid MCP owner.');
  if (typeof id !== 'string' || !id.length || id.length > 128) throw new Error('Invalid credential id.');
  return `${encodeURIComponent(owner)}/${encodeURIComponent(id)}`;
}

function credentialHeaders(value: PoMcpCredential): Record<string, string> {
  if (value?.kind === 'bearer' && isSecretValue(value.token)) return { Authorization: `Bearer ${value.token}` };
  if (
    value?.kind === 'header' &&
    /^[A-Za-z0-9-]{1,64}$/u.test(value.name) &&
    !RESERVED.has(value.name.toLowerCase()) &&
    isSecretValue(value.value)
  )
    return { [value.name]: value.value };
  throw new Error('Invalid MCP credential.');
}

/** Private SDK clients never register tools or write session configuration. */
export function createMcpConnectionsService(options: McpConnectionsOptions): McpConnectionsService {
  const connections = new Set<PoMcpConnection>();
  const establishing = new Set<PoMcpConnection>();
  const records = new Map<string, PrivateMcpInvocation>();
  const appResults = new WeakMap<PoHeadlessToolResult, CallToolResult>();
  const listeners = new Set<() => void>();
  const calls = createMcpPermit(16, options.invocation);
  const discovery = createMcpPermit(8, options.invocation);
  let disposal: Promise<void> | undefined;
  let pending = new AbortController();
  const logger = options.logger ?? console;
  // Event handlers cannot await teardown. Report the trigger and safe error metadata, never raw messages or credentials.
  const retire = async (connection: PoMcpConnection, reason: 'selection change' | 'abort') => {
    try {
      await connection.dispose();
    } catch (error) {
      logger.warn(`Private MCP connection cleanup failed after ${reason} (${safeErrorLabel(error)}).`);
    }
  };
  const unsubscribe = options.selection?.subscribe(() => {
    const previous = pending;
    pending = new AbortController();
    previous.abort();
    for (const connection of [...connections, ...establishing]) void retire(connection, 'selection change');
  });
  let retired = false;
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    supportsAuthorization: true,
    appResult: (result) => {
      const raw = appResults.get(result);
      return raw === undefined ? undefined : structuredClone(raw);
    },
    invocation: (id) => records.get(id),
    isLive: (connection) => connections.has(connection),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async forgetCredential(owner, id) {
      const key = ownerKey(owner, id);
      const vault = options.vault();
      if (!vault) throw new Error(VAULT_UNAVAILABLE);
      await options.selection?.capture()();
      await vault.privateConnections.delete(key);
    },
    dispose() {
      if (disposal) return disposal;
      retired = true;
      unsubscribe?.();
      const closing = [...connections, ...establishing].map((connection) => connection.dispose());
      pending.abort();
      listeners.clear();
      disposal = Promise.allSettled(closing).then((results) => {
        const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
        if (errors.length) throw new AggregateError(errors, 'Could not close private MCP connections.');
      });
      return disposal;
    },
    async connect(input, signal) {
      // Snapshot caller-owned identity, policy and credential data before the first await.
      input = {
        ...input,
        ...(input.auth ? { auth: structuredClone(input.auth) } : {}),
        ...(input.appTools ? { appTools: [...input.appTools] } : {}),
      };
      ownerKey(input.owner, 'validate');
      const authorize = input.authorize;
      if (authorize !== undefined && typeof authorize !== 'function')
        throw new Error('Invalid MCP authorization guard.');
      if (retired) throw new Error('MCP connections service is retired.');
      const policy = options.policy();
      if (!policy) throw new Error('Private MCP connections are not enabled on this host.');
      const url = new URL(input.url);
      if (url.protocol !== HTTPS_PROTOCOL || url.username || url.password)
        throw new Error('MCP requires HTTPS without user info.');
      const refusal = outboundHostRefusal(url.href, { protocols: [HTTPS_PROTOCOL], blockedHosts: policy.blockedHosts });
      if (refusal) throw new Error(refusal);
      if (!input.lifetime || typeof input.lifetime.throwIfAborted !== 'function')
        throw new Error('MCP connection lifetime is required.');
      if (
        input.appTools &&
        (!Array.isArray(input.appTools) ||
          input.appTools.length > MAX_TOOLS ||
          input.appTools.some((name) => typeof name !== 'string' || !name.length))
      )
        throw new Error('Invalid App tool allowlist.');
      const appTools = [...(input.appTools ?? [])];
      let credential: PoMcpCredential | undefined;
      const epoch = pending.signal;
      const guardSelection = options.selection?.capture();
      if (guardSelection) await guardSelection();
      epoch.throwIfAborted();
      let checkCredential: (() => Promise<void>) | undefined;
      const watchCredential = (
        vault: NonNullable<ReturnType<McpConnectionsOptions['vault']>>,
        key: string,
        revision: number,
        value: unknown,
      ) => {
        checkCredential = async () => {
          const latest = await vault.privateConnections.get(key);
          if (!latest || latest.revision !== revision || JSON.stringify(latest.value) !== JSON.stringify(value)) {
            abort();
            throw new Error('Saved MCP credential changed.');
          }
        };
      };
      const auth = input.auth;
      if (auth && 'credentialId' in auth) {
        const key = ownerKey(input.owner, auth.credentialId);
        const vault = options.vault();
        if (!vault) throw new Error(VAULT_UNAVAILABLE);
        const record = await vault.privateConnections.get(key);
        const stored = record?.value;
        if (record) watchCredential(vault, key, record.revision, record.value);
        if (
          !stored ||
          typeof stored !== 'object' ||
          Array.isArray(stored) ||
          stored.version !== 1 ||
          stored.origin !== url.origin ||
          !stored.credential
        )
          throw new Error('Saved MCP credential is unavailable for this origin.');
        credential = stored.credential as unknown as PoMcpCredential;
      } else if (auth) {
        credential = structuredClone(auth.credential);
        if (auth.saveAs !== undefined) ownerKey(input.owner, auth.saveAs);
      }
      const headers = credential ? credentialHeaders(credential) : {};
      const controller = new AbortController();
      const lifetime = AbortSignal.any([controller.signal, epoch, input.lifetime]);
      const work = (callSignal?: AbortSignal) => AbortSignal.any([lifetime, ...(callSignal ? [callSignal] : [])]);
      const connectSignal = work(signal);
      connectSignal.throwIfAborted();
      const fetcher = guardedFetch({
        protocols: [HTTPS_PROTOCOL],
        blockedHosts: policy.blockedHosts,
        maxBytes: REMOTE_MCP_MAX_BYTES,
        timeoutMs: REMOTE_MCP_TIMEOUT_MS,
        ...(policy.fetch ? { fetch: policy.fetch } : {}),
      });
      const pinned: typeof fetch = async (request, init) => {
        const target = new URL(request instanceof Request ? request.url : String(request));
        if (target.origin !== url.origin) throw new Error('MCP request origin changed.');
        if (checkCredential) await checkCredential();
        if (guardSelection) await guardSelection();
        lifetime.throwIfAborted();
        return fetcher(request, { ...init, signal: work(init?.signal ?? undefined) });
      };
      const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
      connectSignal.throwIfAborted();
      const client = new Client(
        { name: 'po-private', version: '1.0.0' },
        { capabilities: MCP_APP_CLIENT_CAPABILITIES },
      );
      let tools: Tool[] = [];
      let closed = false;
      let closing: Promise<void> | undefined;
      const assertLive = () => {
        lifetime.throwIfAborted();
        if (closed) throw new Error('MCP connection is retired.');
      };
      // A refusal retires the connection and its App records. Cancellation is not a refusal.
      const guard = async (
        phase: PoMcpAuthorizationRequest['phase'],
        descriptor: Omit<PoMcpAuthorizationRequest, 'phase'>,
        callSignal?: AbortSignal,
      ) => {
        if (!authorize) return;
        const guardSignal = work(callSignal);
        try {
          await authorize(guardSignal, {
            phase,
            ...descriptor,
            ...(descriptor.arguments ? { arguments: structuredClone(descriptor.arguments) } : {}),
          });
        } catch {
          guardSignal.throwIfAborted();
          // Guard and transport errors may contain credentials. Preserve only the failed phase and method.
          const cause = new Error(`Authorization refused ${phase} ${descriptor.method}.`);
          try {
            await connection.dispose();
          } catch {
            throw new Error(AUTHORIZATION_REFUSED, { cause: new Error('Connection cleanup failed.', { cause }) });
          }
          throw new Error(AUTHORIZATION_REFUSED, { cause });
        }
      };
      const request = async <T>(
        run: () => Promise<T>,
        descriptor: Omit<PoMcpAuthorizationRequest, 'phase'>,
        callSignal?: AbortSignal,
      ): Promise<T> => {
        const signal = work(callSignal);
        const permit =
          descriptor.method === 'initialize' || descriptor.method === LIST_TOOLS_METHOD ? discovery : calls;
        return permit(signal, async () => {
          assertLive();
          await guard('before', descriptor, callSignal);
          assertLive();
          signal.throwIfAborted();
          let result: T;
          try {
            result = await run();
            assertLive();
          } catch (error) {
            work(callSignal).throwIfAborted();
            if (await isUnauthorized(error)) throw new Error('MCP credentials rejected.');
            if (error instanceof PrivateMcpLimitError || error instanceof OutboundRefusedError) throw error;
            // Upstream diagnostics may echo credentials. Never return arbitrary remote error text.
            throw new Error('Private MCP request failed.');
          }
          signal.throwIfAborted();
          await guard('after', descriptor, callSignal);
          assertLive();
          signal.throwIfAborted();
          return result;
        });
      };
      const connection: PoMcpConnection = {
        id: crypto.randomUUID(),
        async listTools(callSignal) {
          const next: Tool[] = [];
          const seen = new Set<string>();
          let cursor: string | undefined;
          let pages = 0;
          do {
            if (++pages > MAX_TOOLS) throw new PrivateMcpLimitError({ message: 'Too many MCP tool pages.' });
            await request(
              async () => {
                // The SDK's listTools without a cursor aggregates and caches pages, hiding repeated cursors.
                const page = await client.request(
                  { method: LIST_TOOLS_METHOD, ...(cursor === undefined ? {} : { params: { cursor } }) },
                  { signal: work(callSignal), timeout: REMOTE_MCP_TIMEOUT_MS },
                );
                next.push(...page.tools);
                if (next.length > MAX_TOOLS) throw new PrivateMcpLimitError({ message: 'Too many MCP tools.' });
                cursor = page.nextCursor;
                if (cursor !== undefined) {
                  if (seen.has(cursor)) throw new PrivateMcpLimitError({ message: 'Repeated MCP tool cursor.' });
                  seen.add(cursor);
                }
              },
              { method: LIST_TOOLS_METHOD },
              callSignal,
            );
          } while (cursor !== undefined);
          assertLive();
          callSignal?.throwIfAborted();
          tools = structuredClone(next);
          for (const [id, retained] of records) {
            if (
              retained.connection === connection &&
              JSON.stringify(tools.find((tool) => tool.name === retained.source.name)) !==
                JSON.stringify(retained.source)
            )
              records.delete(id);
          }
          changed();
          assertLive();
          return structuredClone(tools);
        },
        async callTool(name, args, callOptions) {
          callOptions = callOptions
            ? { ...callOptions, ...(callOptions.invocation ? { invocation: { ...callOptions.invocation } } : {}) }
            : undefined;
          assertLive();
          const invocation = callOptions?.invocation;
          if (
            invocation !== undefined &&
            (!invocation ||
              typeof invocation.toolCallId !== 'string' ||
              !invocation.toolCallId ||
              invocation.toolCallId.length > MAX_INVOCATION_FIELD_LENGTH ||
              typeof invocation.toolName !== 'string' ||
              !invocation.toolName ||
              invocation.toolName.length > MAX_INVOCATION_FIELD_LENGTH)
          )
            throw new Error('Invalid App invocation.');
          const source = tools.find((tool) => tool.name === name);
          if (!source) throw new Error('Unknown private MCP tool.');
          const parameters = structuredClone(args);
          if (!Value.Check(source.inputSchema as TSchema, parameters)) throw new Error('Invalid MCP tool arguments.');
          const result = (await request(
            () =>
              client.callTool(
                { name, arguments: parameters },
                { signal: work(callOptions?.signal), timeout: REMOTE_MCP_TIMEOUT_MS, toolDefinition: source },
              ),
            { method: 'tools/call', name, arguments: parameters },
            callOptions?.signal,
          )) as CallToolResult;
          assertLive();
          callOptions?.signal?.throwIfAborted();
          const json = JSON.stringify(result);
          if (new TextEncoder().encode(json).byteLength > MAX_RESULT_BYTES)
            throw new Error('MCP tool result exceeds its size limit.');
          const detached = JSON.parse(json) as CallToolResult;
          const app = normalizeMcpAppMetadata(source._meta);
          let details: Record<string, unknown> | undefined;
          if (invocation && app.resourceUri && app.protocol) {
            const id = crypto.randomUUID();
            const owned = [...records.values()].filter((record) => record.connection === connection);
            if (owned.length >= 256) records.delete(owned[0]!.id);
            records.set(id, {
              id,
              connection,
              owner: input.owner,
              ...invocation,
              source: structuredClone(source),
              args: parameters,
              appTools,
            });
            details = {
              server: input.owner,
              tool: invocation.toolName,
              app: { version: 1, resourceUri: app.resourceUri, protocol: app.protocol, result: detached },
              privateMcp: { invocationId: id },
            };
            changed();
          }
          const converted = toHeadlessToolResult(
            {
              ...source,
              piName: name,
              serverName: input.owner,
              toolName: name,
              inputSchema: source.inputSchema as Record<string, unknown>,
            },
            detached,
          );
          // No invocation means no retained App authorization, even when the upstream declares one.
          const output = {
            ...converted,
            details: details ? { ...converted.details, ...details } : { ...converted.details, app: undefined },
          };
          appResults.set(output, structuredClone(detached));
          return output;
        },
        async readAppResource(name, callSignal) {
          const source = tools.find((tool) => tool.name === name);
          const uri = normalizeMcpAppMetadata(source?._meta).resourceUri;
          if (!uri) throw new Error('Tool declares no App resource.');
          return request(
            () => client.readResource({ uri }, { signal: work(callSignal), timeout: REMOTE_MCP_TIMEOUT_MS }),
            { method: 'resources/read', name },
            callSignal,
          );
        },
        dispose() {
          if (closing) return closing;
          closing = Promise.resolve().then(() => client.close());
          closed = true;
          establishing.delete(connection);
          connections.delete(connection);
          for (const [id, record] of records) if (record.connection === connection) records.delete(id);
          controller.abort();
          input.lifetime.removeEventListener('abort', abort);
          changed();
          return closing;
        },
      };
      // Retiring and revoking are synchronous. Closing a dead transport is best effort on abort.
      const abort = () => {
        void retire(connection, 'abort');
      };
      establishing.add(connection);
      input.lifetime.addEventListener('abort', abort, { once: true });
      try {
        await request(
          () =>
            client.connect(new StreamableHTTPClientTransport(url, { fetch: pinned, requestInit: { headers } }), {
              signal: connectSignal,
              timeout: REMOTE_MCP_TIMEOUT_MS,
            }),
          { method: 'initialize' },
          connectSignal,
        );
        await connection.listTools(connectSignal);
        connectSignal.throwIfAborted();
        if (auth && 'credential' in auth && auth.saveAs !== undefined) {
          const vault = options.vault();
          if (!vault) throw new Error(VAULT_UNAVAILABLE);
          if (guardSelection) await guardSelection();
          connectSignal.throwIfAborted();
          const key = ownerKey(input.owner, auth.saveAs);
          const saved = await vault.privateConnections.put(key, {
            version: 1,
            origin: url.origin,
            credential: JSON.parse(JSON.stringify(credential)),
          });
          watchCredential(vault, key, saved.revision, saved.value);
        }
        connectSignal.throwIfAborted();
        assertLive();
        establishing.delete(connection);
        connections.add(connection);
        client.onclose = abort;
        return connection;
      } catch (error) {
        // A guard or abort may already own the close. Do not replace its sanitized failure.
        if (!closed) await connection.dispose();
        throw error;
      }
    },
  };
}
