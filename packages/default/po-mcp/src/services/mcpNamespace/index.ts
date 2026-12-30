import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';

import { isDestructiveMcpTool, mcpToolApproval } from '../mcpApproval';
import { isModelVisibleMcpTool, type CatalogTool } from '../mcpCatalog';
import { modelInputSchema } from '../mcpFileParams';
import type { McpDirectTool, McpSessionToolsService } from '../mcpSessionTools';
import { parseMcpAppSnapshot } from '../mcpTools';
import type { McpCodemodeAppRetainer, McpNamespaceResult } from './type';

const HIDDEN = new Set(['constructor', '__proto__', 'prototype']);
const RESULT_TYPES = `declare namespace Mcp {
  interface Resource { uri: string; mimeType?: string; text?: string; blob?: string }
  type Block<T> =
    | { type: 'audio'; data: string; mimeType: string }
    | { type: 'resource_link'; uri: string; name: string; title?: string; description?: string; mimeType?: string }
    | ({ type: 'resource' } & Resource)
    | { type: 'resource'; resource: Resource }
    | { type: 'structured'; value: T };
  interface Result<T = unknown> {
    text: string;
    images: { data: string; mimeType: string }[];
    structuredContent?: T;
    /** Embedded resources are nested on edge and flattened on local sessions. */
    blocks?: Block<T>[];
  }
}`;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function key(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) ? name : JSON.stringify(name);
}

const DECLARATION_COMMENT_SAFETY_CHARS = 160;
function comment(text: string): string {
  return text
    .split(/[\r\n\u2028\u2029]/u)[0]!
    .replaceAll('*/', '')
    .slice(0, DECLARATION_COMMENT_SAFETY_CHARS);
}
function tsType(value: unknown, depth = 0): string {
  const schema = record(value);
  if (!schema || schema.$ref !== undefined || depth > 20) return 'unknown';
  const convert = (part: unknown) => tsType(part, depth + 1);
  const union = (parts: readonly unknown[]) => [...new Set(parts.map(convert))].join(' | ') || 'unknown';
  if (schema.nullable === true) return `(${convert({ ...schema, nullable: false })}) | null`;
  if (Array.isArray(schema.enum)) return schema.enum.map((item) => JSON.stringify(item)).join(' | ') || 'never';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants)) return union(variants);
  if (Array.isArray(schema.allOf)) return schema.allOf.map((part) => `(${convert(part)})`).join(' & ') || 'unknown';
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => ({ ...schema, type })));
  switch (schema.type) {
    case 'string':
    case 'boolean':
    case 'null':
      return schema.type;
    case 'integer':
    case 'number':
      return 'number';
    case 'array':
      return `(${convert(schema.items)})[]`;
    case 'object': {
      const properties = record(schema.properties);
      const additional = schema.additionalProperties;
      if (!properties) return `Record<string, ${convert(additional)}>`;
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = Object.entries(properties).map(
        ([name, part]) => `${key(name)}${required.has(name) ? '' : '?'}: ${convert(part)}`,
      );
      const own = fields.length ? `{ ${fields.join('; ')} }` : '{}';
      return record(additional) ? `${own} & Record<string, ${convert(additional)}>` : own;
    }
    default:
      return 'unknown';
  }
}

function typed(tool: CatalogTool): boolean {
  return (
    !['call', 'servers', 'connect'].includes(tool.serverName) &&
    !HIDDEN.has(tool.serverName) &&
    !HIDDEN.has(tool.toolName)
  );
}

/** Code mode keys approval by member path, so a name with a dot or whitespace cannot carry its own prompt. */
function approvalPath(tool: CatalogTool): string | undefined {
  const part = /^[^.\s]+$/u;
  return typed(tool) && part.test(tool.serverName) && part.test(tool.toolName)
    ? `${tool.serverName}.${tool.toolName}`
    : undefined;
}

function groupByServer(tools: readonly CatalogTool[]): Map<string, CatalogTool[]> {
  const servers = new Map<string, CatalogTool[]>();
  for (const tool of tools.filter(typed)) {
    const group = servers.get(tool.serverName) ?? [];
    group.push(tool);
    servers.set(tool.serverName, group);
  }
  return servers;
}

