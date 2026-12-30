/**
 * Type Definitions for Chrome Extension
 */

export * from '../protocol/messages.js';

export interface ToolHandler {
  name: string;
  execute(args: Record<string, unknown>, tabId?: number): Promise<import('../protocol/messages.js').CallToolResult>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
  };
}
