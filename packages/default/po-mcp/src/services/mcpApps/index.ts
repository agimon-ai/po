import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';

import {
  mcpAppActivateMethod,
  mcpAppCallToolMethod,
  mcpAppCloseMethod,
  mcpAppFollowUpMethod,
  mcpAppOpenMethod,
  type McpAppOpenResult,
  mcpAppSetStateMethod,
} from '../../schemas/mcpApps';
import { isAppVisibleMcpTool, normalizeMcpAppMetadata } from '../mcpCatalog';
import type { McpConnectionsService, PrivateMcpInvocation } from '../mcpConnections/type';
import { translateMcp, type McpLocaleScope } from '../mcpLocale';
import type { McpCodemodeAppRetainer } from '../mcpNamespace/type';
import type { McpSessionToolsService } from '../mcpSessionTools';
import { parseMcpAppSnapshot } from '../mcpTools';

const STATE_ENTRY = 'mcp.app.state';
/** An App result from a code-mode `mcp` call, which has no tool call of its own in the transcript. */
const CODEMODE_ENTRY = 'mcp.app.codemode';
/** Code-mode invocation ids are `<exec tool call id>:mcp:<n>`; a model-issued tool call id never has this shape. */
const CODEMODE_INVOCATION = /:mcp:\d+$/u;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_LEASES = 64;

export function checkedAppContent(
  resource: { contents: readonly { uri: string; mimeType?: string; _meta?: unknown }[] },
  uri: string,
) {
  const content = resource.contents.length === 1 ? resource.contents[0] : undefined;
  if (!content || content.uri !== uri || 'blob' in content || !('text' in content) || typeof content.text !== 'string')
    throw new Error('App resource must contain HTML text.');
  if (content.mimeType !== 'text/html;profile=mcp-app' && content.mimeType !== 'text/html+skybridge')
    throw new Error('Unsupported App resource MIME type.');
  if (new TextEncoder().encode(content.text).byteLength > MAX_HTML_BYTES)
    throw new Error('App HTML exceeds its size limit.');
  return { text: content.text, _meta: content._meta };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedJson<T>(value: T, limit: number, label: string): T {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || new TextEncoder().encode(encoded).byteLength > limit)
    throw new Error(`${label} exceeds its size limit.`);
  return JSON.parse(encoded) as T;
}

interface Lease {
  id: string;
  connectionId: string;
  host: PoHeadlessHostService;
  toolCallId: string;
  server: string;
  tool: string;
  resourceUri: string;
  revision: number;
  runtimeRevision: number;
  controller: AbortController;
  signal: AbortSignal;
  readOnly: boolean;
  busy: boolean;
  actions: number;
  privateInvocation?: PrivateMcpInvocation;
}