const CATALOG_SERVERS = 40;
const CATALOG_TOOLS = 20;

/** Names reach the skill text from external servers, so keep them to identifier-like characters. */
function nameText(value: string): string {
  return value.replace(/[^\w.:/ -]/gu, '').slice(0, 64);
}

/**
 * The direct tools the namespace makes redundant: every model-visible tool, an MCP App's included, since its card
 * opens the App from the code-mode call too. Withdrawn from the model while code mode is bound, so their
 * declarations stop costing context.
 */
export function mcpToolsCoveredByNamespace(tools: readonly CatalogTool[]): string[] {
  return tools
    .filter((tool) => isModelVisibleMcpTool(tool) && !['connect', 'servers'].includes(tool.serverName))
    .map((tool) => tool.piName);
}

/** The servers and tool names code mode can call, for the skill. Names only: `discover` has the signatures. */
export function mcpCatalogText(tools: readonly CatalogTool[]): string {
  const servers = [...groupByServer(tools.filter(isModelVisibleMcpTool))];
  if (servers.length === 0) return 'No MCP server exposes tools in this session. Run `/mcp status` to see why.';
  const lines = servers.slice(0, CATALOG_SERVERS).map(([server, group]) => {
    const names = group.slice(0, CATALOG_TOOLS).map((tool) => `\`${nameText(tool.toolName)}\``);
    const more = group.length > CATALOG_TOOLS ? `, and ${group.length - CATALOG_TOOLS} more` : '';
    return `- \`${nameText(server)}\` (${group.length}): ${names.join(', ')}${more}`;
  });
  if (servers.length > CATALOG_SERVERS) lines.push(`- and ${servers.length - CATALOG_SERVERS} more servers`);
  return lines.join('\n');
}

const SUMMARY_SERVERS = 8;
const SUMMARY_TOOLS = 5;

/**
 * One line naming the servers and a few tools each, for the skill description the agent sees every turn.
 * Bounded so a large catalog stays a hint, not a listing; the loaded skill and `discover` carry the rest.
 */
export function mcpCatalogSummary(tools: readonly CatalogTool[]): string | undefined {
  const servers = [...groupByServer(tools.filter(isModelVisibleMcpTool))];
  if (servers.length === 0) return undefined;
  const parts = servers.slice(0, SUMMARY_SERVERS).map(([server, group]) => {
    const names = group.slice(0, SUMMARY_TOOLS).map((tool) => nameText(tool.toolName));
    const more = group.length > SUMMARY_TOOLS ? `, +${group.length - SUMMARY_TOOLS} more` : '';
    return `${nameText(server)} (${names.join(', ')}${more})`;
  });
  if (servers.length > SUMMARY_SERVERS) parts.push(`+${servers.length - SUMMARY_SERVERS} more servers`);
  return parts.join('; ');
}

function declarations(tools: readonly CatalogTool[], lazy: boolean): string {
  const servers = groupByServer(tools);
  return [
    RESULT_TYPES,
    '/** Exact session MCP names. Tool errors reject with their text. */',
    'declare const mcp: {',
    ...(lazy ? ['  servers(): Promise<string[]>;', '  connect(server: string): Promise<string[]>;'] : []),
    '  call(server: string, tool: string, args?: Record<string, unknown>): Promise<Mcp.Result>;',
    ...Array.from(servers, ([server, group]) => [
      `  readonly ${key(server)}: {`,
      ...group.map((tool) => {
        const input = modelInputSchema(tool);
        const required = Array.isArray(input.required) && input.required.length > 0;
        const output = tool.outputSchema === undefined ? '' : `<${tsType(tool.outputSchema)}>`;
        const description = comment(`${server}/${tool.toolName}: ${tool.description ?? ''}`);
        return `    /** ${description} */ ${key(tool.toolName)}(args${required ? '' : '?'}: ${tsType(input)}): Promise<Mcp.Result${output}>;`;
      }),
      '  };',
    ]).flat(),
    '};',
  ].join('\n');
}

