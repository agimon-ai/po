import { Data } from 'effect';

/**
 * Error thrown when an unknown tool is requested.
 * Provides error code, recovery suggestion, and available tools list.
 */
export class UnknownToolError extends Data.TaggedError('UnknownToolError')<{
  readonly toolName: string;
  readonly availableTools: string[];
  readonly cause?: unknown;
}> {
  readonly code = 'UNKNOWN_TOOL';
  readonly recovery = 'Use ListTools to see available tools.';

  override get message(): string {
    return `Unknown tool: ${this.toolName}. Available tools: ${this.availableTools.slice(0, 5).join(', ')}${this.availableTools.length > 5 ? `, ... (${this.availableTools.length} total)` : ''}. Use ListTools to see all available tools.`;
  }
}

/**
 * Error thrown when tool execution fails.
 * Provides error code, tool name context, and recovery suggestion.
 */
export class ToolExecutionError extends Data.TaggedError('ToolExecutionError')<{
  readonly toolName: string;
  readonly detail: string;
  readonly recoveryHint?: string;
  readonly cause?: unknown;
}> {
  readonly code = 'TOOL_EXECUTION_ERROR';

  get recovery(): string {
    return this.recoveryHint ?? 'Check tool inputs and try again.';
  }

  override get message(): string {
    return `Tool execution failed for '${this.toolName}': ${this.detail}`;
  }
}