/** Browser inputs identify a persisted invocation, never an upstream server or resource. */
export function createMcpAppsService(
  tools: McpSessionToolsService,
  getHost: () => PoHeadlessHostService | undefined,
  lifetime?: AbortSignal,
  connections?: McpConnectionsService,
  /** Direct tools withdrawn because the code-mode `mcp` namespace covers them; they still count as admitted. */
  covered: () => ReadonlySet<string> = () => new Set(),
  context?: McpLocaleScope,
) {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMcp(context, key, fallback, vars);
  const leases = new Map<string, Lease>();
  let disposed = false;
  let opening = 0;

  const revoke = (lease: Lease) => {
    leases.delete(lease.id);
    lease.controller.abort();
  };
  const check = (lease: Lease) => {
    lease.signal.throwIfAborted();
    if (disposed || getHost() !== lease.host) throw new Error('App session is no longer available.');
    lease.host.assertActive();
    const surface = lease.host.toolSurface;
    const current = surface?.readSurface();
    if (!surface || current?.revision !== lease.revision || tools.runtimeRevision() !== lease.runtimeRevision)
      throw new Error('App permissions changed. Reopen the App.');
    if (lease.privateInvocation) {
      const retained = connections?.invocation(lease.privateInvocation.id);
      if (
        retained !== lease.privateInvocation ||
        !connections?.isLive(retained.connection) ||
        retained.owner !== lease.server ||
        retained.toolCallId !== lease.toolCallId
      )
        throw new Error('Private App connection is no longer available.');
      lease.host.assertActive(retained.owner);
      if (!current.tools.some((tool) => tool.name === retained.toolName))
        throw new Error('The wrapper App tool is not admitted in this session.');
      return surface;
    }
    const source = tools.snapshot().find((tool) => tool.serverName === lease.server && tool.toolName === lease.tool);
    if (!source || normalizeMcpAppMetadata(source._meta).resourceUri !== lease.resourceUri)
      throw new Error('App resource is no longer available.');
    if (
      !covered().has(source.piName) &&
      !current.tools.some((tool) => tool.name === source.piName || tool.name === 'mcp')
    )
      throw new Error('The original App tool is not admitted in this session.');
    return surface;
  };
  const owned = (id: string, caller: PoPluginCaller) => {
    caller.signal?.throwIfAborted();
    const lease = leases.get(id);
    if (!lease || !caller.connectionId || lease.connectionId !== caller.connectionId)
      throw new Error('App lease is not owned by this connection.');
    try {
      check(lease);
    } catch (error) {
      revoke(lease);
      throw error;
    }
    return lease;
  };
  const operation = async <T>(
    id: string,
    caller: PoPluginCaller,
    write: boolean,
    run: (lease: Lease) => Promise<T>,
  ) => {
    const lease = owned(id, caller);
    if (write && lease.readOnly) throw new Error('Enable App interactions before performing this action.');
    if (lease.busy) throw new Error('An App action is already in progress.');
    if (++lease.actions > 256) throw new Error('App action limit reached. Reopen the App.');
    lease.busy = true;
    try {
      return await run(lease);
    } finally {
      lease.busy = false;
    }
  };
  const confirm = async (lease: Lease, title: string, message: string) => {
    check(lease);
    const accepted = await lease.host.context.client.request(
      { kind: 'confirm', title, message },
      AbortSignal.any([lease.signal, AbortSignal.timeout(120_000)]),
    );
    check(lease);
    if (accepted !== true) throw new Error('App action was not approved.');
  };
  const invocation = async (host: PoHeadlessHostService, toolCallId: string) => {
    let call: Record<string, unknown> | undefined;
    let result: Record<string, unknown> | undefined;
    if (CODEMODE_INVOCATION.test(toolCallId)) {
      // Written only by this package when an exec script called an App tool, so it stands in for the tool call.
      for await (const entry of host.context.session.entriesNewestFirst({
        type: 'custom',
        customType: CODEMODE_ENTRY,
      })) {
        const data = record(entry.data);
        if (data?.version !== 1 || data.id !== toolCallId || typeof data.piName !== 'string') continue;
        call = { type: 'toolCall', id: toolCallId, name: data.piName, arguments: record(data.args) ?? {} };
        result = { details: { server: data.server, tool: data.tool, app: data.app } };
        break;
      }
    } else {
      for await (const entry of host.context.session.entriesNewestFirst({ type: 'message' })) {
        const message = record(entry.message);
        if (!call && message?.role === 'assistant' && Array.isArray(message.content)) {
          for (const block of message.content) {
            const candidate = record(block);
            if (candidate?.type === 'toolCall' && candidate.id === toolCallId) call = candidate;
          }
        }
        if (!result && message?.role === 'toolResult' && message.toolCallId === toolCallId) result = message;
        if (call && result) break;
      }
    }
    const details = record(result?.details);
    const app = parseMcpAppSnapshot(details?.app);
    if (
      !call ||
      !app?.resourceUri ||
      !app.protocol ||
      typeof details?.server !== 'string' ||
      typeof details.tool !== 'string'
    )
      throw new Error('This invocation has no retained App result.');
    const privateId = record(details.privateMcp)?.invocationId;
    let privateInvocation: PrivateMcpInvocation | undefined;
    if (details.privateMcp !== undefined) {
      privateInvocation = typeof privateId === 'string' ? connections?.invocation(privateId) : undefined;
      if (
        !privateInvocation ||
        !connections?.isLive(privateInvocation.connection) ||
        privateInvocation.toolCallId !== toolCallId ||
        privateInvocation.toolName !== call.name ||
        details.server !== privateInvocation.owner ||
        details.tool !== privateInvocation.toolName
      )
        throw new Error('Private App invocation identity does not match a live connection.');
      const declared = normalizeMcpAppMetadata(privateInvocation.source._meta);
      if (declared.resourceUri !== app.resourceUri || declared.protocol !== app.protocol)
        throw new Error('Private App resource identity does not match its invocation.');
    }
    return { call, details, app, privateInvocation };
  };

  const revokeChanged = () => {
    for (const lease of leases.values()) {
      try {
        check(lease);
      } catch {
        revoke(lease);
      }
    }
  };
  const stopTools = tools.onChange(revokeChanged);
  const stopConnections = connections?.onChange(revokeChanged);
  const dispose = () => {
    disposed = true;
    stopTools();
    stopConnections?.();
    for (const lease of leases.values()) revoke(lease);
  };
  lifetime?.addEventListener('abort', dispose, { once: true });

  return {
    dispose,
    /** Persists an App result from a code-mode call, so its card can open the App by the returned invocation id. */
    retainCodemodeApp: (async ({ id, piName, server, tool, args, app }) => {
      const host = getHost();
      if (disposed || !host || !CODEMODE_INVOCATION.test(id)) return false;
      await host.context.session.appendCustomEntry(CODEMODE_ENTRY, { version: 1, id, piName, server, tool, args, app });
      return true;
    }) satisfies McpCodemodeAppRetainer,
    methods: [
      defineServerMethod(mcpAppOpenMethod, async ({ toolCallId }, caller): Promise<McpAppOpenResult> => {
        if (!caller.connectionId || !caller.signal) throw new Error('An authenticated live connection is required.');
        caller.signal.throwIfAborted();
        if (disposed || lifetime?.aborted) throw new Error('App session is no longer available.');
        if (leases.size + opening >= MAX_LEASES)
          throw new Error('Too many open Apps. Close an App before opening another.');
        opening++;
        try {
          const host = getHost();
          if (!host?.toolSurface) throw new Error('App execution is unavailable in this session.');
          host.assertActive();
          const revision = host.toolSurface.readSurface().revision;
          const runtimeRevision = tools.runtimeRevision();
          const { call, details, app, privateInvocation } = await invocation(host, toolCallId);
          const source = privateInvocation
            ? {
                ...privateInvocation.source,
                piName: privateInvocation.toolName,
                serverName: privateInvocation.owner,
                toolName: privateInvocation.source.name,
                inputSchema: privateInvocation.source.inputSchema as Record<string, unknown>,
              }
            : tools.snapshot().find((tool) => tool.serverName === details.server && tool.toolName === details.tool);
          const declared = normalizeMcpAppMetadata(source?._meta);
          if (!source || declared.resourceUri !== app.resourceUri || declared.protocol !== app.protocol)
            throw new Error('The original App resource is no longer declared.');
          const args = privateInvocation?.args ?? record(call.arguments) ?? {};
          const generic =
            !privateInvocation &&
            call.name === 'mcp' &&
            args.server === source.serverName &&
            args.tool === source.toolName;
          if (!privateInvocation && call.name !== source.piName && !generic)
            throw new Error('App invocation identity does not match its tool.');
          const controller = new AbortController();
          const lease: Lease = {
            id: crypto.randomUUID(),
            connectionId: caller.connectionId,
            host,
            toolCallId,
            server: source.serverName,
            tool: source.toolName,
            resourceUri: app.resourceUri!,
            revision,
            runtimeRevision,
            controller,
            signal: AbortSignal.any([controller.signal, caller.signal, ...(lifetime ? [lifetime] : [])]),
            readOnly: true,
            busy: false,
            actions: 0,
            ...(privateInvocation ? { privateInvocation } : {}),
          };
          check(lease);
          const resource = privateInvocation
            ? await privateInvocation.connection.readAppResource(privateInvocation.source.name, lease.signal)
            : await tools.readAppResource(lease.server, lease.tool, lease.resourceUri, lease.signal);
          check(lease);
          const content = checkedAppContent(resource, lease.resourceUri);
          let state: unknown = null;
          for await (const entry of host.context.session.entriesNewestFirst({
            type: 'custom',
            customType: STATE_ENTRY,
          })) {
            const data = record(entry.data);
            if (
              data?.version === 1 &&
              data.toolCallId === toolCallId &&
              data.server === lease.server &&
              data.tool === lease.tool &&
              data.resourceUri === lease.resourceUri
            ) {
              state = data.state ?? null;
              break;
            }
          }
          check(lease);
          if (leases.size >= MAX_LEASES) throw new Error('Too many open Apps.');
          const opened: McpAppOpenResult = {
            leaseId: lease.id,
            html: content.text,
            resourceUri: lease.resourceUri,
            protocol: app.protocol!,
            resourceMeta: boundedJson(
              record(content._meta) ?? record(resource._meta) ?? {},
              MAX_STATE_BYTES,
              'Resource metadata',
            ),
            tool: {
              name: source.toolName,
              description: source.description ?? '',
              inputSchema: boundedJson(
                { ...source.inputSchema, type: 'object' as const },
                MAX_STATE_BYTES,
                'Tool schema',
              ),
              _meta: boundedJson(source._meta ?? {}, MAX_STATE_BYTES, 'Tool metadata'),
            },
            args: boundedJson(generic ? (record(args.arguments) ?? {}) : args, MAX_STATE_BYTES, 'Tool input'),
            result: app.result,
            state: boundedJson(state, MAX_STATE_BYTES, 'App state'),
            readOnly: true,
          };
          leases.set(lease.id, lease);
          lease.signal.addEventListener('abort', () => leases.delete(lease.id), { once: true });
          return opened;
        } finally {
          opening--;
        }
      }),
      defineServerMethod(mcpAppActivateMethod, ({ leaseId }, caller) =>
        operation(leaseId, caller, false, async (lease) => {
          await confirm(
            lease,
            t('mcp.confirm.enableApp', 'Enable {server} App interactions?', { server: lease.server }),
            t(
              'mcp.confirm.appActions',
              'This App may request tool calls and follow-up messages. Each action still requires approval.',
            ),
          );
          lease.readOnly = false;
          return { readOnly: false as const };
        }),
      ),
      defineServerMethod(mcpAppCallToolMethod, ({ leaseId, name, arguments: args }, caller) =>
        operation(leaseId, caller, true, async (lease) => {
          boundedJson(args, MAX_STATE_BYTES, 'Tool arguments');
          if (lease.privateInvocation) {
            const retained = lease.privateInvocation;
            const authorize = async () => {
              check(lease);
              if (!retained.appTools.includes(name)) throw new Error('This tool is not available to this App.');
              const definitions = await retained.connection.listTools(lease.signal);
              check(lease);
              const target = definitions.find((tool) => tool.name === name);
              if (!target || !isAppVisibleMcpTool(target)) throw new Error('This tool is not available to this App.');
            };
            await authorize();
            await confirm(
              lease,
              t('mcp.confirm.appCall', 'Allow {server} App to call {name}?', { server: lease.server, name }),
              JSON.stringify(args, null, 2),
            );
            await authorize();
            const result = await retained.connection.callTool(name, args, { signal: lease.signal });
            check(lease);
            const raw = connections?.appResult(result);
            if (!raw) throw new Error('Private App tool result is unavailable.');
            return boundedJson(raw, MAX_RESULT_BYTES, 'Tool result');
          }
          const target = tools
            .snapshot()
            .find((tool) => tool.serverName === lease.server && tool.toolName === name && isAppVisibleMcpTool(tool));
          if (!target) throw new Error('This tool is not available to this App.');
          const surface = check(lease);
          const exposed = surface.readSurface().tools;
          const direct = exposed.some((tool) => tool.name === target.piName);
          const generic = !direct && exposed.some((tool) => tool.name === 'mcp');
          // Code mode withdrew the direct tool from the model, not from the session: the namespace still calls it.
          const wrapper =
            direct || generic || !covered().has(target.piName)
              ? undefined
              : tools.project().find((candidate) => candidate.name === target.piName);
          if (!direct && !generic && !wrapper) throw new Error('This tool is not admitted in this session.');
          await confirm(
            lease,
            t('mcp.confirm.appCall', 'Allow {server} App to call {name}?', { server: lease.server, name }),
            JSON.stringify(args, null, 2),
          );
          // The person just confirmed this exact call, so the approval gate lets it through once.
          const release = tools.approval?.grant(target.piName, args);
          const signal = AbortSignal.any([lease.signal, AbortSignal.timeout(120_000)]);
          let result: Awaited<ReturnType<typeof surface.invokeTool>>;
          try {
            // confirmation above is the record. Route it through the surface if Apps need a transcript trail.
            result = wrapper
              ? await wrapper.execute(lease.toolCallId, args, signal)
              : await surface.invokeTool({
                  revision: lease.revision,
                  name: direct ? target.piName : 'mcp',
                  arguments: direct ? args : { server: lease.server, tool: name, arguments: args },
                  signal,
                  authorize: () => {
                    check(lease);
                  },
                });
          } finally {
            release?.();
          }
          check(lease);
          const retained = parseMcpAppSnapshot(record(result.details)?.app);
          return (
            retained?.result ??
            boundedJson(
              {
                content: result.content,
                ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
                ...(result._meta === undefined ? {} : { _meta: result._meta }),
                ...(result.isError === undefined ? {} : { isError: result.isError }),
              },
              MAX_RESULT_BYTES,
              'Tool result',
            )
          );
        }),
      ),
      defineServerMethod(mcpAppSetStateMethod, ({ leaseId, state }, caller) =>
        operation(leaseId, caller, false, async (lease) => {
          const saved = boundedJson(state, MAX_STATE_BYTES, 'App state');
          await lease.host.context.session.appendCustomEntry(STATE_ENTRY, {
            version: 1,
            toolCallId: lease.toolCallId,
            server: lease.server,
            tool: lease.tool,
            resourceUri: lease.resourceUri,
            state: saved,
          });
          check(lease);
          return {};
        }),
      ),
      defineServerMethod(mcpAppFollowUpMethod, ({ leaseId, prompt }, caller) =>
        operation(leaseId, caller, true, async (lease) => {
          const session = lease.host.context.session;
          if (!session.admitPrompt) throw new Error('App follow-up messages are unavailable in this session.');
          await confirm(
            lease,
            t('mcp.confirm.appFollowUp', 'Send a follow-up from {server}?', { server: lease.server }),
            prompt,
          );
          await session.admitPrompt(
            `[MCP App ${lease.server}/${lease.tool}, invocation ${lease.toolCallId}]\n${prompt}`,
            'followUp',
          );
          check(lease);
          return {};
        }),
      ),
      defineServerMethod(mcpAppCloseMethod, ({ leaseId }, caller) => {
        const lease = leases.get(leaseId);
        if (lease && lease.connectionId !== caller.connectionId)
          throw new Error('App lease is not owned by this connection.');
        if (lease) revoke(lease);
        return {};
      }),
    ],
  };
}
