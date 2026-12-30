/** The subset of JSON Schema a browse tool's input schema uses. */
export interface ToolInputSchema {
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, ToolInputSchema>>;
  readonly required?: readonly string[];
  readonly items?: ToolInputSchema;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly anyOf?: readonly ToolInputSchema[];
  readonly oneOf?: readonly ToolInputSchema[];
  readonly additionalProperties?: boolean | ToolInputSchema;
  readonly default?: unknown;
}

/** One `browser.*` method and the tool it runs. */
export interface BrowserMethod {
  readonly name: string;
  readonly toolName: string;
  readonly schema: ToolInputSchema;
}

/** A folder in the session's artifacts (`screenshots` or `downloads`), or undefined when the host has no artifact storage. */
export type CaptureDirectory = () => Promise<string | undefined>;
/** One page this session owns, as `browser.pages()` lists it. */
export interface BrowserPageSummary {
  readonly pageId: string;
  readonly browserId: string;
  readonly resource?: string;
  readonly url: string;
  readonly title: string;
  readonly current: boolean;
}
