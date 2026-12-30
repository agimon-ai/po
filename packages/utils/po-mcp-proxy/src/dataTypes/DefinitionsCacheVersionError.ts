import { Data } from 'effect';

export class DefinitionsCacheVersionError extends Data.TaggedError('DefinitionsCacheVersionError')<{}> {
  override get message(): string {
    return 'Definitions cache uses an incompatible format and must be refreshed';
  }
}
