import { Data } from 'effect';

export class SkillDiscoveryError extends Data.TaggedError('SkillDiscoveryError')<{ message: string; cause: unknown }> {}
