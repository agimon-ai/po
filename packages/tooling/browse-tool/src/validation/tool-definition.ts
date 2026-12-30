/**
 * Runtime validation for MCP tool definitions.
 *
 * DESIGN PATTERNS:
 * - Schema-first validation with Zod
 * - Single source of truth for tool definition shape
 * - Separated from type definitions for clean module boundaries
 *
 * CODING STANDARDS:
 * - Named constants for all validation constraints
 * - Export schema and inferred types for consumers
 *
 * AVOID:
 * - Inline magic numbers in validation rules
 * - Duplicating type definitions manually
 */

import { z } from 'zod';

const MIN_SCHEMA_FIELD_LENGTH = 1;

export const JSON_SCHEMA_TYPES = ['object', 'string', 'number', 'boolean', 'array', 'integer', 'null'] as const;

export const ToolDefinitionSchema = z.object({
  name: z.string().min(MIN_SCHEMA_FIELD_LENGTH),
  title: z.string().min(MIN_SCHEMA_FIELD_LENGTH).optional(),
  description: z.string().min(MIN_SCHEMA_FIELD_LENGTH),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z.record(z.string(), z.unknown()).optional(),
});
