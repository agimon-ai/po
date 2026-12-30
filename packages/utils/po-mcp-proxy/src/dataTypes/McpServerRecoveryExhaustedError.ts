import { Data } from 'effect';

export class McpServerRecoveryExhaustedError extends Data.TaggedError('McpServerRecoveryExhaustedError')<{
  readonly serverName: string;
  readonly attempts: number;
  readonly cause?: unknown;
}> {
  readonly code = 'MCP_SERVER_RECOVERY_EXHAUSTED';

  override get message(): string {
    return `MCP server "${this.serverName}" did not recover after ${this.attempts} attempts.`;
  }
}
