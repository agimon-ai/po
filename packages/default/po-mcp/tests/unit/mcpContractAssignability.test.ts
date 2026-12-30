import type { McpCallToolResult, McpReadResourceResult, McpTool } from '@agimon-ai/po-contract/mcpTypes';
import type { CallToolResult, ReadResourceResult, Tool } from '@modelcontextprotocol/server';
import { describe, expectTypeOf, it } from 'vitest';

describe('MCP structural boundary types', () => {
  it('accepts @modelcontextprotocol/server Tool, CallToolResult, and ReadResourceResult', () => {
    expectTypeOf<Tool>().toExtend<McpTool>();
    expectTypeOf<CallToolResult>().toExtend<McpCallToolResult>();
    expectTypeOf<ReadResourceResult>().toExtend<McpReadResourceResult>();
  });
});
