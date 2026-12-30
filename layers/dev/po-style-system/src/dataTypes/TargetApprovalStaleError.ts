import { Data } from 'effect';

export class TargetApprovalStaleError extends Data.TaggedError('TargetApprovalStaleError')<{}> {
  override get message(): string {
    return 'Story target evidence changed. Request fresh human approval.';
  }
}
