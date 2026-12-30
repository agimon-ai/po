import { Data } from 'effect';

import type { ComputerUseFailureDetails } from '../types/computerUse';

export type ComputerUseBackendErrorCode =
  | 'action_unconfirmed'
  | 'app_reply_timeout'
  | 'action_refused'
  | 'desktop_unavailable'
  | 'internal_error'
  | 'fence_rejected'
  | 'outcome_uncertain'
  | 'permission_required_on_mac'
  | 'recording_failed'
  | 'request_cancelled'
  | 'stale_request'
  | 'target_invalid'
  | 'target_lost'
  | 'unsupported_action';

/** The process or envelope cannot be trusted. Carries no CLI output, which can hold paths or app text. */
export class AgentDesktopProtocolError extends Data.TaggedError('AgentDesktopProtocolError')<{
  readonly cancelled: boolean;
}> {
  override get message(): string {
    return this.cancelled
      ? 'The agent-desktop command was cancelled.'
      : 'The agent-desktop command was not trustworthy.';
  }
}

export class ComputerUseBackendError extends Data.TaggedError('ComputerUseBackendError')<{
  readonly code: ComputerUseBackendErrorCode;
  readonly message: string;
  readonly details?: ComputerUseFailureDetails;
}> {}
