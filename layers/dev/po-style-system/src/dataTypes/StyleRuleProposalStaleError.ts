import { Data } from 'effect';

export class StyleRuleProposalStaleError extends Data.TaggedError('StyleRuleProposalStaleError')<{}> {
  override get message(): string {
    return 'Style rule target changed. Rebuild and request fresh approval.';
  }
}
