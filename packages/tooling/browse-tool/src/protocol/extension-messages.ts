/**
 * Extension WebSocket Message Protocol
 *
 * DESIGN PATTERNS:
 * - Zod schemas for runtime validation of WebSocket messages
 * - Discriminated unions for type-safe message handling
 * - Shared protocol between server and extension
 *
 * CODING STANDARDS:
 * - Use Zod for schema definition and validation
 * - Export both schemas and inferred types
 * - Use discriminated unions with 'type' field
 *
 * AVOID:
 * - Duplicating type definitions
 * - Manual type guards (use Zod parse)
 * - Inconsistent message structure
 */

import { z } from 'zod';

// ============================================================================
// Content Schemas (shared by task results)
// ============================================================================

export const ContentItemSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  data: z.string().optional(),
  mimeType: z.string().optional(),
});

export const TaskTelemetryContextSchema = z.object({
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/i)
    .optional(),
  parentSpanId: z
    .string()
    .regex(/^[0-9a-f]{16}$/i)
    .optional(),
});

export const TaskResultContentSchema = z.object({
  content: z.array(ContentItemSchema),
  isError: z.boolean().optional(),
});

// ============================================================================
// Server → Extension Messages
// ============================================================================

/**
 * Push a task to the extension for execution
 */
export const TaskPushSchema = z.object({
  type: z.literal('task:push'),
  id: z.string(),
  payload: z.object({
    taskId: z.string(),
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()),
    pageId: z.string().optional(),
    telemetry: TaskTelemetryContextSchema.optional(),
  }),
});

export const TaskCancelSchema = z.object({
  type: z.literal('task:cancel'),
  payload: z.object({
    taskId: z.string(),
    reason: z.string(),
  }),
});

/**
 * Notify extension that a page was created on the server
 */
export const PageCreatedSchema = z.object({
  type: z.literal('page:created'),
  payload: z.object({
    pageId: z.string(),
    browserId: z.string(),
    url: z.string().optional(),
  }),
});

/**
 * Notify extension that a page was removed on the server
 */
export const PageRemovedSchema = z.object({
  type: z.literal('page:removed'),
  payload: z.object({
    pageId: z.string(),
  }),
});

/**
 * Acknowledge session registration
 */
export const SessionAckSchema = z.object({
  type: z.literal('session:ack'),
  id: z.string(),
  payload: z.object({
    sessionId: z.string(),
    controlMode: z.string(),
  }),
});

/**
 * Pong response to ping
 */
export const PongSchema = z.object({
  type: z.literal('pong'),
});

/**
 * Error message from server
 */
export const ServerErrorSchema = z.object({
  type: z.literal('error'),
  payload: z.object({
    message: z.string(),
    code: z.string().optional(),
  }),
});

/**
 * All possible messages from server to extension
 */
export const ServerMessageSchema = z.discriminatedUnion('type', [
  TaskPushSchema,
  TaskCancelSchema,
  PageCreatedSchema,
  PageRemovedSchema,
  SessionAckSchema,
  PongSchema,
  ServerErrorSchema,
]);

// ============================================================================
// Extension → Server Messages
// ============================================================================

/**
 * Register extension session with server
 */
export const SessionRegisterSchema = z.object({
  type: z.literal('session:register'),
  id: z.string(),
  payload: z.object({
    browserId: z.string(),
    tabId: z.number().optional(),
    url: z.string().optional(),
  }),
});

/**
 * Submit task execution result
 */
export const TaskResultSchema = z.object({
  type: z.literal('task:result'),
  payload: z.object({
    taskId: z.string(),
    success: z.boolean(),
    result: TaskResultContentSchema.optional(),
    error: z.string().optional(),
  }),
});

/**
 * Notify server that extension tab is mapped to pageId
 */
export const TabMappedSchema = z.object({
  type: z.literal('tab:mapped'),
  payload: z.object({
    pageId: z.string(),
    tabId: z.number(),
  }),
});

/**
 * Ping to keep connection alive
 */
export const PingSchema = z.object({
  type: z.literal('ping'),
});

/**
 * Heartbeat with session state
 */
export const HeartbeatSchema = z.object({
  type: z.literal('heartbeat'),
  payload: z.object({
    sessionId: z.string(),
    tabId: z.number().optional(),
    url: z.string().optional(),
  }),
});

/**
 * All possible messages from extension to server
 */
export const ExtensionMessageSchema = z.discriminatedUnion('type', [
  SessionRegisterSchema,
  TaskResultSchema,
  TabMappedSchema,
  PingSchema,
  HeartbeatSchema,
]);

// ============================================================================
// Inferred Types
// ============================================================================

export type ContentItem = z.infer<typeof ContentItemSchema>;
export type TaskResultContent = z.infer<typeof TaskResultContentSchema>;
export type TaskTelemetryContext = z.infer<typeof TaskTelemetryContextSchema>;

// Server messages
export type TaskPush = z.infer<typeof TaskPushSchema>;
export type TaskCancel = z.infer<typeof TaskCancelSchema>;
export type PageCreated = z.infer<typeof PageCreatedSchema>;
export type PageRemoved = z.infer<typeof PageRemovedSchema>;
export type SessionAck = z.infer<typeof SessionAckSchema>;
export type Pong = z.infer<typeof PongSchema>;
export type ServerError = z.infer<typeof ServerErrorSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

// Extension messages
export type SessionRegister = z.infer<typeof SessionRegisterSchema>;
export type TaskResult = z.infer<typeof TaskResultSchema>;
export type TabMapped = z.infer<typeof TabMappedSchema>;
export type Ping = z.infer<typeof PingSchema>;
export type Heartbeat = z.infer<typeof HeartbeatSchema>;
export type ExtensionMessage = z.infer<typeof ExtensionMessageSchema>;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Parse and validate a server message
 */
export function parseServerMessage(data: unknown): ServerMessage {
  return ServerMessageSchema.parse(data);
}

/**
 * Parse and validate an extension message
 */
export function parseExtensionMessage(data: unknown): ExtensionMessage {
  return ExtensionMessageSchema.parse(data);
}

/**
 * Safely parse a server message, returning null on failure
 */
export function safeParseServerMessage(data: unknown): ServerMessage | null {
  const result = ServerMessageSchema.safeParse(data);
  return result.success ? result.data : null;
}

/**
 * Safely parse an extension message, returning null on failure
 */
export function safeParseExtensionMessage(data: unknown): ExtensionMessage | null {
  const result = ExtensionMessageSchema.safeParse(data);
  return result.success ? result.data : null;
}
