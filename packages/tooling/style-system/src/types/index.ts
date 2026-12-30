/**
 * Shared TypeScript Types
 *
 * DESIGN PATTERNS:
 * - Type-first development
 * - Interface segregation
 *
 * CODING STANDARDS:
 * - Export all shared types from this file
 * - Use descriptive names for types and interfaces
 */

import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * Tool definition for MCP
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
  _meta?: Record<string, unknown>;
}

/**
 * Base tool interface following MCP SDK patterns
 */
export interface Tool<TInput = unknown> {
  getDefinition(): ToolDefinition;
  execute(input: TInput): Promise<CallToolResult>;
}
