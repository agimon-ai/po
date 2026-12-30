import type { McpAppPresentation } from '../../types/webMcp';

export interface McpNamespaceResult {
  text: string;
  images: { data: string; mimeType: string }[];
  structuredContent?: Record<string, unknown>;
  blocks?: unknown[];
}

/** An App result a code-mode call produced: what opening its App needs in place of a transcript tool call. */
export interface McpCodemodeAppInvocation {
  /** `<exec tool call id>:mcp:<n>`. */
  readonly id: string;
  readonly piName: string;
  readonly server: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly app: McpAppPresentation;
}

/** Persists the invocation; false when this session cannot keep it, so the call shows without its App. */
export type McpCodemodeAppRetainer = (invocation: McpCodemodeAppInvocation) => Promise<boolean>;
