import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';

import { signInDetails } from '../../types/mcpSignIn';
import type { McpSignInGrant } from '../../types/webMcp';
import type { CatalogTool } from '../mcpCatalog';
import { translateMcp, type McpLocaleScope } from '../mcpLocale';
import type { McpApprovalState } from './type';

export type { McpApprovalState } from './type';

const APPROVAL_CONTENT_LIMIT = 65_536;

/**
 * The MCP spec defaults: a tool is read-only only when it says so, and a tool that is not read-only
 * is destructive unless it says it is not. Most third-party tools send no annotations at all.
 */
export function isDestructiveMcpTool(annotations: CatalogTool['annotations']): boolean {
  return annotations?.readOnlyHint !== true && annotations?.destructiveHint !== false;
}

function grantKey(piName: string, parameters: unknown): string {
  return `${piName}\u0000${JSON.stringify(parameters ?? {})}`;
}

export function createMcpApprovalState(options: {
  target?: McpApprovalState['target'];
  hostAutoApprove: () => boolean;
  context?: McpLocaleScope;
  /** Reports a change of the host setting, so listeners hear it as well as the session toggle. */
  onHostChange?: (listener: () => void) => () => void;
}): McpApprovalState {
  let session = false;
  const listeners = new Set<() => void>();
  let epoch = crypto.randomUUID();
  const grants = new Map<string, number>();
  const release = (key: string) => {
    const count = grants.get(key) ?? 0;
    if (count <= 1) grants.delete(key);
    else grants.set(key, count - 1);
  };
  return {
    context: options.context,
    target: options.target,
    autoApproved: () => session || options.hostAutoApprove(),
    sessionAutoApprove: () => session,
    hostAutoApprove: () => options.hostAutoApprove(),
    setSessionAutoApprove(enabled) {
      if (session === enabled) return;
      session = enabled;
      for (const listener of listeners) listener();
    },
    onChange(listener) {
      listeners.add(listener);
      const stopHost = options.onHostChange?.(listener);
      return () => {
        listeners.delete(listener);
        stopHost?.();
      };
    },
    invalidate() {
      epoch = crypto.randomUUID();
      grants.clear();
    },
    resolve([input = {}, ...rest]) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || '__poMcpApproval' in input)
        throw new Error('Invalid MCP approval input.');
      return [{ ...input, __poMcpApproval: epoch }, ...rest];
    },
    unwrap(input) {
      if (!input || typeof input !== 'object' || !('__poMcpApproval' in input)) return input;
      const { __poMcpApproval, ...parameters } = input;
      if (__poMcpApproval !== epoch) throw new Error('MCP approval is stale. Request approval again.');
      return parameters;
    },
    grant(piName, parameters) {
      const version = epoch;
      const key = grantKey(piName, parameters);
      grants.set(key, (grants.get(key) ?? 0) + 1);
      let released = false;
      return () => {
        if (released || epoch !== version) return;
        released = true;
        release(key);
      };
    },
    consume(piName, parameters) {
      const key = grantKey(piName, parameters);
      if (!grants.has(key)) return false;
      release(key);
      return true;
    },
  };
}

function argumentsContent(parameters: unknown): string {
  // The server owns its arguments: show exactly what it will receive.
  const content = JSON.stringify(parameters === undefined ? {} : parameters, null, 2);
  if (content === undefined) throw new Error('MCP arguments could not be shown.');
  if (content.length > APPROVAL_CONTENT_LIMIT)
    throw new Error('MCP arguments exceed the approval content limit of 65,536 UTF-16 code units.');
  return content;
}

/** The person-facing card for one MCP tool call. */
export function describeMcpToolCall(
  tool: Pick<CatalogTool, 'serverName' | 'toolName' | 'description'>,
  parameters: unknown,
  context?: McpLocaleScope,
  target?: { environmentId: string; grant?: McpSignInGrant },
) {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMcp(context, key, fallback, vars);
  return {
    source: 'MCP',
    title: `${tool.serverName}: ${tool.toolName}`,
    summary:
      t('mcp.approval.summary', 'Runs {tool} on the {server} MCP server.', {
        tool: tool.toolName,
        server: tool.serverName,
      }) + (tool.description ? ` ${tool.description}` : ''),
    details: [
      ...(target ? signInDetails(target, t) : []),
      { label: t('mcp.approval.server', 'Server'), value: tool.serverName },
      { label: t('mcp.approval.tool', 'Tool'), value: tool.toolName },
    ],
    content: argumentsContent(parameters),
  };
}

/**
 * Approval for one destructive MCP tool. Declared whatever the toggles say, so a call queued before
 * auto-approve flipped still replays; `applies` reads the toggles and any App grant per call.
 */
export function mcpToolApproval(tool: CatalogTool, state: McpApprovalState): PoApprovalPolicy {
  return {
    requirement: 'ask',
    resolve: state.resolve,
    applies: (parameters) => !state.autoApproved() && !state.consume(tool.piName, parameters),
    describe: (parameters) =>
      describeMcpToolCall(tool, state.unwrap(parameters), state.context, state.target?.(tool.serverName)),
  };
}
