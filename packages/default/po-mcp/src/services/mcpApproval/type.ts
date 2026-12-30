import type { McpLocaleScope } from '../mcpLocale';
/** Who may skip the approval prompt for destructive MCP tools in one session. */
export interface McpApprovalState {
  /** Translates the approval card; absent in tests and hosts without `po/lang`. */
  readonly context?: McpLocaleScope;
  readonly target?: (server: string) => import('../../types/webMcp').McpSessionSignIn | undefined;
  /** True when the host setting or this session's toggle runs destructive tools without asking. */
  autoApproved(): boolean;
  /** This session's toggle. The server runtime saves it with the session, so a restart keeps it. */
  sessionAutoApprove(): boolean;
  setSessionAutoApprove(enabled: boolean): void;
  /** The host setting as last read. */
  hostAutoApprove(): boolean;
  onChange(listener: () => void): () => void;
  /** One-use grants and durable replay markers belong to the selected runtime. */
  invalidate(): void;
  resolve(this: void, args: readonly unknown[]): readonly unknown[];
  unwrap(input: unknown): unknown;
  /**
   * Records that the person already confirmed this exact call elsewhere (an MCP App's own prompt),
   * so the approval gate lets it through once. Returns a release for calls that never reach the gate.
   */
  grant(piName: string, parameters: unknown): () => void;
  /** Uses a matching grant once. */
  consume(piName: string, parameters: unknown): boolean;
}
