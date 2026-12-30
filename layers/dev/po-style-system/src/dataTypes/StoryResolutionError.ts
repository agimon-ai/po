import { Data } from 'effect';

export class StoryResolutionError extends Data.TaggedError('StoryResolutionError')<{
  readonly resolution: { status: string; warning: string };
}> {
  override get message(): string {
    return this.resolution.warning;
  }
}
