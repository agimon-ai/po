/** Structural MCP protocol boundary types, compatible with @modelcontextprotocol/server without depending on it. */
export type McpMeta = Record<string, unknown>;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

export interface McpToolOutputSchema {
  $schema?: string;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: McpToolInputSchema;
  outputSchema?: McpToolOutputSchema;
  annotations?: McpToolAnnotations;
  _meta?: McpMeta;
}

export interface McpTextResourceContents {
  uri: string;
  mimeType?: string;
  text: string;
  _meta?: McpMeta;
}

export interface McpBlobResourceContents {
  uri: string;
  mimeType?: string;
  blob: string;
  _meta?: McpMeta;
}

export type McpResourceContents = McpTextResourceContents | McpBlobResourceContents;

export interface McpReadResourceResult {
  contents: McpResourceContents[];
  _meta?: McpMeta;
}

export type McpContentBlock =
  | { type: 'text'; text: string; _meta?: McpMeta; [key: string]: unknown }
  | { type: 'image'; data: string; mimeType: string; _meta?: McpMeta; [key: string]: unknown }
  | { type: 'audio'; data: string; mimeType: string; _meta?: McpMeta; [key: string]: unknown }
  | { type: 'resource_link'; uri: string; name: string; _meta?: McpMeta; [key: string]: unknown }
  | { type: 'resource'; resource: McpResourceContents; _meta?: McpMeta; [key: string]: unknown }
  | { type: string; _meta?: McpMeta; [key: string]: unknown };

export interface McpCallToolResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: McpMeta;
}
