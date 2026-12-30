import { Data } from 'effect';

export class AutomaticRecoveryTimeoutError extends Data.TaggedError('AutomaticRecoveryTimeoutError')<{}> {
  readonly lifecycleReason = 'recovery_timeout' as const;

  override get message(): string {
    return 'Automatic session recovery timed out';
  }
}

/** A session's active modes come from optional packages, so Safe Mode cannot apply the limits they set. */
export class SafeModeRestrictionError extends Data.TaggedError('SafeModeRestrictionError')<{
  readonly modes: readonly string[];
}> {
  override get message(): string {
    return `Safe Mode cannot load the modes this session uses (${this.modes.join(', ')}), so their limits would not apply. Start Po without Safe Mode to open it.`;
  }
}

/** Carries the sessions a targeted reload remounts out of the service-graph read, so only they are parked. */
export class TargetedHold extends Data.TaggedError('TargetedHold')<{
  readonly remounted: ReadonlySet<string>;
}> {}
