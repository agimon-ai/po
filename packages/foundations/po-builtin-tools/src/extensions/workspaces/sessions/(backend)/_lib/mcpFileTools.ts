import { toPoHeadlessToolResult, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_HOST_CRYPTO_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  displayPath,
  resolveInputPath,
  type FileTagCrypto,
  type ResolveInputPathOptions,
} from '@agimon-ai/po-hashline/files';
import { createFindTool, createLsTool, createWriteTool } from '@earendil-works/pi-coding-agent';

import { appendWriteHashline } from '../../../../../services/fileTools/writeResult';

// Pi's `outputSchema` is a TypeBox schema, not an MCP output schema, so it stays off the MCP surface.

export function createMcpWriteTool(
  context: PoMcpPluginContext,
): PoHeadlessTool<ReturnType<typeof createWriteTool>['parameters']> {
  const { outputSchema: _outputSchema, ...tool } = createWriteTool(context.execution.cwd);
  return {
    ...tool,
    description:
      "Create or fully overwrite a file in the Po session's repository on the host machine, creating parent folders. Returns the new @file hash and line anchors, so this server's edit tool can change part of the file without a read.",
    executionMode: tool.executionMode === 'sequential' ? 'serial' : tool.executionMode,
    async execute(toolCallId, parameters, signal, onUpdate) {
      const result = toPoHeadlessToolResult(
        await tool.execute(
          toolCallId,
          parameters,
          AbortSignal.any([context.signal, signal ?? context.signal]),
          onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
        ),
      );
      const cwd = context.execution.cwd;
      const hostCrypto = context.services.get<FileTagCrypto>(PO_HOST_CRYPTO_CONTRACT.name);
      if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
      const hostRuntime = context.services.get<ResolveInputPathOptions>(PO_HOST_RUNTIME_CONTRACT.name);
      return appendWriteHashline(
        result,
        context.path
          ? displayPath(resolveInputPath(parameters.path, cwd, context.path, hostRuntime), cwd, context.path)
          : parameters.path,
        parameters.content,
        hostCrypto,
      );
    },
  };
}

export function createMcpFindTool(
  context: PoMcpPluginContext,
): PoHeadlessTool<ReturnType<typeof createFindTool>['parameters']> {
  const { outputSchema: _outputSchema, ...tool } = createFindTool(context.execution.cwd);
  return {
    ...tool,
    description:
      "Find files by name or glob pattern in the Po session's repository on the host machine (locate paths). Respects .gitignore. Up to 1000 results by default, with output capped at 50KB.",
    executionMode: tool.executionMode === 'sequential' ? 'serial' : tool.executionMode,
    async execute(toolCallId, parameters, signal, onUpdate) {
      return toPoHeadlessToolResult(
        await tool.execute(
          toolCallId,
          parameters,
          AbortSignal.any([context.signal, signal ?? context.signal]),
          onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
        ),
      );
    },
  };
}

export function createMcpLsTool(
  context: PoMcpPluginContext,
): PoHeadlessTool<ReturnType<typeof createLsTool>['parameters']> {
  const { outputSchema: _outputSchema, ...tool } = createLsTool(context.execution.cwd);
  return {
    ...tool,
    description:
      "List a directory in the Po session's repository on the host machine (folder contents). Sorted, directories end with '/', dotfiles included. Up to 500 entries by default, with output capped at 50KB.",
    executionMode: tool.executionMode === 'sequential' ? 'serial' : tool.executionMode,
    async execute(toolCallId, parameters, signal, onUpdate) {
      return toPoHeadlessToolResult(
        await tool.execute(
          toolCallId,
          parameters,
          AbortSignal.any([context.signal, signal ?? context.signal]),
          onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
        ),
      );
    },
  };
}
