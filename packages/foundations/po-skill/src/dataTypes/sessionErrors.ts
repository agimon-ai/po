import { Data } from 'effect';

/** Carries a command's original failure through the span; unwrapped before it reaches the caller. */
export class SkillCommandFailure extends Data.TaggedError('SkillCommandFailure')<{ readonly cause: unknown }> {}
