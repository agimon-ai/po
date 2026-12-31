/**
 * Extension WebSocket Message Protocol
 *
 * DESIGN PATTERNS:
 * - Effect Schema for runtime validation of WebSocket messages
 * - Discriminated unions for type-safe message handling
 * - Shared protocol between server and extension
 *
 * CODING STANDARDS:
 * - Use Effect Schema for schema definition and validation
 * - Export both schemas and inferred types
 * - Use discriminated unions with 'type' field
 *
 * AVOID:
 * - Duplicating type definitions
 * - Manual type guards (use Effect Schema parse)
 * - Inconsistent message structure
 */

import * as Schema from 'effect/Schema';

// ============================================================================
// Content Schemas (shared by task results)
// ============================================================================

export const ContentItemSchema = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
});

export const TaskTelemetryContextSchema = Schema.Struct({
  traceId: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/i))),
  parentSpanId: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/i))),
});

export const TaskResultContentSchema = Schema.Struct({
  content: Schema.mutable(Schema.Array(ContentItemSchema)),
  isError: Schema.optional(Schema.Boolean),
});

// ============================================================================
// Server → Extension Messages
// ============================================================================

/**
 * Push a task to the extension for execution
 */
export const TaskPushSchema = Schema.Struct({
  type: Schema.Literal('task:push'),
  id: Schema.String,
  payload: Schema.Struct({
    taskId: Schema.String,
    tool: Schema.mutableKey(Schema.String),
    arguments: Schema.Record(Schema.String, Schema.Unknown),
    pageId: Schema.optional(Schema.String),
    telemetry: Schema.optional(TaskTelemetryContextSchema),
  }),
});

export const TaskCancelSchema = Schema.Struct({
  type: Schema.Literal('task:cancel'),
  payload: Schema.Struct({
    taskId: Schema.String,
    reason: Schema.String,
  }),
});

/**
 * Notify extension that a page was created on the server
 */
export const PageCreatedSchema = Schema.Struct({
  type: Schema.Literal('page:created'),
  payload: Schema.Struct({
    pageId: Schema.String,
    browserId: Schema.String,
    url: Schema.optional(Schema.String),
  }),
});

/**
 * Notify extension that a page was removed on the server
 */
export const PageRemovedSchema = Schema.Struct({
  type: Schema.Literal('page:removed'),
  payload: Schema.Struct({
    pageId: Schema.String,
  }),
});

/**
 * Acknowledge session registration
 */
export const SessionAckSchema = Schema.Struct({
  type: Schema.Literal('session:ack'),
  id: Schema.String,
  payload: Schema.Struct({
    sessionId: Schema.String,
    controlMode: Schema.String,
  }),
});

/**
 * Pong response to ping
 */
export const PongSchema = Schema.Struct({
  type: Schema.Literal('pong'),
});

/**
 * Error message from server
 */
export const ServerErrorSchema = Schema.Struct({
  type: Schema.Literal('error'),
  payload: Schema.Struct({
    message: Schema.String,
    code: Schema.optional(Schema.String),
  }),
});

/**
 * All possible messages from server to extension
 */
export const ServerMessageSchema = Schema.Union([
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
export const SessionRegisterSchema = Schema.Struct({
  type: Schema.Literal('session:register'),
  id: Schema.String,
  payload: Schema.Struct({
    browserId: Schema.String,
    tabId: Schema.optional(Schema.Finite),
    url: Schema.optional(Schema.String),
  }),
});

/**
 * Submit task execution result
 */
export const TaskResultSchema = Schema.Struct({
  type: Schema.Literal('task:result'),
  payload: Schema.Struct({
    taskId: Schema.String,
    success: Schema.Boolean,
    result: Schema.optional(TaskResultContentSchema),
    error: Schema.optional(Schema.String),
  }),
});

/**
 * Notify server that extension tab is mapped to pageId
 */
export const TabMappedSchema = Schema.Struct({
  type: Schema.Literal('tab:mapped'),
  payload: Schema.Struct({
    pageId: Schema.String,
    tabId: Schema.Finite,
  }),
});

/**
 * Ping to keep connection alive
 */
export const PingSchema = Schema.Struct({
  type: Schema.Literal('ping'),
});

/**
 * Heartbeat with session state
 */
export const HeartbeatSchema = Schema.Struct({
  type: Schema.Literal('heartbeat'),
  payload: Schema.Struct({
    sessionId: Schema.String,
    tabId: Schema.optional(Schema.Finite),
    url: Schema.optional(Schema.String),
  }),
});

/**
 * All possible messages from extension to server
 */
export const ExtensionMessageSchema = Schema.Union([
  SessionRegisterSchema,
  TaskResultSchema,
  TabMappedSchema,
  PingSchema,
  HeartbeatSchema,
]);

// ============================================================================
// Inferred Types
// ============================================================================

export type ContentItem = typeof ContentItemSchema.Type;
export type TaskResultContent = typeof TaskResultContentSchema.Type;
export type TaskTelemetryContext = typeof TaskTelemetryContextSchema.Type;

// Server messages
export type TaskPush = typeof TaskPushSchema.Type;
export type TaskCancel = typeof TaskCancelSchema.Type;
export type PageCreated = typeof PageCreatedSchema.Type;
export type PageRemoved = typeof PageRemovedSchema.Type;
export type SessionAck = typeof SessionAckSchema.Type;
export type Pong = typeof PongSchema.Type;
export type ServerError = typeof ServerErrorSchema.Type;
export type ServerMessage = typeof ServerMessageSchema.Type;

// Extension messages
export type SessionRegister = typeof SessionRegisterSchema.Type;
export type TaskResult = typeof TaskResultSchema.Type;
export type TabMapped = typeof TabMappedSchema.Type;
export type Ping = typeof PingSchema.Type;
export type Heartbeat = typeof HeartbeatSchema.Type;
export type ExtensionMessage = typeof ExtensionMessageSchema.Type;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Parse and validate a server message
 */
export function parseServerMessage(data: unknown): ServerMessage {
  return Schema.decodeUnknownSync(ServerMessageSchema)(data);
}

/**
 * Parse and validate an extension message
 */
export function parseExtensionMessage(data: unknown): ExtensionMessage {
  return Schema.decodeUnknownSync(ExtensionMessageSchema)(data);
}

/**
 * Safely parse a server message, returning null on failure
 */
export function safeParseServerMessage(data: unknown): ServerMessage | null {
  const result = Schema.decodeUnknownOption(ServerMessageSchema)(data);
  return result._tag === 'Some' ? result.value : null;
}

/**
 * Safely parse an extension message, returning null on failure
 */
export function safeParseExtensionMessage(data: unknown): ExtensionMessage | null {
  const result = Schema.decodeUnknownOption(ExtensionMessageSchema)(data);
  return result._tag === 'Some' ? result.value : null;
}
