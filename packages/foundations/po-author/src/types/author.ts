export const OPEN_AUTHORING_FILE_TOOL_NAME = 'open_authoring_file' as const;

export type AuthorModeActivation = 'inactive' | 'active';

export interface AuthorModeSnapshot {
  activation: AuthorModeActivation;
  catalogToken: string;
  capabilityCount: number;
}

export type AuthorJsonSchema = Readonly<Record<string, unknown>>;

export interface AuthorViewportCapabilityDescriptor {
  name: string;
  label: string;
  description: string;
  inputSchema: AuthorJsonSchema;
}

export interface AuthorViewportCapability extends AuthorViewportCapabilityDescriptor {
  execute(argumentsValue: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface AuthorCanvasView {
  alias: string;
  path: string;
  status: 'opening' | 'ready' | 'unavailable';
  /** Canvas type for the path, a plugin type or a built-in kind; set by the `po/author` service. */
  type?: string;
  /** Guide to load for this type, when it has one; set by the `po/author` service. */
  guide?: string;
}

export interface AuthorViewportCatalogSnapshot {
  catalogToken: string;
  tools: AuthorViewportCapabilityDescriptor[];
  canvases?: AuthorCanvasView[];
  alias?: string;
  path?: string;
  status?: AuthorCanvasView['status'];
  nextStep?: string;
}

export interface AuthorOpenFileResult {
  path: string;
  byteLength: number;
  /** SHA-256 of the source bytes read for this open, not a revision or a freshness guarantee. */
  sourceSha256?: string;
  alias?: string;
  status?: AuthorCanvasView['status'];
  reused?: boolean;
}

export interface UseAuthorToolInput {
  alias?: string;
  catalogToken: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AuthorToolResult {
  alias?: string;
  catalogToken: string;
  name: string;
  result: unknown;
}
