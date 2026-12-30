import { Data } from 'effect';

/**
 * Reported once by polling when no C9 voter set is committed: the host keeps syncing the roster without a
 * vote. Not a sync failure, so callers word it apart from one.
 */
export class NonVotingNotice extends Data.TaggedError('NonVotingNotice')<{}> {
  override get message(): string {
    return 'Trusted C9 genesis unavailable; remaining non-voting';
  }
}
