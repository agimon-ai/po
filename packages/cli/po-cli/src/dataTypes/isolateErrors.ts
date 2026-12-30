import { Data } from 'effect';

export class ScriptCompileError extends Data.TaggedError('SyntaxError')<{
  readonly message: string;
}> {}

export class LimitReached extends Data.TaggedError('LimitReached')<{
  readonly kind: 'timeout' | 'aborted';
}> {
  override get message(): string {
    return this.kind === 'timeout' ? 'Script exceeded its deadline.' : 'Script was aborted.';
  }
}
