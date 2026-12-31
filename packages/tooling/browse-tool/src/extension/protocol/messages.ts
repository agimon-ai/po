/**
 * WebSocket Protocol Message Types
 *
 * Defines the message format for communication between
 * the MCP server (browse-tool) and the Chrome extension.
 */

import * as Schema from 'effect/Schema';

/**
 * Content script action types - constants for type safety
 */
export const ContentAction = {
  CLICK: 'click',
  FILL: 'fill',
  TYPE: 'type',
  GET_SNAPSHOT: 'getSnapshot',
  EVALUATE_SCRIPT: 'evaluateScript',
  GET_ELEMENT_INFO: 'getElementInfo',
  GET_LOCATOR_CANDIDATES: 'getLocatorCandidates',
  HOVER: 'hover',
  SELECT: 'select',
  DRAG: 'drag',
  PRESS_KEY: 'pressKey',
  WAIT_FOR: 'waitFor',
  PREPARE_FOR_INPUT: 'prepareForInput',
} as const;

export type ContentActionType = (typeof ContentAction)[keyof typeof ContentAction];

/**
 * Element locator schema for content script
 */
export const ElementLocatorSchema = Schema.Struct({
  uid: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  exact: Schema.optional(Schema.Boolean),
  selector: Schema.optional(Schema.String),
  xpath: Schema.optional(Schema.String),
  testId: Schema.optional(Schema.String),
});

export type ElementLocator = typeof ElementLocatorSchema.Type;

/**
 * Content action schema using string literals
 */
export const ContentActionSchema = Schema.Literals([
  'click',
  'fill',
  'type',
  'getSnapshot',
  'evaluateScript',
  'getElementInfo',
  'getLocatorCandidates',
  'hover',
  'select',
  'drag',
  'pressKey',
  'waitFor',
  'prepareForInput',
]);

/**
 * Content script message schema
 */
export const ContentMessageSchema = Schema.Struct({
  action: ContentActionSchema,
  params: Schema.Record(Schema.String, Schema.Unknown),
});

export type ContentMessage = typeof ContentMessageSchema.Type;

/**
 * Content script response schema
 */
export const ContentResponseSchema = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});

export type ContentResponse = typeof ContentResponseSchema.Type;

/**
 * Create a content message (validation happens in content script)
 */
export function createContentMessage(action: ContentActionType, params: Record<string, unknown> = {}): ContentMessage {
  return { action, params };
}

export function attachTelemetryToParams(
  source: Record<string, unknown>,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const telemetry = source.__browseToolTelemetry;
  if (!telemetry || typeof telemetry !== 'object') {
    return params;
  }

  return {
    ...params,
    __browseToolTelemetry: telemetry,
  };
}

export interface ToolRequest {
  id: string;
  type: 'request';
  tool: string;
  arguments: Record<string, unknown>;
  pageId?: string;
}

export interface ToolResponse {
  id: string;
  type: 'response';
  requestId: string;
  success: boolean;
  result?: CallToolResult;
  error?: { code: string; message: string };
}

export interface CallToolResult {
  content: ContentItem[];
  isError?: boolean;
}

export type ContentItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export type ExtensionMessage =
  | { type: 'WEBSOCKET_CONNECT'; port: number }
  | { type: 'WEBSOCKET_DISCONNECT' }
  | { type: 'WEBSOCKET_STATUS'; connected: boolean; clientCount: number }
  | { type: 'TOOL_REQUEST'; request: ToolRequest }
  | { type: 'TOOL_RESPONSE'; response: ToolResponse }
  | { type: 'EXECUTE_TOOL'; request: ToolRequest }
  | { type: 'EXECUTE_IN_TAB'; tabId: number; action: string; params: Record<string, unknown> }
  | { type: 'TAB_RESULT'; tabId: number; result: unknown; error?: string }
  | { type: 'REQUEST_START_RECORDING'; tabId: number }
  | {
      type: 'RECORDER_PAGE_START_RESULT';
      tabId: number;
      success: boolean;
      error?: string;
      recorderTabId?: number;
      recorderWindowId?: number;
    }
  | { type: 'RECORDER_STOP_RECORDING' }
  | {
      type: 'START_RECORDING';
      streamId?: string;
      tabId: number;
      mediaSource?: 'tab' | 'desktop' | 'displayMedia';
      includeAudio?: boolean;
    }
  | { type: 'STOP_RECORDING' }
  | {
      type: 'OFFSCREEN_START_RECORDING';
      streamId: string;
      serverUrl: string;
      /** Link token; the offscreen document cannot read chrome.storage.session itself. */
      token?: string;
      browserId: string;
      tabId: number;
      mediaSource?: 'tab' | 'desktop' | 'displayMedia';
      includeAudio?: boolean;
    }
  | { type: 'OFFSCREEN_STOP_RECORDING' };

export interface ContentScriptResponse {
  success: boolean;
  result?: unknown;
  error?: string;
}

export interface TabInfo {
  id: string;
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  windowId: number;
}
