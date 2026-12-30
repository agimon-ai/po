import { Data } from 'effect';

export const TEAM_ERROR_CODES = [
  'invalid_request',
  'unsupported_operation',
  'unsupported_context',
  'agent_not_found',
  'runtime_unavailable',
  'model_unavailable',
  'run_not_found',
  'ambiguous_run_id',
  'run_terminal',
  'not_resumable',
  'communication_unavailable',
  'recipient_not_ready',
  'recipient_not_found',
  'recipient_ambiguous',
  'delivery_unconfirmed',
  'rate_limited',
  'status_corrupt',
  'operation_conflict',
  'tool_conflict',
] as const;
export type PoTeamErrorCode = (typeof TEAM_ERROR_CODES)[number];

export class PoTeamExpectedError extends Data.TaggedError('PoTeamExpectedError')<{
  readonly code: PoTeamErrorCode;
  readonly detail: string;
  readonly retryable: boolean;
  readonly recovery: string;
}> {
  override get message(): string {
    return `[${this.code}] ${this.detail}\nRecovery: ${this.recovery}`;
  }
}

export class PoTeamOperationError extends Data.TaggedError('PoTeamOperationError')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}
