import { Data } from 'effect';

/**
 * Error thrown when skill loading fails
 */
export class SkillLoadError extends Data.TaggedError('SkillLoadError')<{
  readonly message: string;
  readonly filePath: string;
  readonly cause?: unknown;
}> {}
