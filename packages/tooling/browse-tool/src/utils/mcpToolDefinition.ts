import type { Tool as McpTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { ToolDefinition } from '../types/index.js';

const ObjectInputSchema = z.object({ type: z.literal('object') }).catchall(z.unknown());

/** Validate the public JSON Schema boundary before exposing a browser tool over MCP. */
export function toMcpListTool(tool: ToolDefinition): McpTool {
  const inputSchema = ObjectInputSchema.parse(tool.inputSchema);
  return { ...tool, inputSchema } as McpTool;
}
