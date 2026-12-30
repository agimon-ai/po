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
import type { z } from 'zod';

/**
 * Tool definition for MCP
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Base tool interface following MCP SDK patterns
 */
export interface Tool<TInput = unknown> {
  getDefinition(): ToolDefinition;
  getInputSchema(): z.ZodObject<z.ZodRawShape>;
  execute(input: TInput): Promise<CallToolResult>;
}

/**
 * Transport mode types
 */
export enum TransportMode {
  STDIO = 'stdio',
}

/**
 * Transport configuration options
 */
export interface TransportConfig {
  mode: TransportMode;
}

/**
 * Base interface for all transport handlers
 */
export interface TransportHandler {
  start(): Promise<void>;
  stop(): Promise<void>;
}

// Log Types
export * from './log.types.js';