function resultValue(result: PoHeadlessToolResult): McpNamespaceResult {
  const text = result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  if (result.isError) throw new Error(text || 'MCP tool failed.');
  const blocks = record(result.details)?.blocks;
  return {
    text,
    images: result.content.filter((block) => block.type === 'image').map(({ data, mimeType }) => ({ data, mimeType })),
    ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
    ...(Array.isArray(blocks) ? { blocks } : {}),
  };
}

/**
 * One namespace per session, backed by its existing validated and consented direct tools. `retainApp` persists an
 * App result so the call's card can open the App; without it, a code-mode call shows its result without the App.
 */
export function createMcpNamespace(
  sessionTools: McpSessionToolsService,
  sessionId?: string,
  retainApp?: McpCodemodeAppRetainer,
  configured?: { availableServers(): string[]; discoverServer(name: string): Promise<void> },
): PoCodemodeNamespace {
  let cached: string | undefined;
  // The owning sessionTools clears listeners on disposal.
  sessionTools.onChange(() => {
    cached = undefined;
  });
  const visibleTools = () => sessionTools.snapshot().filter(isModelVisibleMcpTool);
  const gated = (tool: CatalogTool) => sessionTools.approval !== undefined && isDestructiveMcpTool(tool.annotations);
  return {
    name: 'mcp',
    // JSON in, JSON out: every member is an async function over detached data, so the edge binds it too.
    portable: true,
    // Unknown or unannotated tools write; only a tool annotated readOnlyHint reads.
    access: {
      effect: 'write',
      resolve(memberPath, args) {
        if (memberPath === 'servers') return { effect: 'read' };
        if (memberPath === 'connect') return { effect: 'session' };
        const [server, name] = memberPath === 'call' ? [args[0], args[1]] : [undefined, undefined];
        const match = visibleTools().find((tool) =>
          memberPath === 'call'
            ? tool.serverName === server && tool.toolName === name
            : `${tool.serverName}.${tool.toolName}` === memberPath,
        );
        return { effect: match?.annotations?.readOnlyHint === true ? 'read' : 'write' };
      },
    },
    summary:
      'Session MCP tools by exact server and tool name: mcp.server.tool(args), or mcp.call(server, tool, args). Pass results to image() for images. A tool with an MCP App shows its App on the call.',
    get declarations() {
      return (cached ??= declarations(visibleTools(), !!configured));
    },
    // Read beside bind for each exec, from the same snapshot, so every key names a member bind created.
    get approval() {
      const state = sessionTools.approval;
      if (state === undefined) return undefined;
      const policies: Record<string, PoApprovalPolicy> = {};
      for (const tool of visibleTools()) {
        const path = approvalPath(tool);
        if (path !== undefined && gated(tool)) policies[path] = mcpToolApproval(tool, state);
      }
      return policies;
    },
    bind(run) {
      if (sessionId !== undefined && run.sessionId !== sessionId)
        throw new Error('MCP namespace belongs to another session.');
      const revision = sessionTools.runtimeRevision();
      const tools = visibleTools();
      const catalog = new Map<string, Map<string, CatalogTool>>();
      for (const tool of tools) {
        const server = catalog.get(tool.serverName) ?? new Map<string, CatalogTool>();
        server.set(tool.toolName, tool);
        catalog.set(tool.serverName, server);
      }
      let wrappers: Map<string, McpDirectTool> | undefined;
      let appCalls = 0;
      // A watched exec's card is where the App opens; a background run has no card, so it keeps nothing.
      const retain = async (definition: CatalogTool, args: Record<string, unknown>, result: PoHeadlessToolResult) => {
        const details = record(result.details);
        const app = parseMcpAppSnapshot(details?.app);
        if (!retainApp || !run.toolCallId || run.background || !app?.resourceUri || details?.privateMcp !== undefined)
          return undefined;
        const id = `${run.toolCallId}:mcp:${String(++appCalls)}`;
        try {
          const kept = await retainApp({
            id,
            piName: definition.piName,
            server: definition.serverName,
            tool: definition.toolName,
            args,
            app,
          });
          return kept ? { id, app } : undefined;
        } catch {
          // The call already succeeded; losing its App must not fail the script.
          return undefined;
        }
      };
      // `approved` is true only for typed members code mode gates itself, and for replays of them.
      const invoke = async (
        server: string,
        tool: string,
        args: unknown,
        approved: boolean,
      ): Promise<McpNamespaceResult> => {
        run.signal.throwIfAborted();
        const definition = catalog.get(server)?.get(tool);
        if (!definition) throw new Error(`MCP tool ${server}/${tool} is not available in this session.`);
        if (sessionTools.runtimeRevision() !== revision)
          throw new Error('MCP tools changed. Discover and retry in a new exec.');
        if (!approved && gated(definition) && sessionTools.approval?.autoApproved() !== true) {
          throw new Error(
            approvalPath(definition) === undefined
              ? `MCP tool ${server}/${tool} changes data and its name cannot carry an approval prompt in code mode. Call its direct tool so the person can approve it.`
              : `MCP tool ${server}/${tool} changes data. Use mcp.${server}.${tool}(args) so the person can approve it.`,
          );
        }
        const input: unknown = JSON.parse(JSON.stringify(args === undefined ? {} : args));
        const callArgs = record(input);
        if (callArgs === undefined) throw new Error('MCP tool arguments must be an object.');
        wrappers ??= new Map(sessionTools.project().map((wrapper) => [wrapper.name, wrapper]));
        const wrapper = wrappers.get(definition.piName);
        if (!wrapper) throw new Error(`MCP tool ${server}/${tool} is not available in this session.`);
        const started = Date.now();
        let result: PoHeadlessToolResult | undefined;
        // The MCP tool's own card draws the call, from the same args and result the direct tool would have had.
        // An App's snapshot lives in its own session entry; the card gets a small marker and the invocation id.
        const recorded = (failure?: string, kept?: Awaited<ReturnType<typeof retain>>) => {
          const { app: _app, ...details } = record(result?.details) ?? {};
          const shown =
            kept === undefined
              ? details
              : {
                  ...details,
                  app: { version: 1, resourceUri: kept.app.resourceUri, protocol: kept.app.protocol },
                  appInvocation: kept.id,
                };
          run.record?.({
            name: `mcp.${server}.${tool}`,
            tool: definition.piName,
            args: callArgs,
            ok: failure === undefined,
            ms: Date.now() - started,
            ...(failure === undefined ? {} : { error: failure }),
            ...(result === undefined ? {} : { result: { content: result.content, details: shown } }),
          });
        };
        try {
          result = await wrapper.execute(
            crypto.randomUUID(),
            input,
            run.signal,
            undefined,
            codemodeToolContext({ cwd: '', repoRoot: '', sessionId: run.sessionId } as PoHeadlessExecutionContext),
          );
          const value = resultValue(result);
          recorded(undefined, await retain(definition, callArgs, result));
          return value;
        } catch (error) {
          recorded(error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
      const members: Record<string, unknown> = Object.create(null);
      if (configured) {
        const check = () => {
          run.signal.throwIfAborted();
          if (run.caller !== 'main') throw new Error('MCP discovery needs the main agent.');
          if (sessionTools.runtimeRevision() !== revision)
            throw new Error('MCP tools changed. Discover and retry in a new exec.');
        };
        members.servers = async () => {
          check();
          return [...new Set([...configured.availableServers(), ...visibleTools().map((tool) => tool.serverName)])];
        };
        members.connect = async (name: string) => {
          check();
          if (configured.availableServers().includes(name) || !visibleTools().some((tool) => tool.serverName === name))
            await configured.discoverServer(name);
          run.signal.throwIfAborted();
          return visibleTools()
            .filter((tool) => tool.serverName === name)
            .map((tool) => tool.toolName);
        };
      }
      members.call = (server: string, tool: string, args?: unknown) => invoke(server, tool, args, false);
      for (const tool of tools.filter(typed)) {
        const server = (members[tool.serverName] ??= Object.create(null)) as Record<string, unknown>;
        const approved = approvalPath(tool) !== undefined;
        server[tool.toolName] = (args?: unknown) => invoke(tool.serverName, tool.toolName, args, approved);
      }
      return members;
    },
  };
}
