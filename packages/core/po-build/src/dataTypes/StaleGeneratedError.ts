import { Data } from 'effect';

export class StaleGeneratedError extends Data.TaggedError('StaleGeneratedError')<{
  readonly stale: readonly string[];
}> {
  override get message(): string {
    return `Stale generated files: ${this.stale.join(', ')}. Run the package's build to regenerate them.`;
  }
}
