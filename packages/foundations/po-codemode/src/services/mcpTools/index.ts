import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { RemoteExecToolSchema } from '../../schemas/codemodeTools';

export const CODEMODE_MCP_TOOLS_SERVICE = 'po/codemode-mcp-tools';

export interface CodemodeMcpToolCatalog {
  get(name: 'discover' | 'exec'): PoHeadlessTool | undefined;
  subscribe(listener: () => void): () => void;
}

/** The remote-isolate `discover` and `exec` tools a remote MCP client binds through `bindCodemodeMcpTool`. */
export const CODEMODE_MCP_TOOLS_CONTRACT = defineServiceContract<CodemodeMcpToolCatalog>()(CODEMODE_MCP_TOOLS_SERVICE, {
  scope: 'session',
  description: 'List the remote-isolate code-mode discover and exec tools for remote MCP clients.',
});

export function bindCodemodeMcpTool(context: PoMcpPluginContext, name: 'discover' | 'exec'): PoHeadlessTool {
  const catalog = context.services.get<CodemodeMcpToolCatalog>(CODEMODE_MCP_TOOLS_SERVICE);
  const tool = catalog?.get(name);
  if (!catalog || !tool) throw new Error(`Remote code mode tool is unavailable: ${name}`);
  const unsubscribe = catalog.subscribe(() => context.refresh());
  if (context.signal.aborted) unsubscribe();
  else context.signal.addEventListener('abort', unsubscribe, { once: true });
  const metadata = {
    ...(tool.label === undefined ? {} : { label: tool.label }),
    ...(tool.promptSnippet === undefined ? {} : { promptSnippet: tool.promptSnippet }),
    ...(tool.executionMode === undefined ? {} : { executionMode: tool.executionMode }),
  };
  const execute: PoHeadlessTool['execute'] = (toolCallId, parameters, signal, onUpdate, execution) => {
    const executionSignal = AbortSignal.any([context.signal, ...(signal ? [signal] : [])]);
    return tool.execute(toolCallId, parameters, executionSignal, onUpdate, execution ?? context.execution);
  };
  if (name === 'exec') {
    return {
      ...metadata,
      name: 'exec',
      get description() {
        return tool.description;
      },
      parameters: RemoteExecToolSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      execute,
    };
  }
  return {
    ...metadata,
    // web-plugin-tool-renderers: ignore discover, plain text result
    name: 'discover',
    get description() {
      return tool.description;
    },
    parameters: tool.parameters,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execute,
  };
}
